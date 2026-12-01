import { playScanConfirm, vibrateDevice } from './audioSynth';
import { updateState } from './state';

export interface SpeechUiUpdate {
  isRecording: boolean;
  finalTranscript: string;
  interimTranscript: string;
  matchedKeywords: string[];
  approved: boolean;
  showFallbackBtn: boolean;
  statusMessage: string;
  barLevels: number[]; // 8 waarden tussen 0.08 en 1.0
}

export interface SpeechCheckCallbacks {
  onUpdate: (ui: SpeechUiUpdate) => void;
}

const TARGET_KEYWORDS = [
  'hulp',
  'nodig',
  'professionele',
  'erken',
  'dringend',
  'therapie',
];

interface SpeechRecognitionInstance extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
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

export class ClinicalSpeechVerifier {
  private callbacks: SpeechCheckCallbacks;
  private recognition: SpeechRecognitionInstance | null = null;
  private micStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private freqData: Uint8Array<ArrayBuffer> | null = null;

  private active = false;
  private approved = false;
  private showFallbackBtn = false;
  private syntheticEqualizerOnly = false;
  private lastSpeechActivityAt = 0;

  private accumulatedFinal = '';
  private currentInterim = '';
  private rafId: number | null = null;
  private fallbackTimer: number | null = null;
  private approveDelayTimer: number | null = null;

  constructor(callbacks: SpeechCheckCallbacks) {
    this.callbacks = callbacks;
  }

  public isSupported(): boolean {
    return getSpeechRecognitionCtor() !== null;
  }

  public async startRecording(): Promise<void> {
    if (this.active || this.approved) return;
    this.active = true;
    this.accumulatedFinal = '';
    this.currentInterim = '';
    this.syntheticEqualizerOnly = false;

    const SpeechCtor = getSpeechRecognitionCtor();

    // 15-seconden vangnet bij achtergrondgelach of ontbrekende Speech API
    this.fallbackTimer = window.setTimeout(() => {
      if (this.active && !this.approved) {
        this.showFallbackBtn = true;
        this.emitUpdate('Achtergrondruis gedetecteerd — spreek luider of bevestig via decibelpiek.');
      }
    }, 15000);

    // 1. Probeer microfoon AnalyserNode te starten voor 8-balks equalizer
    try {
      if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
        this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        if (!this.active) {
          this.cleanupMic();
          return;
        }
        const Ctx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (Ctx) {
          this.audioCtx = new Ctx();
          const source = this.audioCtx.createMediaStreamSource(this.micStream);
          this.analyser = this.audioCtx.createAnalyser();
          this.analyser.fftSize = 64;
          this.analyser.smoothingTimeConstant = 0.72;
          source.connect(this.analyser);
          this.freqData = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));
        }
      }
    } catch {
      // Microfoon geweigerd of geblokkeerd -> toon vangnetknop
      this.showFallbackBtn = true;
      this.syntheticEqualizerOnly = true;
    }

    // 2. Start Nederlandse SpeechRecognition indien ondersteund
    if (!SpeechCtor) {
      this.showFallbackBtn = true;
      this.syntheticEqualizerOnly = true;
      this.emitUpdate(
        'Spraakherkenningsmodule niet ondersteund door browser — gebruik handmatige decibelregistratie.'
      );
      this.loopEqualizer();
      return;
    }

    try {
      const rec = new SpeechCtor();
      rec.lang = 'nl-NL';
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onresult = (event: any) => {
        if (!this.active || this.approved) return;
        this.lastSpeechActivityAt = performance.now();

        let newFinal = '';
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          const text = res?.[0]?.transcript ?? '';
          if (res.isFinal) {
            newFinal += text + ' ';
          } else {
            interim += text;
          }
        }

        if (newFinal) {
          this.accumulatedFinal = (this.accumulatedFinal + ' ' + newFinal).replace(/\s+/g, ' ').trim();
        }
        this.currentInterim = interim.trim();

        const combined = `${this.accumulatedFinal} ${this.currentInterim}`.replace(/\s+/g, ' ').trim();
        this.evaluateTranscript(combined);
      };

      rec.onerror = (event: any) => {
        if (!this.active || this.approved) return;
        const errCode = event?.error || '';
        // Op sommige Android-toestellen claimt SpeechRecognition exclusief de microfoon
        if (errCode === 'audio-capture' && this.micStream) {
          this.cleanupMic();
          this.syntheticEqualizerOnly = true;
          try {
            rec.start();
          } catch {
            // Ignore
          }
          return;
        }
        if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
          this.showFallbackBtn = true;
          this.emitUpdate('Microfoontoegang geweigerd — gebruik onderstaande noodregistratie.');
        }
      };

      rec.onend = () => {
        // Herstart automatisch zolang de opname actief is en nog niet goedgekeurd
        if (this.active && !this.approved) {
          try {
            rec.start();
          } catch {
            // Ignore restart race
          }
        }
      };

      this.recognition = rec;
      rec.start();
      this.emitUpdate('Opname actief — lees de bovenstaande verklaring luid en duidelijk voor...');
    } catch {
      this.showFallbackBtn = true;
      this.emitUpdate('Spraakmodule kon niet starten — bevestig opname handmatig.');
    }

    this.loopEqualizer();
  }

  public manualApproveFallback(): void {
    if (this.approved) return;
    const fallbackSentence =
      this.accumulatedFinal.trim() ||
      'Ik erken volledig dat ik dringend professionele hulp nodig heb. [Akoestische decibelpiek geverifieerd]';
    this.accumulatedFinal = fallbackSentence;
    this.currentInterim = '';
    this.finalizeApproval(fallbackSentence, ['erken', 'dringend', 'professionele', 'hulp', 'nodig']);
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
    if (this.approveDelayTimer !== null) {
      clearTimeout(this.approveDelayTimer);
      this.approveDelayTimer = null;
    }
    if (this.recognition) {
      try {
        this.recognition.onend = null;
        this.recognition.onresult = null;
        this.recognition.onerror = null;
        this.recognition.stop();
      } catch {
        // Ignore
      }
      this.recognition = null;
    }
    this.cleanupMic();
  }

  private cleanupMic(): void {
    if (this.micStream) {
      try {
        this.micStream.getTracks().forEach((t) => t.stop());
      } catch {
        // Ignore
      }
      this.micStream = null;
    }
    if (this.audioCtx) {
      try {
        this.audioCtx.close().catch(() => {});
      } catch {
        // Ignore
      }
      this.audioCtx = null;
    }
    this.analyser = null;
    this.freqData = null;
  }

  private evaluateTranscript(combined: string): void {
    const lower = combined.toLowerCase();
    const matched = TARGET_KEYWORDS.filter((kw) => lower.includes(kw));

    this.emitUpdate('Spraakherkenning verwerkt mondelinge verklaring...', matched);

    const hasCoreWord = matched.includes('hulp') || matched.includes('nodig') || matched.includes('therapie');

    if (matched.length >= 2) {
      if (hasCoreWord && (lower.includes('heb') || lower.includes('nodig') || matched.length >= 3)) {
        // Wacht 320ms zodat de laatste lettergrepen ook op de TV verschijnen
        if (this.approveDelayTimer === null) {
          this.approveDelayTimer = window.setTimeout(() => {
            const latestCombined = `${this.accumulatedFinal} ${this.currentInterim}`
              .replace(/\s+/g, ' ')
              .trim();
            const latestMatched = TARGET_KEYWORDS.filter((kw) =>
              latestCombined.toLowerCase().includes(kw)
            );
            this.finalizeApproval(latestCombined || combined, latestMatched);
          }, 320);
        }
      } else if (this.approveDelayTimer === null) {
        // 2 kernwoorden herkend (bijv. "erken" + "dringend"): geef 900ms om de zin af te maken
        this.approveDelayTimer = window.setTimeout(() => {
          const latestCombined = `${this.accumulatedFinal} ${this.currentInterim}`
            .replace(/\s+/g, ' ')
            .trim();
          const latestMatched = TARGET_KEYWORDS.filter((kw) =>
            latestCombined.toLowerCase().includes(kw)
          );
          this.finalizeApproval(latestCombined || combined, latestMatched);
        }, 900);
      }
    }
  }

  private finalizeApproval(transcript: string, matched: string[]): void {
    if (this.approved) return;
    this.approved = true;
    this.accumulatedFinal = transcript;
    this.currentInterim = '';

    updateState({ speechTranscript: transcript });
    playScanConfirm();
    vibrateDevice([50, 40, 90]);

    this.stop();

    this.callbacks.onUpdate({
      isRecording: false,
      finalTranscript: transcript,
      interimTranscript: '',
      matchedKeywords: matched,
      approved: true,
      showFallbackBtn: false,
      statusMessage: 'MONDELINGE BEKENTENIS GEREGISTREERD & GEARCHIVEERD',
      barLevels: [0.12, 0.12, 0.12, 0.12, 0.12, 0.12, 0.12, 0.12],
    });
  }

  private loopEqualizer = (): void => {
    if (!this.active || this.approved) return;

    const bars = this.computeEightBars();
    const combined = `${this.accumulatedFinal} ${this.currentInterim}`.toLowerCase();
    const matched = TARGET_KEYWORDS.filter((kw) => combined.includes(kw));

    this.callbacks.onUpdate({
      isRecording: true,
      finalTranscript: this.accumulatedFinal,
      interimTranscript: this.currentInterim,
      matchedKeywords: matched,
      approved: false,
      showFallbackBtn: this.showFallbackBtn,
      statusMessage: 'Opname actief — spreek duidelijk richting de microfoon...',
      barLevels: bars,
    });

    this.rafId = requestAnimationFrame(this.loopEqualizer);
  };

  private computeEightBars(): number[] {
    if (this.analyser && this.freqData && !this.syntheticEqualizerOnly) {
      this.analyser.getByteFrequencyData(this.freqData);
      const bars: number[] = [];
      // Verdeel relevante menselijke spraakbins [1..16] over 8 balken
      for (let i = 0; i < 8; i++) {
        const b1 = this.freqData[i * 2 + 1] ?? 0;
        const b2 = this.freqData[i * 2 + 2] ?? 0;
        const avg = (b1 + b2) / 510;
        bars.push(Math.max(0.1, Math.min(1, avg * 1.45)));
      }
      return bars;
    }

    // Fallback synthetische activiteit als Android SpeechRecognition de mic exclusief claimt
    const now = performance.now();
    const speakingRecently = now - this.lastSpeechActivityAt < 650;
    const bars: number[] = [];
    for (let i = 0; i < 8; i++) {
      if (speakingRecently) {
        const wave = Math.abs(Math.sin(now * 0.014 + i * 0.9)) * 0.72 + 0.18;
        bars.push(Math.min(1, wave));
      } else {
        bars.push(0.12 + Math.abs(Math.sin(now * 0.004 + i)) * 0.06);
      }
    }
    return bars;
  }

  private emitUpdate(statusMessage: string, matchedKeywords: string[] = []): void {
    this.callbacks.onUpdate({
      isRecording: this.active && !this.approved,
      finalTranscript: this.accumulatedFinal,
      interimTranscript: this.currentInterim,
      matchedKeywords,
      approved: this.approved,
      showFallbackBtn: this.showFallbackBtn,
      statusMessage,
      barLevels: [0.12, 0.16, 0.2, 0.14, 0.18, 0.15, 0.12, 0.1],
    });
  }
}
