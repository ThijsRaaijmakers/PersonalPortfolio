/**
 * Klinische Web Audio API synthesizer & haptische feedback voor MijnGGZ (/thomas).
 * Genereert authentieke medische pieptonen en hartslag-gesynchroniseerde lub-dub haptiek.
 * Alle browser-API's zijn volledig afgeschermd met try/catch (zero-crash policy).
 */

let audioCtx: AudioContext | null = null;
let lastLubDubTimestamp = 0;

function getOrCreateContext(): AudioContext | null {
  try {
    if (typeof window === 'undefined') return null;
    if (!audioCtx) {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return null;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  } catch {
    return null;
  }
}

export function initClinicalAudio(): void {
  try {
    const ctx = getOrCreateContext();
    if (!ctx) return;
    // Onhoorbare korte puls om Android Chrome AudioContext te ontgrendelen
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.02);
  } catch {
    // Ignore audio unlock restrictions
  }
}

export function vibrateDevice(pattern: number | number[]): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {
    // Ignore unsupported vibration API
  }
}

export function stopVibration(): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(0);
    }
  } catch {
    // Ignore
  }
}

/**
 * Voelbare lub-dub hartslagtrilling voor Android Chrome, gesynchroniseerd met de R-piek.
 * Beschermd tegen overlappende vibrate()-aanroepen.
 */
export function triggerLubDubHaptic(bpm: number): void {
  const now = performance.now();
  // Langste patroon duurt 140ms; voorkom overlap bij snelle opeenvolging
  if (now - lastLubDubTimestamp < 175) return;
  lastLubDubTimestamp = now;

  if (bpm <= 95) {
    vibrateDevice([38, 65, 24]);
  } else if (bpm <= 125) {
    vibrateDevice([48, 50, 30]);
  } else {
    vibrateDevice([60, 40, 40]);
  }
}

function scheduleTone(
  freq: number,
  startOffset: number,
  duration: number,
  type: OscillatorType = 'sine',
  peakGain = 0.12
): void {
  try {
    const ctx = getOrCreateContext();
    if (!ctx) return;

    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.001, peakGain), now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + duration + 0.015);
  } catch {
    // Fail silently if audio device unavailable
  }
}

/** Korte zakelijke start-biep bij openen van het dossier (Stap 0 -> Stap 1) */
export function playStartChime(): void {
  scheduleTone(784.0, 0.0, 0.09, 'sine', 0.11);
  scheduleTone(1046.5, 0.095, 0.16, 'sine', 0.13);
}

/** Subtiele klinische klik voor knoppen en formulierstappen */
export function playClinicalTick(): void {
  scheduleTone(1180, 0.0, 0.03, 'sine', 0.05);
}

/** Duidelijke klinische omschakel-biep wanneer Vraag 2.2 omslaat naar therapie-uren */
export function playSliderFlipTone(): void {
  scheduleTone(660.0, 0.0, 0.055, 'triangle', 0.11);
  scheduleTone(987.77, 0.06, 0.09, 'sine', 0.13);
}

/** Positieve medische scan-/verificatiebevestiging */
export function playScanConfirm(): void {
  scheduleTone(987.77, 0.0, 0.08, 'sine', 0.12);
  scheduleTone(1318.51, 0.085, 0.08, 'sine', 0.12);
  scheduleTone(1567.98, 0.17, 0.19, 'sine', 0.14);
}

/** Droge medische fout-/weigeringstoon (glimlach, onbevoegde of kruidenpotjes) */
export function playMedicalError(): void {
  scheduleTone(330.0, 0.0, 0.12, 'triangle', 0.16);
  scheduleTone(246.94, 0.135, 0.2, 'triangle', 0.18);
}

/** Authentieke ICU ECG R-piek hartslag-biep; toonhoogte stijgt subtiel met BPM */
export function playEcgPulseBeep(bpm: number): void {
  const normalized = Math.max(0, Math.min(1, (bpm - 70) / 80));
  const freq = 1020 + normalized * 320;
  scheduleTone(freq, 0.0, 0.055, 'sine', 0.1 + normalized * 0.04);
}

/** Klinisch tachycardie-alarmsignaal bij bereiken van 148 BPM op de PPG-scan */
export function playStressAlarm(): void {
  scheduleTone(880, 0.0, 0.11, 'triangle', 0.18);
  scheduleTone(659.25, 0.12, 0.11, 'triangle', 0.18);
  scheduleTone(880, 0.24, 0.11, 'triangle', 0.18);
  scheduleTone(659.25, 0.36, 0.18, 'triangle', 0.2);
}
