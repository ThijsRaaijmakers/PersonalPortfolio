import type * as FaceApiTypes from '@vladmandic/face-api';
import {
  EUCLIDEAN_MATCH_THRESHOLD,
  HAS_ENROLLED_PROFILES,
  THIJS_DESCRIPTORS,
  THOMAS_DESCRIPTORS,
} from './faceProfiles';
import { playMedicalError, playScanConfirm, vibrateDevice } from './audioSynth';
import { formatDutchNumber, getState, updateState } from './state';

export type ScannerPhase = 'loading' | 'phase1a' | 'phase1b' | 'completed' | 'error';

export type BoxTheme = 'neutral' | 'blue' | 'green' | 'red';

export interface EmotionHudScores {
  sadPct: number;
  neutralPct: number;
  happyPct: number;
  angryPct: number;
  sadQualified: boolean;
}

export interface ScannerUiUpdate {
  phase: ScannerPhase;
  statusText: string;
  statusTone: BoxTheme;
  identityLabel: string;
  matchLabel: string;
  moodLabel: string;
  showTherapistBtn: boolean;
  showDevBanner: boolean;
  emotionProgressPct: number;
  emotions: EmotionHudScores;
}

export interface FaceScannerCallbacks {
  onUiUpdate: (ui: ScannerUiUpdate) => void;
  onShowFallback: (reason?: string) => void;
  onComplete: () => void;
}

type FaceApiModule = typeof FaceApiTypes;
type Phase1BProgressMode = 'idle' | 'accumulating' | 'decaying' | 'happy_reset';

let faceApiMod: FaceApiModule | null = null;
let modelsLoadedPromise: Promise<FaceApiModule> | null = null;

export function preloadFaceModels(): Promise<FaceApiModule> {
  if (!modelsLoadedPromise) {
    modelsLoadedPromise = import('@vladmandic/face-api')
      .then(async (mod) => {
        faceApiMod = mod;
        await Promise.all([
          mod.nets.tinyFaceDetector.loadFromUri('/models/ggz'),
          mod.nets.faceLandmark68TinyNet.loadFromUri('/models/ggz'),
          mod.nets.faceExpressionNet.loadFromUri('/models/ggz'),
          mod.nets.faceRecognitionNet.loadFromUri('/models/ggz'),
        ]);
        return mod;
      })
      .catch((err) => {
        modelsLoadedPromise = null;
        throw err;
      });
  }
  return modelsLoadedPromise;
}

function minDistanceToSet(
  faceapi: FaceApiModule,
  descriptor: Float32Array,
  refs: Float32Array[]
): number {
  if (!refs.length) return 999;
  let best = 999;
  for (const ref of refs) {
    const d = faceapi.euclideanDistance(descriptor, ref);
    if (d < best) best = d;
  }
  return best;
}

function distanceToMatchPct(distance: number): number {
  if (distance <= EUCLIDEAN_MATCH_THRESHOLD) {
    const norm = Math.max(
      0,
      Math.min(1, (distance - 0.18) / (EUCLIDEAN_MATCH_THRESHOLD - 0.18))
    );
    return 99.2 - norm * 22.7;
  }
  const norm = Math.max(0, Math.min(1, (distance - EUCLIDEAN_MATCH_THRESHOLD) / 0.47));
  return 52.0 - norm * 41.0;
}

function isSadExpressionQualified(expressions: FaceApiTypes.FaceExpressions): boolean {
  if (expressions.happy >= 0.25) return false;
  if (expressions.sad >= 0.32) return true;
  const maxOtherNonNeutral = Math.max(
    expressions.angry,
    expressions.disgusted,
    expressions.fearful,
    expressions.surprised,
    expressions.happy
  );
  return expressions.sad >= 0.25 && expressions.sad >= maxOtherNonNeutral;
}

function translateDominantMood(expressions: FaceApiTypes.FaceExpressions): string {
  if (expressions.happy >= 0.25) {
    return 'ONGEPAST VROLIJK';
  }
  if (isSadExpressionQualified(expressions)) {
    return 'DROEVIG (GELDIG)';
  }
  const entries: Array<[string, number]> = [
    ['BOOS / GEÏRRITEERD', expressions.angry],
    ['AFKERIG', expressions.disgusted],
    ['GESPANNEN', expressions.fearful],
    ['VERBAASD', expressions.surprised],
    ['TE NEUTRAAL', expressions.neutral],
  ];
  entries.sort((a, b) => b[1] - a[1]);
  return entries[0]?.[0] ?? 'NEUTRAAL';
}

const LANDMARK_CONTOURS: Array<{ indices: number[]; closed: boolean }> = [
  { indices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], closed: false },
  { indices: [17, 18, 19, 20, 21], closed: false },
  { indices: [22, 23, 24, 25, 26], closed: false },
  { indices: [27, 28, 29, 30], closed: false },
  { indices: [31, 32, 33, 34, 35], closed: false },
  { indices: [36, 37, 38, 39, 40, 41], closed: true },
  { indices: [42, 43, 44, 45, 46, 47], closed: true },
  { indices: [48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59], closed: true },
  { indices: [60, 61, 62, 63, 64, 65, 66, 67], closed: true },
];

const ZERO_EMOTIONS: EmotionHudScores = {
  sadPct: 0,
  neutralPct: 0,
  happyPct: 0,
  angryPct: 0,
  sadQualified: false,
};

export class ClinicalFaceScanner {
  private video: HTMLVideoElement;
  private canvas: HTMLCanvasElement;
  private callbacks: FaceScannerCallbacks;

  private stream: MediaStream | null = null;
  private active = false;
  private phase: ScannerPhase = 'loading';
  private detectBusy = false;
  private rafId: number | null = null;
  private fallbackTimer: number | null = null;
  private phaseTransitionTimer: number | null = null;
  private completeTimer: number | null = null;

  private lastErrorBeepAt = 0;
  private lastSmileViolationAt = 0;
  private confirmedInPhase1A = false;
  private stableMatchFrames = 0;

  private emotionAccumulatedMs = 0;
  private lastFrameTimestamp = 0;
  private phase1bMode: Phase1BProgressMode = 'idle';
  private smoothedEmotions: EmotionHudScores = { ...ZERO_EMOTIONS };

  private latestBox: { x: number; y: number; width: number; height: number } | null = null;
  private latestLandmarks: Array<{ x: number; y: number }> | null = null;
  private lastRawFaceBox: { x: number; y: number; width: number; height: number } | null = null;
  private currentBoxTheme: BoxTheme = 'neutral';

  private uiState: ScannerUiUpdate = {
    phase: 'loading',
    statusText: 'Biometrische modellen initialiseren...',
    statusTone: 'neutral',
    identityLabel: 'INITIALISEREN...',
    matchLabel: '--%',
    moodLabel: 'KALIBREREN',
    showTherapistBtn: false,
    showDevBanner: !HAS_ENROLLED_PROFILES,
    emotionProgressPct: 0,
    emotions: { ...ZERO_EMOTIONS },
  };

  constructor(
    video: HTMLVideoElement,
    canvas: HTMLCanvasElement,
    callbacks: FaceScannerCallbacks
  ) {
    this.video = video;
    this.canvas = canvas;
    this.callbacks = callbacks;
  }

  public async start(): Promise<void> {
    this.stop();
    this.active = true;
    this.phase = 'loading';
    this.confirmedInPhase1A = false;
    this.stableMatchFrames = 0;
    this.emotionAccumulatedMs = 0;
    this.phase1bMode = 'idle';
    this.smoothedEmotions = { ...ZERO_EMOTIONS };
    this.lastFrameTimestamp = performance.now();

    this.emitUi({
      phase: 'loading',
      statusText: 'Biometrische modellen initialiseren...',
      statusTone: 'neutral',
      identityLabel: 'LADEN...',
      matchLabel: '--%',
      moodLabel: 'WACHTEN',
      showTherapistBtn: false,
      showDevBanner: !HAS_ENROLLED_PROFILES,
      emotionProgressPct: 0,
      emotions: { ...ZERO_EMOTIONS },
    });

    this.fallbackTimer = window.setTimeout(() => {
      if (this.active && this.phase !== 'completed') {
        this.callbacks.onShowFallback();
      }
    }, 15000);

    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        throw new Error('Camera-API niet beschikbaar in deze browser.');
      }

      const [stream] = await Promise.all([
        navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: 'user',
            width: { ideal: 720 },
            height: { ideal: 960 },
          },
          audio: false,
        }),
        preloadFaceModels(),
      ]);

      if (!this.active) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      this.stream = stream;
      this.video.srcObject = stream;
      this.video.setAttribute('playsinline', 'true');
      await this.video.play();

      if (!this.active) return;

      this.phase = 'phase1a';
      this.emitUi({
        phase: 'phase1a',
        statusText: 'Positioneer uw gezicht centraal in het scanvenster.',
        statusTone: 'neutral',
        identityLabel: 'ZOEKEN...',
        matchLabel: '--%',
        moodLabel: 'AFWACHTEN',
      });

      this.lastFrameTimestamp = performance.now();
      this.loop();
    } catch (err) {
      console.warn('[MijnGGZ FaceScanner] Camera/Model fallback geactiveerd:', err);
      this.phase = 'error';
      this.emitUi({
        phase: 'error',
        statusText: 'Biometrische camerasensor geblokkeerd of niet bereikbaar.',
        statusTone: 'red',
        identityLabel: 'SENSORFOUT',
        matchLabel: '0%',
        moodLabel: 'ONBEKEND',
      });
      this.callbacks.onShowFallback('camera_denied');
    }
  }

  public activateTherapistTestMode(): void {
    if (!this.active) return;
    updateState({
      therapistTestMode: true,
      matchedIdentity: 'thijs',
      matchConfidence: 95.8,
    });
    this.triggerPhase1AConfirmation('T. Raaijmakers [Testmodus Patiënt]', 95.8);
  }

  public stop(): void {
    this.active = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.phaseTransitionTimer !== null) {
      clearTimeout(this.phaseTransitionTimer);
      this.phaseTransitionTimer = null;
    }
    if (this.completeTimer !== null) {
      clearTimeout(this.completeTimer);
      this.completeTimer = null;
    }
    if (this.stream) {
      try {
        this.stream.getTracks().forEach((track) => track.stop());
      } catch {
        // Ignore stream cleanup errors
      }
      this.stream = null;
    }
    try {
      this.video.srcObject = null;
    } catch {
      // Ignore
    }
  }

  private emitUi(patch: Partial<ScannerUiUpdate>): void {
    this.uiState = { ...this.uiState, ...patch };
    this.callbacks.onUiUpdate(this.uiState);
  }

  private updateSmoothedEmotions(expressions: FaceApiTypes.FaceExpressions | null): EmotionHudScores {
    if (!expressions) {
      this.smoothedEmotions = {
        sadPct: this.smoothedEmotions.sadPct * 0.7,
        neutralPct: this.smoothedEmotions.neutralPct * 0.7,
        happyPct: this.smoothedEmotions.happyPct * 0.7,
        angryPct: this.smoothedEmotions.angryPct * 0.7,
        sadQualified: false,
      };
      return this.smoothedEmotions;
    }

    const alpha = 0.5;
    const rawSad = Math.min(100, Math.max(0, expressions.sad * 100));
    const rawNeutral = Math.min(100, Math.max(0, expressions.neutral * 100));
    const rawHappy = Math.min(100, Math.max(0, expressions.happy * 100));
    const rawAngry = Math.min(100, Math.max(0, expressions.angry * 100));

    this.smoothedEmotions = {
      sadPct: this.smoothedEmotions.sadPct + (rawSad - this.smoothedEmotions.sadPct) * alpha,
      neutralPct:
        this.smoothedEmotions.neutralPct + (rawNeutral - this.smoothedEmotions.neutralPct) * alpha,
      happyPct:
        this.smoothedEmotions.happyPct + (rawHappy - this.smoothedEmotions.happyPct) * alpha,
      angryPct:
        this.smoothedEmotions.angryPct + (rawAngry - this.smoothedEmotions.angryPct) * alpha,
      sadQualified: isSadExpressionQualified(expressions),
    };
    return this.smoothedEmotions;
  }

  private loop = (): void => {
    if (!this.active) return;

    const now = performance.now();
    const dt = Math.min(100, Math.max(0, now - this.lastFrameTimestamp));
    this.lastFrameTimestamp = now;

    if (this.phase === 'phase1b') {
      const smileCooldownActive = now - this.lastSmileViolationAt < 650;
      if (!smileCooldownActive) {
        if (this.phase1bMode === 'accumulating') {
          this.emotionAccumulatedMs = Math.min(3000, this.emotionAccumulatedMs + dt);
          const pct = (this.emotionAccumulatedMs / 3000) * 100;
          this.emitUi({ emotionProgressPct: pct });

          if (this.emotionAccumulatedMs >= 3000) {
            this.handlePhase1BSuccess();
            return;
          }
        } else if (this.phase1bMode === 'decaying' && this.emotionAccumulatedMs > 0) {
          // Zachte geleidelijke terugloop wanneer blik te neutraal is
          this.emotionAccumulatedMs = Math.max(0, this.emotionAccumulatedMs - dt * 0.36);
          const pct = (this.emotionAccumulatedMs / 3000) * 100;
          this.emitUi({ emotionProgressPct: pct });
        }
      }
    }

    this.drawOverlay();

    if (!this.detectBusy && this.video.readyState >= 2) {
      this.runInference();
    }

    this.rafId = requestAnimationFrame(this.loop);
  };

  private async runInference(): Promise<void> {
    if (!this.active || this.phase === 'completed' || this.phase === 'error' || !faceApiMod) return;
    this.detectBusy = true;

    try {
      const options = new faceApiMod.TinyFaceDetectorOptions({
        inputSize: 320,
        scoreThreshold: 0.42,
      });

      const result = await faceApiMod
        .detectSingleFace(this.video, options)
        .withFaceLandmarks(true)
        .withFaceExpressions()
        .withFaceDescriptor();

      if (!this.active || (this.phase as ScannerPhase) === 'completed') return;

      if (!result) {
        this.latestBox = null;
        this.latestLandmarks = null;
        this.stableMatchFrames = 0;
        this.phase1bMode = 'decaying';
        this.currentBoxTheme = 'neutral';
        const emotions = this.updateSmoothedEmotions(null);

        if (this.phase === 'phase1a' && !this.confirmedInPhase1A) {
          this.emitUi({
            statusText: 'Positioneer uw gezicht centraal in het scanvenster.',
            statusTone: 'neutral',
            identityLabel: 'GEEN GEZICHT',
            matchLabel: '--%',
            moodLabel: 'AFWACHTEN',
            emotions,
          });
        } else if (this.phase === 'phase1b') {
          this.emitUi({
            statusText: 'Gezicht buiten beeld — houd uw gezicht centraal in het scanvenster.',
            statusTone: 'neutral',
            moodLabel: 'GEEN SIGNAAL',
            emotions,
          });
        }
        return;
      }

      const vw = this.video.videoWidth || 1;
      const vh = this.video.videoHeight || 1;
      const cw = this.canvas.clientWidth || 320;
      const ch = this.canvas.clientHeight || 320;

      const scale = Math.max(cw / vw, ch / vh);
      const renderedW = vw * scale;
      const renderedH = vh * scale;
      const offsetX = (cw - renderedW) / 2;
      const offsetY = (ch - renderedH) / 2;

      const rawBox = result.detection.box;
      const mirroredX = cw - ((rawBox.x + rawBox.width) * scale + offsetX);
      const mappedY = rawBox.y * scale + offsetY;

      this.latestBox = {
        x: mirroredX,
        y: mappedY,
        width: rawBox.width * scale,
        height: rawBox.height * scale,
      };

      this.latestLandmarks = result.landmarks.positions.map((pt) => ({
        x: cw - (pt.x * scale + offsetX),
        y: pt.y * scale + offsetY,
      }));

      const emotions = this.updateSmoothedEmotions(result.expressions);
      const moodStr = translateDominantMood(result.expressions);
      const appState = getState();

      if (this.phase === 'phase1a') {
        this.evaluatePhase1A(result.descriptor, moodStr, emotions, appState.therapistTestMode);
      } else if (this.phase === 'phase1b') {
        this.evaluatePhase1B(result.expressions, moodStr, emotions, rawBox);
      }
    } catch (err) {
      console.warn('[MijnGGZ FaceScanner] Inference tick fout:', err);
    } finally {
      this.detectBusy = false;
    }
  }

  private evaluatePhase1A(
    descriptor: Float32Array,
    moodStr: string,
    emotions: EmotionHudScores,
    therapistTestMode: boolean
  ): void {
    if (this.confirmedInPhase1A) {
      this.currentBoxTheme = 'green';
      this.emitUi({ emotions, moodLabel: moodStr });
      return;
    }

    if (!HAS_ENROLLED_PROFILES) {
      this.stableMatchFrames += 1;
      this.currentBoxTheme = 'green';
      this.emitUi({
        statusText: 'Gezicht gedetecteerd (Ontwikkelmodus actief) — kalibreren...',
        statusTone: 'green',
        identityLabel: 'T.H.M. STERCKX (DEV)',
        matchLabel: '96,4%',
        moodLabel: moodStr,
        emotions,
      });
      if (this.stableMatchFrames >= 3) {
        updateState({ matchedIdentity: 'dev_bypass', matchConfidence: 96.4 });
        this.triggerPhase1AConfirmation('Dhr. T.H.M. Sterckx', 96.4);
      }
      return;
    }

    if (!faceApiMod) return;
    const thomasDist = minDistanceToSet(faceApiMod, descriptor, THOMAS_DESCRIPTORS);
    const thijsDist = minDistanceToSet(faceApiMod, descriptor, THIJS_DESCRIPTORS);
    const bestDist = Math.min(thomasDist, thijsDist);
    const matchPct = distanceToMatchPct(bestDist);

    if (therapistTestMode) {
      this.currentBoxTheme = 'green';
      const pct = Math.max(88.4, matchPct);
      updateState({ matchedIdentity: 'thijs', matchConfidence: pct });
      this.triggerPhase1AConfirmation('T. Raaijmakers [Testmodus]', pct);
      return;
    }

    if (bestDist > EUCLIDEAN_MATCH_THRESHOLD) {
      this.stableMatchFrames = 0;
      this.currentBoxTheme = 'red';
      const roundedPct = Math.round(matchPct);

      const now = performance.now();
      if (now - this.lastErrorBeepAt > 2000) {
        this.lastErrorBeepAt = now;
        playMedicalError();
      }

      this.emitUi({
        statusText: `TOEGANG GEWEIGERD: Onbevoegde gedetecteerd (${roundedPct}%). Overhandig toestel aan Dhr. T.H.M. Sterckx.`,
        statusTone: 'red',
        identityLabel: 'ONBEVOEGDE',
        matchLabel: `${roundedPct}%`,
        moodLabel: moodStr,
        showTherapistBtn: false,
        emotions,
      });
      return;
    }

    if (thijsDist <= EUCLIDEAN_MATCH_THRESHOLD && thijsDist < thomasDist) {
      this.stableMatchFrames = 0;
      this.currentBoxTheme = 'blue';
      const thijsPct = formatDutchNumber(distanceToMatchPct(thijsDist), 1);

      this.emitUi({
        statusText:
          'BEHANDELAAR HERKEND: T. (Thijs) Raaijmakers. Blijf buiten beeld tijdens patiëntscan.',
        statusTone: 'blue',
        identityLabel: 'T. RAAIJMAKERS (APOTH.)',
        matchLabel: `${thijsPct}%`,
        moodLabel: moodStr,
        showTherapistBtn: true,
        emotions,
      });
      return;
    }

    this.stableMatchFrames += 1;
    this.currentBoxTheme = 'green';
    const thomasPct = distanceToMatchPct(thomasDist);

    this.emitUi({
      statusText: `Biometrische vector verifiëren: Dhr. T.H.M. Sterckx (${formatDutchNumber(thomasPct, 1)}%)...`,
      statusTone: 'green',
      identityLabel: 'T.H.M. STERCKX',
      matchLabel: `${formatDutchNumber(thomasPct, 1)}%`,
      moodLabel: moodStr,
      showTherapistBtn: false,
      emotions,
    });

    if (this.stableMatchFrames >= 2) {
      updateState({ matchedIdentity: 'thomas', matchConfidence: thomasPct });
      this.triggerPhase1AConfirmation('Dhr. T. (Thomas) H.M. Sterckx', thomasPct);
    }
  }

  private triggerPhase1AConfirmation(displayName: string, confidence: number): void {
    if (this.confirmedInPhase1A) return;
    this.confirmedInPhase1A = true;
    this.currentBoxTheme = 'green';
    playScanConfirm();

    const pctStr = formatDutchNumber(confidence, 1);
    this.emitUi({
      statusText: `IDENTITEIT BEVESTIGD: ${displayName} (Match: ${pctStr}%).`,
      statusTone: 'green',
      identityLabel: 'T.H.M. STERCKX',
      matchLabel: `${pctStr}%`,
      showTherapistBtn: false,
    });

    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer);
    }
    this.fallbackTimer = window.setTimeout(() => {
      if (this.active && this.phase !== 'completed') {
        this.callbacks.onShowFallback();
      }
    }, 25000);

    this.phaseTransitionTimer = window.setTimeout(() => {
      if (!this.active) return;
      this.phase = 'phase1b';
      this.emotionAccumulatedMs = 0;
      this.phase1bMode = 'idle';
      this.emitUi({
        phase: 'phase1b',
        statusText:
          'Gezichtsuitdrukking te neutraal — kijk merkbaar droeviger voor de camera.',
        statusTone: 'blue',
        emotionProgressPct: 0,
      });
    }, 1200);
  }

  private evaluatePhase1B(
    expressions: FaceApiTypes.FaceExpressions,
    moodStr: string,
    emotions: EmotionHudScores,
    rawBox: { x: number; y: number; width: number; height: number }
  ): void {
    this.lastRawFaceBox = rawBox;
    const now = performance.now();

    // 1. Glimlach-straf (happy >= 0.25) -> harde reset naar 0%
    if (expressions.happy >= 0.25) {
      this.emotionAccumulatedMs = 0;
      this.phase1bMode = 'happy_reset';
      this.lastSmileViolationAt = now;
      this.currentBoxTheme = 'red';

      if (now - this.lastErrorBeepAt > 900) {
        this.lastErrorBeepAt = now;
        playMedicalError();
        vibrateDevice(100);
      }

      this.emitUi({
        statusText: 'METING AFGEBROKEN: Ongepaste vrolijkheid gedetecteerd. Kijk droevig.',
        statusTone: 'red',
        moodLabel: moodStr,
        emotionProgressPct: 0,
        emotions,
      });
      return;
    }

    if (now - this.lastSmileViolationAt < 650) {
      this.emitUi({ emotions, moodLabel: moodStr });
      return;
    }

    // 2. Oprechte droefheid gedetecteerd (sad >= 0.32 of sad hoogste niet-neutrale emotie >= 0.25)
    if (isSadExpressionQualified(expressions)) {
      this.phase1bMode = 'accumulating';
      this.currentBoxTheme = 'green';
      this.emitUi({
        statusText: 'Oprechte lijdensdruk gedetecteerd — houd deze droevige blik vast...',
        statusTone: 'green',
        moodLabel: moodStr,
        emotions,
      });
      return;
    }

    // 3. Te neutraal -> zachte decay
    this.phase1bMode = 'decaying';
    this.currentBoxTheme = 'blue';
    this.emitUi({
      statusText: 'Gezichtsuitdrukking te neutraal — kijk merkbaar droeviger voor de camera.',
      statusTone: 'blue',
      moodLabel: moodStr,
      emotions,
    });
  }

  private handlePhase1BSuccess(): void {
    if (this.phase === 'completed') return;
    this.phase = 'completed';
    this.phase1bMode = 'idle';
    this.currentBoxTheme = 'green';

    // Maak exact op het droevige moment de stiekeme EPD-pasfoto
    const mugshot = this.captureClinicalMugshot();
    if (mugshot) {
      updateState({ mugshotDataUrl: mugshot });
    }

    playScanConfirm();
    vibrateDevice([40, 30, 60]);

    this.emitUi({
      phase: 'completed',
      statusText: 'LIJDENSDRUK VASTGELEGD: Klinisch dossier bijgewerkt.',
      statusTone: 'green',
      emotionProgressPct: 100,
    });

    this.drawOverlay();

    if (this.stream) {
      try {
        this.stream.getTracks().forEach((t) => t.stop());
      } catch {
        // Ignore
      }
      this.stream = null;
    }

    this.completeTimer = window.setTimeout(() => {
      this.stop();
      this.callbacks.onComplete();
    }, 800);
  }

  private captureClinicalMugshot(): string | null {
    try {
      const vw = this.video.videoWidth;
      const vh = this.video.videoHeight;
      if (!vw || !vh) return null;

      const outW = 360;
      const outH = 480;
      const offscreen = document.createElement('canvas');
      offscreen.width = outW;
      offscreen.height = outH;
      const ctx = offscreen.getContext('2d');
      if (!ctx) return null;

      let sx = 0;
      let sy = 0;
      let sw = vw;
      let sh = vh;

      if (this.lastRawFaceBox) {
        const fb = this.lastRawFaceBox;
        const cx = fb.x + fb.width / 2;
        const cy = fb.y + fb.height * 0.46;
        const targetH = Math.min(vh, Math.max(fb.height * 2.35, vh * 0.55));
        const targetW = Math.min(vw, targetH * 0.75);
        sh = targetW / 0.75;
        sw = targetW;
        sx = Math.max(0, Math.min(vw - sw, cx - sw / 2));
        sy = Math.max(0, Math.min(vh - sh, cy - sh * 0.45));
      } else {
        if (vw / vh > 0.75) {
          sh = vh;
          sw = vh * 0.75;
          sx = (vw - sw) / 2;
        } else {
          sw = vw;
          sh = vw / 0.75;
          sy = (vh - sh) / 2;
        }
      }

      ctx.drawImage(this.video, sx, sy, sw, sh, 0, 0, outW, outH);
      return offscreen.toDataURL('image/jpeg', 0.86);
    } catch {
      return null;
    }
  }

  private drawOverlay(): void {
    const dpr = window.devicePixelRatio || 1;
    const cw = this.canvas.clientWidth;
    const ch = this.canvas.clientHeight;
    if (!cw || !ch) return;

    if (this.canvas.width !== Math.round(cw * dpr) || this.canvas.height !== Math.round(ch * dpr)) {
      this.canvas.width = Math.round(cw * dpr);
      this.canvas.height = Math.round(ch * dpr);
    }

    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cw, ch);

    if (!this.latestBox) {
      const gw = cw * 0.56;
      const gh = ch * 0.64;
      const gx = (cw - gw) / 2;
      const gy = (ch - gh) / 2;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([6, 6]);
      ctx.strokeRect(gx, gy, gw, gh);
      ctx.restore();
      return;
    }

    const palette: Record<BoxTheme, { main: string; glow: string; landmark: string }> = {
      neutral: {
        main: '#00666F',
        glow: 'rgba(0, 102, 111, 0.24)',
        landmark: 'rgba(45, 212, 191, 0.82)',
      },
      blue: {
        main: '#00666F',
        glow: 'rgba(0, 102, 111, 0.30)',
        landmark: 'rgba(56, 189, 248, 0.88)',
      },
      green: {
        main: '#1F7A4C',
        glow: 'rgba(31, 122, 76, 0.30)',
        landmark: 'rgba(74, 222, 128, 0.88)',
      },
      red: {
        main: '#B91C1C',
        glow: 'rgba(185, 28, 28, 0.34)',
        landmark: 'rgba(248, 113, 113, 0.90)',
      },
    };

    const colors = palette[this.currentBoxTheme];

    if (this.latestLandmarks && this.latestLandmarks.length === 68) {
      const pts = this.latestLandmarks;
      ctx.strokeStyle = colors.landmark;
      ctx.lineWidth = 1.2;

      for (const contour of LANDMARK_CONTOURS) {
        ctx.beginPath();
        contour.indices.forEach((idx, i) => {
          const p = pts[idx];
          if (!p) return;
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        if (contour.closed) ctx.closePath();
        ctx.stroke();
      }

      ctx.fillStyle = '#FFFFFF';
      for (const p of pts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    const pad = 10;
    const bx = this.latestBox.x - pad;
    const by = this.latestBox.y - pad;
    const bw = this.latestBox.width + pad * 2;
    const bh = this.latestBox.height + pad * 2;
    const corner = Math.max(15, Math.min(26, bw * 0.16));

    ctx.strokeStyle = colors.glow;
    ctx.lineWidth = 1.2;
    ctx.strokeRect(bx, by, bw, bh);

    ctx.strokeStyle = colors.main;
    ctx.lineWidth = 3.0;
    ctx.lineCap = 'square';

    ctx.beginPath();
    ctx.moveTo(bx, by + corner);
    ctx.lineTo(bx, by);
    ctx.lineTo(bx + corner, by);

    ctx.moveTo(bx + bw - corner, by);
    ctx.lineTo(bx + bw, by);
    ctx.lineTo(bx + bw, by + corner);

    ctx.moveTo(bx, by + bh - corner);
    ctx.lineTo(bx, by + bh);
    ctx.lineTo(bx + corner, by + bh);

    ctx.moveTo(bx + bw - corner, by + bh);
    ctx.lineTo(bx + bw, by + bh);
    ctx.lineTo(bx + bw, by + bh - corner);
    ctx.stroke();

    ctx.restore();
  }
}
