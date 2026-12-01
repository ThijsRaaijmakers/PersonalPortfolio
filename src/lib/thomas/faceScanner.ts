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
}

export interface FaceScannerCallbacks {
  onUiUpdate: (ui: ScannerUiUpdate) => void;
  onShowFallback: (reason?: string) => void;
  onComplete: () => void;
}

type FaceApiModule = typeof FaceApiTypes;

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
    // Map [0.18 .. 0.58] -> [99.2% .. 76.5%]
    const norm = Math.max(0, Math.min(1, (distance - 0.18) / (EUCLIDEAN_MATCH_THRESHOLD - 0.18)));
    return 99.2 - norm * 22.7;
  }
  // Map [0.58 .. 1.05] -> [52.0% .. 11.0%]
  const norm = Math.max(0, Math.min(1, (distance - EUCLIDEAN_MATCH_THRESHOLD) / 0.47));
  return 52.0 - norm * 41.0;
}

function translateDominantMood(expressions: FaceApiTypes.FaceExpressions): string {
  if (expressions.happy >= 0.25) {
    return 'ONGEPAST VROLIJK';
  }
  const entries: Array<[string, number]> = [
    ['SOMBER', expressions.sad],
    ['GEÏRRITEERD', expressions.angry],
    ['AFKERIG', expressions.disgusted],
    ['GESPANNEN', expressions.fearful],
    ['GESCHROKKEN', expressions.surprised],
    ['NEUTRAAL / MAT', expressions.neutral],
  ];
  entries.sort((a, b) => b[1] - a[1]);
  return entries[0]?.[0] ?? 'NEUTRAAL';
}

const LANDMARK_CONTOURS: Array<{ indices: number[]; closed: boolean }> = [
  { indices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], closed: false }, // kaaklijn
  { indices: [17, 18, 19, 20, 21], closed: false }, // wenkbrauw L
  { indices: [22, 23, 24, 25, 26], closed: false }, // wenkbrauw R
  { indices: [27, 28, 29, 30], closed: false }, // neusbrug
  { indices: [31, 32, 33, 34, 35], closed: false }, // neuspunt
  { indices: [36, 37, 38, 39, 40, 41], closed: true }, // oog L
  { indices: [42, 43, 44, 45, 46, 47], closed: true }, // oog R
  { indices: [48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59], closed: true }, // mond buiten
  { indices: [60, 61, 62, 63, 64, 65, 66, 67], closed: true }, // mond binnen
];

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
  private faceCurrentlyValidFor1B = false;
  private latestBox: { x: number; y: number; width: number; height: number } | null = null;
  private latestLandmarks: Array<{ x: number; y: number }> | null = null;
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
    });

    // 15-seconden vangnet voor camera/omgevingsproblemen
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
        statusText: 'Positioneer gezicht centraal in het scanvenster.',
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
    this.triggerPhase1AConfirmation('Behandelaar-testmodus (Patiëntsimulatie)', 95.8);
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

  private loop = (): void => {
    if (!this.active) return;

    const now = performance.now();
    const dt = Math.min(100, Math.max(0, now - this.lastFrameTimestamp));
    this.lastFrameTimestamp = now;

    // Update 3.0s emotie-voortgangsbalk vloeiend op 60fps in Fase 1B
    if (this.phase === 'phase1b') {
      const smileCooldownActive = now - this.lastSmileViolationAt < 650;
      if (this.faceCurrentlyValidFor1B && !smileCooldownActive) {
        this.emotionAccumulatedMs = Math.min(3000, this.emotionAccumulatedMs + dt);
        const pct = (this.emotionAccumulatedMs / 3000) * 100;
        this.emitUi({ emotionProgressPct: pct });

        if (this.emotionAccumulatedMs >= 3000) {
          this.handlePhase1BSuccess();
          return;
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
        this.faceCurrentlyValidFor1B = false;
        this.currentBoxTheme = 'neutral';

        if (this.phase === 'phase1a' && !this.confirmedInPhase1A) {
          this.emitUi({
            statusText: 'Positioneer gezicht centraal in het scanvenster.',
            statusTone: 'neutral',
            identityLabel: 'GEEN GEZICHT',
            matchLabel: '--%',
            moodLabel: 'AFWACHTEN',
          });
        } else if (this.phase === 'phase1b') {
          this.emitUi({
            statusText: 'Gezicht buiten beeld — houd uw gezicht centraal in het scanvenster.',
            statusTone: 'neutral',
            moodLabel: 'GEEN SIGNAAL',
          });
        }
        return;
      }

      const vw = this.video.videoWidth || 1;
      const vh = this.video.videoHeight || 1;
      const cw = this.canvas.clientWidth || 320;
      const ch = this.canvas.clientHeight || 426;

      // Exacte object-cover + spiegel-transformatie (zodat tekst niet gespiegeld is)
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

      const moodStr = translateDominantMood(result.expressions);
      const appState = getState();

      if (this.phase === 'phase1a') {
        this.evaluatePhase1A(result.descriptor, moodStr, appState.therapistTestMode);
      } else if (this.phase === 'phase1b') {
        this.evaluatePhase1B(result.expressions, moodStr, rawBox);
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
    therapistTestMode: boolean
  ): void {
    if (this.confirmedInPhase1A) {
      this.currentBoxTheme = 'green';
      return;
    }

    // Ontwikkelmodus wanneer faceProfiles.ts nog niet ge-enrolled is
    if (!HAS_ENROLLED_PROFILES) {
      this.stableMatchFrames += 1;
      this.currentBoxTheme = 'green';
      this.emitUi({
        statusText: 'Gezicht gedetecteerd (Ontwikkelmodus actief) — kalibreren...',
        statusTone: 'green',
        identityLabel: 'THOMAS (DEV)',
        matchLabel: '96,4%',
        moodLabel: moodStr,
      });
      if (this.stableMatchFrames >= 3) {
        updateState({ matchedIdentity: 'dev_bypass', matchConfidence: 96.4 });
        this.triggerPhase1AConfirmation('Thomas', 96.4);
      }
      return;
    }

    if (!faceApiMod) return;
    const thomasDist = minDistanceToSet(faceApiMod, descriptor, THOMAS_DESCRIPTORS);
    const thijsDist = minDistanceToSet(faceApiMod, descriptor, THIJS_DESCRIPTORS);
    const bestDist = Math.min(thomasDist, thijsDist);
    const matchPct = distanceToMatchPct(bestDist);

    // 1. Testmodus door behandelaar geactiveerd
    if (therapistTestMode) {
      this.currentBoxTheme = 'green';
      const pct = Math.max(88.4, matchPct);
      updateState({ matchedIdentity: 'thijs', matchConfidence: pct });
      this.triggerPhase1AConfirmation('Thomas [Testmodus]', pct);
      return;
    }

    // 2. Onbekend gezicht (bijv. Anouk of ander familielid)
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
        statusText: `TOEGANG GEWEIGERD: Onbevoegde gedetecteerd (Match: ${roundedPct}%). Overhandig toestel aan patiënt Thomas.`,
        statusTone: 'red',
        identityLabel: 'ONBEVOEGDE',
        matchLabel: `${roundedPct}%`,
        moodLabel: moodStr,
        showTherapistBtn: false,
      });
      return;
    }

    // 3. Thijs (Dienstdoend Apotheker) herkend
    if (thijsDist <= EUCLIDEAN_MATCH_THRESHOLD && thijsDist < thomasDist) {
      this.stableMatchFrames = 0;
      this.currentBoxTheme = 'blue';
      const thijsPct = formatDutchNumber(distanceToMatchPct(thijsDist), 1);

      this.emitUi({
        statusText:
          'BEHANDELAAR HERKEND: Thijs (Dienstdoend Apotheker). Blijf buiten beeld tijdens patiëntscan.',
        statusTone: 'blue',
        identityLabel: 'THIJS (BEHANDELAAR)',
        matchLabel: `${thijsPct}%`,
        moodLabel: moodStr,
        showTherapistBtn: true,
      });
      return;
    }

    // 4. Patiënt Thomas herkend!
    this.stableMatchFrames += 1;
    this.currentBoxTheme = 'green';
    const thomasPct = distanceToMatchPct(thomasDist);

    this.emitUi({
      statusText: `Biometrische vector verifiëren: Thomas (${formatDutchNumber(thomasPct, 1)}%)...`,
      statusTone: 'green',
      identityLabel: 'THOMAS',
      matchLabel: `${formatDutchNumber(thomasPct, 1)}%`,
      moodLabel: moodStr,
      showTherapistBtn: false,
    });

    if (this.stableMatchFrames >= 2) {
      updateState({ matchedIdentity: 'thomas', matchConfidence: thomasPct });
      this.triggerPhase1AConfirmation('Thomas', thomasPct);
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
      identityLabel: 'THOMAS (BEVESTIGD)',
      matchLabel: `${pctStr}%`,
      showTherapistBtn: false,
    });

    // Reset 15s fallback timer zodat Fase 1B alle ruimte krijgt (met nieuw 20s vangnet)
    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer);
    }
    this.fallbackTimer = window.setTimeout(() => {
      if (this.active && this.phase !== 'completed') {
        this.callbacks.onShowFallback();
      }
    }, 20000);

    this.phaseTransitionTimer = window.setTimeout(() => {
      if (!this.active) return;
      this.phase = 'phase1b';
      this.emotionAccumulatedMs = 0;
      this.faceCurrentlyValidFor1B = false;
      this.emitUi({
        phase: 'phase1b',
        statusText: 'Houd uw gezicht neutraal of zorgelijk voor de 3-seconden basislijnmeting...',
        statusTone: 'blue',
        emotionProgressPct: 0,
      });
    }, 1200);
  }

  private lastRawFaceBox: { x: number; y: number; width: number; height: number } | null = null;

  private evaluatePhase1B(
    expressions: FaceApiTypes.FaceExpressions,
    moodStr: string,
    rawBox: { x: number; y: number; width: number; height: number }
  ): void {
    this.lastRawFaceBox = rawBox;
    const now = performance.now();

    if (expressions.happy >= 0.25) {
      this.emotionAccumulatedMs = 0;
      this.faceCurrentlyValidFor1B = false;
      this.lastSmileViolationAt = now;
      this.currentBoxTheme = 'red';

      if (now - this.lastErrorBeepAt > 900) {
        this.lastErrorBeepAt = now;
        playMedicalError();
        vibrateDevice(100);
      }

      this.emitUi({
        statusText:
          'METING AFGEBROKEN: Ongepaste kerstvrolijkheid gedetecteerd. Houd uw gezicht in de plooi.',
        statusTone: 'red',
        moodLabel: moodStr,
        emotionProgressPct: 0,
      });
      return;
    }

    if (now - this.lastSmileViolationAt < 650) {
      return;
    }

    this.faceCurrentlyValidFor1B = true;
    this.currentBoxTheme = 'green';
    this.emitUi({
      statusText: 'Klinische ernst gedetecteerd — houd dit gezicht vast...',
      statusTone: 'green',
      moodLabel: moodStr,
    });
  }

  private handlePhase1BSuccess(): void {
    if (this.phase === 'completed') return;
    this.phase = 'completed';
    this.faceCurrentlyValidFor1B = false;
    this.currentBoxTheme = 'green';

    // Maak stiekem een niet-gespiegelde klinische pasfoto op offscreen canvas
    const mugshot = this.captureClinicalMugshot();
    if (mugshot) {
      updateState({ mugshotDataUrl: mugshot });
    }

    playScanConfirm();
    vibrateDevice([40, 30, 60]);

    this.emitUi({
      phase: 'completed',
      statusText: 'BASISLIJN VASTGELEGD: Klinisch dossier bijgewerkt.',
      statusTone: 'green',
      emotionProgressPct: 100,
    });

    this.drawOverlay();

    // Stop camerastream netjes en ga na 0,8s door naar Stap 2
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
      const outH = 480; // 3:4 pasfoto-ratio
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
        // Ruime pasfoto-uitsnede rond hoofd en schouders
        const targetH = Math.min(vh, Math.max(fb.height * 2.35, vh * 0.55));
        const targetW = Math.min(vw, targetH * 0.75);
        sh = targetW / 0.75;
        sw = targetW;
        sx = Math.max(0, Math.min(vw - sw, cx - sw / 2));
        sy = Math.max(0, Math.min(vh - sh, cy - sh * 0.45));
      } else {
        // Center crop 3:4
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

      // Niet gespiegeld getekend voor authentiek EPD-pasfoto-effect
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

    // Subtiel medisch vizierkader wanneer er nog geen gezicht is
    if (!this.latestBox) {
      const gw = cw * 0.62;
      const gh = ch * 0.60;
      const gx = (cw - gw) / 2;
      const gy = (ch - gh) / 2;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 6]);
      ctx.strokeRect(gx, gy, gw, gh);
      ctx.restore();
      return;
    }

    const palette: Record<BoxTheme, { main: string; glow: string; landmark: string }> = {
      neutral: {
        main: '#01689B',
        glow: 'rgba(1, 104, 155, 0.22)',
        landmark: 'rgba(56, 189, 248, 0.82)',
      },
      blue: {
        main: '#01689B',
        glow: 'rgba(1, 104, 155, 0.28)',
        landmark: 'rgba(56, 189, 248, 0.88)',
      },
      green: {
        main: '#2E7D32',
        glow: 'rgba(46, 125, 50, 0.28)',
        landmark: 'rgba(74, 222, 128, 0.88)',
      },
      red: {
        main: '#B91C1C',
        glow: 'rgba(185, 28, 28, 0.34)',
        landmark: 'rgba(248, 113, 113, 0.90)',
      },
    };

    const colors = palette[this.currentBoxTheme];

    // 1. 68 Facial Landmarks tekenen (fijne klinische mesh)
    if (this.latestLandmarks && this.latestLandmarks.length === 68) {
      const pts = this.latestLandmarks;
      ctx.strokeStyle = colors.landmark;
      ctx.lineWidth = 1.25;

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
        ctx.arc(p.x, p.y, 1.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 2. Bounding box met medische hoek-brackets
    const pad = 10;
    const bx = this.latestBox.x - pad;
    const by = this.latestBox.y - pad;
    const bw = this.latestBox.width + pad * 2;
    const bh = this.latestBox.height + pad * 2;
    const corner = Math.max(16, Math.min(28, bw * 0.16));

    // Subtiel kader
    ctx.strokeStyle = colors.glow;
    ctx.lineWidth = 1.25;
    ctx.strokeRect(bx, by, bw, bh);

    // Strakke hoek-brackets
    ctx.strokeStyle = colors.main;
    ctx.lineWidth = 3.2;
    ctx.lineCap = 'square';

    ctx.beginPath();
    // Linksboven
    ctx.moveTo(bx, by + corner);
    ctx.lineTo(bx, by);
    ctx.lineTo(bx + corner, by);
    // Rechtsboven
    ctx.moveTo(bx + bw - corner, by);
    ctx.lineTo(bx + bw, by);
    ctx.lineTo(bx + bw, by + corner);
    // Linksonder
    ctx.moveTo(bx, by + bh - corner);
    ctx.lineTo(bx, by + bh);
    ctx.lineTo(bx + corner, by + bh);
    // Rechtsonder
    ctx.moveTo(bx + bw - corner, by + bh);
    ctx.lineTo(bx + bw, by + bh);
    ctx.lineTo(bx + bw, by + bh - corner);
    ctx.stroke();

    ctx.restore();
  }
}
