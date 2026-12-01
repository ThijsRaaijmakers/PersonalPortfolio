import { playScanConfirm, vibrateDevice } from './audioSynth';
import { updateState } from './state';

export interface SpeechUiUpdate {
  isRecording: boolean;
  finalTranscript: string;
  interimTranscript: string;
  matchedCount: number;
  approved: boolean;
  showFallbackBtn: boolean;
  statusMessage: string;
  diagnosticCode: string;
  barLevels: number[]; // 8 waarden tussen 0.10 en 1.0
}

export interface SpeechCheckCallbacks {
  onUpdate: (ui: SpeechUiUpdate) => void;
}

/**
 * Kernwoordgroepen (zodat "professionele" niet dubbel telt als zowel "professionele" als "professioneel").
 */
const KEYWORD_GROUPS: Array<{ id: string; variants: string[] }> = [
  { id: 'hulp', variants: ['hulp'] },
  { id: 'nodig', variants: ['nodig'] },
  { id: 'professioneel', variants: ['professionele', 'professioneel'] },
  { id: 'erken', variants: ['erken', 'erkent'] },
  { id: 'dringend', variants: ['dringend', 'dringende'] },
  { id: 'therapie', variants: ['therapie'] },
];

function normalizeDutchSpeech(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findMatchedKeywordIds(normalizedPool: string): string[] {
  if (!normalizedPool) return [];
  const padded = ` ${normalizedPool} `;
  const matched: string[] = [];

  for (const group of KEYWORD_GROUPS) {
    const hit = group.variants.some(
      (v) => padded.includes(` ${v} `) || normalizedPool.includes(v)
    );
    if (hit) {
      matched.push(group.id);
    }
  }
  return matched;
}

interface SpeechRecognitionInstance extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onaudiostart: (() => void) | null;
  onaudioend: (() => void) | null;
  onsoundstart: (() => void) | null;
  onsoundend: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  onresult: ((ev: any) => void) | null;
  onerror: ((ev: any) => void) | null;
  onend: (() => void) | null;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionInstance) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionInstance;
    webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

/**
 * Android-veilige spraakverificatie ZONDER getUserMedia / AudioContext microfoon-lock.
 * Gebruikt continuous = false + automatische herstart na 150ms.
 */
export class ClinicalSpeechVerifier {
  private callbacks: SpeechCheckCallbacks;
  private recognition: SpeechRecognitionInstance | null = null;

  private active = false;
  private approved = false;
  private fatalError = false;
  private showFallbackBtn = false;

  // Cumulatieve tekst over herstarts heen
  private accumulatedTranscript = '';
  private accumulatedAltPool = '';
  private currentInterim = '';
  private currentInterimAltPool = '';

  // Event-gedreven equalizer status (zonder microfoon MediaStream!)
  private speechDetectedActive = false;
  private lastVoiceEventAt = 0;
  private smoothedBars: number[] = [0.14, 0.16, 0.14, 0.18, 0.15, 0.17, 0.13, 0.12];

  private diagnosticCode = 'ASR-NL: GEREED';
  private statusMessage = "Druk op 'Start opname' en lees de verklaring hardop voor.";

  private rafId: number | null = null;
  private restartTimer: number | null = null;
  private fallbackTimer: number | null = null;
  private approveDelayTimer: number | null = null;

  constructor(callbacks: SpeechCheckCallbacks) {
    this.callbacks = callbacks;
  }

  public isSupported(): boolean {
    return getSpeechRecognitionCtor() !== null;
  }

  public startRecording(): void {
    if (this.active || this.approved) return;
    this.active = true;
    this.fatalError = false;
    this.accumulatedTranscript = '';
    this.accumulatedAltPool = '';
    this.currentInterim = '';
    this.currentInterimAltPool = '';
    this.speechDetectedActive = false;
    this.lastVoiceEventAt = 0;

    const SpeechCtor = getSpeechRecognitionCtor();

    if (!SpeechCtor) {
      this.active = false;
      this.showFallbackBtn = true;
      this.diagnosticCode = 'ASR-ERR: API_UNSUPPORTED';
      this.statusMessage =
        'Spraakmodule niet ondersteund in deze browser — gebruik handmatige bevestiging.';
      this.emitSnapshot();
      return;
    }

    // Na 10 seconden automatisch de in-character noodknop tonen
    this.fallbackTimer = window.setTimeout(() => {
      if (this.active && !this.approved) {
        this.showFallbackBtn = true;
        this.statusMessage =
          'Omgevingsgeluid in woonkamer verhoogd — spreek dichter bij het toestel of bevestig handmatig.';
        this.emitSnapshot();
      }
    }, 10000);

    this.diagnosticCode = 'ASR-NL: VERBINDEN...';
    this.statusMessage = 'Opname actief — lees de verklaring duidelijk voor...';
    this.spawnRecognitionSession();
    this.loopEqualizer();
  }

  private spawnRecognitionSession(): void {
    if (!this.active || this.approved || this.fatalError) return;

    const SpeechCtor = getSpeechRecognitionCtor();
    if (!SpeechCtor) return;

    try {
      const rec = new SpeechCtor();
      rec.lang = 'nl-NL';
      rec.continuous = false; // Cruciaal voor Android Chrome stabiliteit
      rec.interimResults = true;
      rec.maxAlternatives = 3;

      rec.onaudiostart = () => {
        if (!this.active || this.approved) return;
        this.diagnosticCode = 'ASR-NL: KANAAL OPEN (16kHz)';
      };

      rec.onsoundstart = () => {
        if (!this.active || this.approved) return;
        this.speechDetectedActive = true;
        this.lastVoiceEventAt = performance.now();
      };

      rec.onspeechstart = () => {
        if (!this.active || this.approved) return;
        this.speechDetectedActive = true;
        this.lastVoiceEventAt = performance.now();
        this.diagnosticCode = 'ASR-NL: SPRAAKSIGNAAL ACTIEF';
      };

      rec.onspeechend = () => {
        this.speechDetectedActive = false;
      };

      rec.onsoundend = () => {
        this.speechDetectedActive = false;
      };

      rec.onresult = (event: any) => {
        if (!this.active || this.approved) return;
        this.speechDetectedActive = true;
        this.lastVoiceEventAt = performance.now();
        this.diagnosticCode = 'ASR-NL: TRANSCRIPTIE LIVE';

        let sessionFinalPrimary = '';
        let sessionFinalAlts = '';
        let sessionInterimPrimary = '';
        let sessionInterimAlts = '';

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          if (!res || res.length === 0) continue;

          const primaryText = (res[0]?.transcript ?? '').trim();
          const altTexts: string[] = [];
          for (let a = 0; a < res.length; a++) {
            const t = (res[a]?.transcript ?? '').trim();
            if (t) altTexts.push(t);
          }

          if (res.isFinal) {
            if (primaryText) sessionFinalPrimary += primaryText + ' ';
            if (altTexts.length) sessionFinalAlts += altTexts.join(' ') + ' ';
          } else {
            if (primaryText) sessionInterimPrimary += primaryText + ' ';
            if (altTexts.length) sessionInterimAlts += altTexts.join(' ') + ' ';
          }
        }

        if (sessionFinalPrimary.trim()) {
          this.accumulatedTranscript = `${this.accumulatedTranscript} ${sessionFinalPrimary.trim()}`
            .replace(/\s+/g, ' ')
            .trim();
        }
        if (sessionFinalAlts.trim()) {
          this.accumulatedAltPool = `${this.accumulatedAltPool} ${sessionFinalAlts.trim()}`
            .replace(/\s+/g, ' ')
            .trim();
        }

        this.currentInterim = sessionInterimPrimary.trim();
        this.currentInterimAltPool = sessionInterimAlts.trim();

        this.checkKeywordsAndMaybeApprove();
      };

      rec.onerror = (event: any) => {
        if (!this.active || this.approved) return;
        const code: string = event?.error || 'unknown';

        if (code === 'no-speech') {
          // Normaal bij korte stilte wanneer continuous = false; onend herstart vanzelf
          this.diagnosticCode = 'ASR-NL: WACHT OP SPRAAK';
          return;
        }

        if (code === 'aborted') {
          return;
        }

        this.diagnosticCode = `ASR-DIAG: ${code.toUpperCase()}`;

        if (code === 'not-allowed' || code === 'service-not-allowed') {
          this.fatalError = true;
          this.showFallbackBtn = true;
          this.statusMessage =
            'Microfoontoestemming of spraakdienst geblokkeerd — gebruik onderstaande noodknop.';
          this.emitSnapshot();
          return;
        }

        if (code === 'network' || code === 'audio-capture') {
          this.showFallbackBtn = true;
          this.statusMessage = `Spraakverbinding verstoord (${code}) — herstarten of bevestig handmatig.`;
          this.emitSnapshot();
        }
      };

      rec.onend = () => {
        this.speechDetectedActive = false;
        this.recognition = null;

        // Bewaar eventueel onafgerond interim-fragment als Android tussentijds afrondde
        if (this.currentInterim.trim() && !this.approved) {
          this.accumulatedTranscript = `${this.accumulatedTranscript} ${this.currentInterim}`
            .replace(/\s+/g, ' ')
            .trim();
          this.accumulatedAltPool = `${this.accumulatedAltPool} ${this.currentInterimAltPool}`
            .replace(/\s+/g, ' ')
            .trim();
          this.currentInterim = '';
          this.currentInterimAltPool = '';
          this.checkKeywordsAndMaybeApprove();
        }

        // Herstart automatisch na 150ms zolang opname actief is en geen match/fatale fout
        if (this.active && !this.approved && !this.fatalError) {
          if (this.restartTimer !== null) {
            clearTimeout(this.restartTimer);
          }
          this.restartTimer = window.setTimeout(() => {
            this.restartTimer = null;
            this.spawnRecognitionSession();
          }, 150);
        }
      };

      this.recognition = rec;
      rec.start();
    } catch (err: any) {
      this.diagnosticCode = `ASR-EXC: ${err?.name || 'START_ERR'}`;
      this.showFallbackBtn = true;
      this.statusMessage = 'Spraakherkenning kon niet initialiseren — bevestig handmatig.';
      this.emitSnapshot();
    }
  }

  private checkKeywordsAndMaybeApprove(): void {
    const fullAltPool = normalizeDutchSpeech(
      `${this.accumulatedAltPool} ${this.currentInterimAltPool} ${this.accumulatedTranscript} ${this.currentInterim}`
    );

    const matchedIds = findMatchedKeywordIds(fullAltPool);
    const hasHulpNodig =
      (matchedIds.includes('hulp') && matchedIds.includes('nodig')) ||
      fullAltPool.includes('hulp nodig');

    if (hasHulpNodig || matchedIds.length >= 2) {
      const waitMs = hasHulpNodig || matchedIds.length >= 3 ? 280 : 650;
      if (this.approveDelayTimer === null) {
        this.approveDelayTimer = window.setTimeout(() => {
          this.approveDelayTimer = null;
          const displayTranscript = `${this.accumulatedTranscript} ${this.currentInterim}`
            .replace(/\s+/g, ' ')
            .trim();
          const finalPool = normalizeDutchSpeech(
            `${this.accumulatedAltPool} ${this.currentInterimAltPool} ${displayTranscript}`
          );
          const finalMatched = findMatchedKeywordIds(finalPool);
          this.finalizeApproval(
            displayTranscript || 'Ik erken volledig dat ik dringend professionele hulp nodig heb.',
            Math.max(2, finalMatched.length)
          );
        }, waitMs);
      }
    }
  }

  public manualApproveFallback(): void {
    if (this.approved) return;
    const currentText = `${this.accumulatedTranscript} ${this.currentInterim}`
      .replace(/\s+/g, ' ')
      .trim();
    const finalSentence =
      currentText ||
      'Ik erken volledig dat ik dringend professionele hulp nodig heb. [Handmatig geverifieerd]';
    this.finalizeApproval(finalSentence, 5);
  }

  private finalizeApproval(transcript: string, matchedCount: number): void {
    if (this.approved) return;
    this.approved = true;
    this.accumulatedTranscript = transcript;
    this.currentInterim = '';
    this.diagnosticCode = 'ASR-NL: GEVERIFIEERD (ART. 7:450)';
    this.statusMessage = 'MONDELINGE BEKENTENIS GEREGISTREERD & GEARCHIVEERD';

    updateState({ speechTranscript: transcript });
    playScanConfirm();
    vibrateDevice([45, 35, 85]);

    this.stop();

    this.callbacks.onUpdate({
      isRecording: false,
      finalTranscript: transcript,
      interimTranscript: '',
      matchedCount,
      approved: true,
      showFallbackBtn: false,
      statusMessage: this.statusMessage,
      diagnosticCode: this.diagnosticCode,
      barLevels: [0.14, 0.14, 0.14, 0.14, 0.14, 0.14, 0.14, 0.14],
    });
  }

  public stop(): void {
    this.active = false;
    this.speechDetectedActive = false;

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.approveDelayTimer !== null) {
      clearTimeout(this.approveDelayTimer);
      this.approveDelayTimer = null;
    }
    if (this.recognition) {
      const rec = this.recognition;
      this.recognition = null;
      try {
        rec.onend = null;
        rec.onresult = null;
        rec.onerror = null;
        rec.onaudiostart = null;
        rec.onsoundstart = null;
        rec.onspeechstart = null;
        rec.onspeechend = null;
        rec.onsoundend = null;
        rec.abort();
      } catch {
        // Ignore abort race
      }
    }
  }

  private loopEqualizer = (): void => {
    if (!this.active || this.approved) return;

    const now = performance.now();
    const voiceHot = this.speechDetectedActive || now - this.lastVoiceEventAt < 700;

    for (let i = 0; i < 8; i++) {
      let target = 0.15;
      if (voiceHot) {
        const w1 = Math.sin(now * 0.016 + i * 0.85);
        const w2 = Math.cos(now * 0.027 - i * 1.15);
        const envelope = i >= 2 && i <= 5 ? 1.0 : 0.76; // Menselijke stem-formanten sterker in midden
        target = Math.max(0.22, Math.min(0.98, (0.52 + 0.28 * w1 + 0.22 * w2) * envelope));
      } else {
        target = 0.13 + Math.abs(Math.sin(now * 0.0045 + i * 0.7)) * 0.08;
      }
      const prev = this.smoothedBars[i] ?? 0.14;
      this.smoothedBars[i] = prev + (target - prev) * 0.32;
    }

    const pool = normalizeDutchSpeech(
      `${this.accumulatedAltPool} ${this.currentInterimAltPool} ${this.accumulatedTranscript} ${this.currentInterim}`
    );
    const matchedIds = findMatchedKeywordIds(pool);

    this.callbacks.onUpdate({
      isRecording: true,
      finalTranscript: this.accumulatedTranscript,
      interimTranscript: this.currentInterim,
      matchedCount: matchedIds.length,
      approved: false,
      showFallbackBtn: this.showFallbackBtn,
      statusMessage: this.statusMessage,
      diagnosticCode: this.diagnosticCode,
      barLevels: [...this.smoothedBars],
    });

    this.rafId = requestAnimationFrame(this.loopEqualizer);
  };

  private emitSnapshot(): void {
    const pool = normalizeDutchSpeech(
      `${this.accumulatedAltPool} ${this.currentInterimAltPool} ${this.accumulatedTranscript} ${this.currentInterim}`
    );
    const matchedIds = findMatchedKeywordIds(pool);

    this.callbacks.onUpdate({
      isRecording: this.active && !this.approved,
      finalTranscript: this.accumulatedTranscript,
      interimTranscript: this.currentInterim,
      matchedCount: matchedIds.length,
      approved: this.approved,
      showFallbackBtn: this.showFallbackBtn,
      statusMessage: this.statusMessage,
      diagnosticCode: this.diagnosticCode,
      barLevels: [...this.smoothedBars],
    });
  }
}
