/**
 * Klinische Web Audio API synthesizer & haptische feedback voor MijnGGZ (/thomas).
 * Genereert authentieke medische pieptonen zonder externe audiobestanden.
 * Alle browser-API's zijn volledig afgeschermd met try/catch (zero-crash policy).
 */

let audioCtx: AudioContext | null = null;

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

export function vibrateDevice(pattern: number | number[]): boolean {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      return navigator.vibrate(pattern);
    }
  } catch {
    // Ignore unsupported vibration API
  }
  return false;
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

/** Zachte klinische registratie-biep wanneer een behandelaar live in de MDO-lobby verschijnt */
export function playParticipantJoinBeep(): void {
  scheduleTone(880.0, 0.0, 0.065, 'sine', 0.09);
  scheduleTone(1174.66, 0.07, 0.12, 'sine', 0.11);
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

/** Authentieke ICU ECG R-piek hartslag-biep; subtiel bovenop de warme lub-dub hartslag */
export function playEcgPulseBeep(bpm: number): void {
  const normalized = Math.max(0, Math.min(1, (bpm - 70) / 80));
  const freq = 1020 + normalized * 320;
  scheduleTone(freq, 0.0, 0.05, 'sine', 0.05 + normalized * 0.025);
}

/**
 * Fysiek klinkende mono hartslag-thump (S1 Lub + S2 Dub) voor zowel smartphone-speakers
 * als TV/soundbar via Samsung Smart View:
 * - Lub (S1): sine 155 Hz -> 85 Hz over lubMs + triangle 2e harmonische (279 Hz -> 153 Hz, gain ~0.22)
 * - Dub (S2): na lubMs + gapMs, sine 190 Hz -> 105 Hz over dubMs + triangle 2e harmonische (~0.65x gain)
 * - Strakke 8 ms attack en klikvrije +25 ms exponential release.
 */
export function playHeartbeatLubDub(
  lubMs: number,
  gapMs: number,
  dubMs: number,
  intensity = 0.85
): void {
  try {
    const ctx = getOrCreateContext();
    if (!ctx) return;

    const clamped = Math.max(0.35, Math.min(1.15, intensity));
    const masterMono = ctx.createGain();
    try {
      masterMono.channelCount = 1;
      masterMono.channelCountMode = 'explicit';
      masterMono.channelInterpretation = 'speakers';
    } catch {
      // Fallback indien oudere browser channelCount-opties negeert
    }
    masterMono.gain.setValueAtTime(1.0, ctx.currentTime);
    masterMono.connect(ctx.destination);

    const scheduleHeartValve = (
      startOffsetSec: number,
      durationMs: number,
      f0Start: number,
      f0End: number,
      h2Start: number,
      h2End: number,
      fundPeakGain: number,
      harmPeakGain: number
    ): void => {
      const t0 = ctx.currentTime + Math.max(0, startOffsetSec);
      const bodySec = Math.max(0.028, durationMs / 1000);
      const attackSec = 0.008;
      const releaseSec = 0.025;
      const tAttackEnd = t0 + Math.min(attackSec, bodySec * 0.45);
      const tBodyEnd = t0 + bodySec;
      const tReleaseEnd = tBodyEnd + releaseSec;

      // Grondtoon (mono sine pitch-sweep)
      const oscFund = ctx.createOscillator();
      const gainFund = ctx.createGain();
      oscFund.type = 'sine';
      oscFund.frequency.setValueAtTime(f0Start, t0);
      oscFund.frequency.exponentialRampToValueAtTime(f0End, tBodyEnd);

      gainFund.gain.setValueAtTime(0.0001, t0);
      gainFund.gain.linearRampToValueAtTime(Math.max(0.002, fundPeakGain), tAttackEnd);
      gainFund.gain.exponentialRampToValueAtTime(Math.max(0.001, fundPeakGain * 0.55), tBodyEnd);
      gainFund.gain.exponentialRampToValueAtTime(0.0001, tReleaseEnd);

      oscFund.connect(gainFund);
      gainFund.connect(masterMono);
      oscFund.start(t0);
      oscFund.stop(tReleaseEnd + 0.008);

      // 2e harmonische (zachte triangle voor warmte op TV én hoorbaarheid boven smartphone roll-off)
      const oscHarm = ctx.createOscillator();
      const gainHarm = ctx.createGain();
      oscHarm.type = 'triangle';
      oscHarm.frequency.setValueAtTime(h2Start, t0);
      oscHarm.frequency.exponentialRampToValueAtTime(h2End, tBodyEnd);

      gainHarm.gain.setValueAtTime(0.0001, t0);
      gainHarm.gain.linearRampToValueAtTime(Math.max(0.002, harmPeakGain), tAttackEnd);
      gainHarm.gain.exponentialRampToValueAtTime(Math.max(0.001, harmPeakGain * 0.45), tBodyEnd);
      gainHarm.gain.exponentialRampToValueAtTime(0.0001, tReleaseEnd);

      oscHarm.connect(gainHarm);
      gainHarm.connect(masterMono);
      oscHarm.start(t0);
      oscHarm.stop(tReleaseEnd + 0.008);
    };

    const lubFundGain = 0.44 * clamped;
    const lubHarmGain = 0.22 * clamped;

    // S1 (Lub): 155 Hz -> 85 Hz + triangle 279 Hz -> 153 Hz
    scheduleHeartValve(0, lubMs, 155, 85, 279, 153, lubFundGain, lubHarmGain);

    // S2 (Dub): na lubMs + gapMs, 190 Hz -> 105 Hz + triangle 342 Hz -> 189 Hz (~0.65x gain)
    const dubDelaySec = Math.max(0.05, (lubMs + gapMs) / 1000);
    scheduleHeartValve(
      dubDelaySec,
      dubMs,
      190,
      105,
      342,
      189,
      lubFundGain * 0.65,
      lubHarmGain * 0.65
    );
  } catch {
    // Fail silently if Web Audio unavailable
  }
}

/** Klinisch tachycardie-alarmsignaal bij bereiken van 148 BPM op de PPG-scan */
export function playStressAlarm(): void {
  scheduleTone(880, 0.0, 0.11, 'triangle', 0.18);
  scheduleTone(659.25, 0.12, 0.11, 'triangle', 0.18);
  scheduleTone(880, 0.24, 0.11, 'triangle', 0.18);
  scheduleTone(659.25, 0.36, 0.18, 'triangle', 0.2);
}

/** Klinische meldkamer-notificatietoon voor live REGIE_ALERT berichten op de TV */
export function playMeldkamerAlert(severity: 'info' | 'warning' | 'urgent'): void {
  if (severity === 'urgent') {
    scheduleTone(783.99, 0.0, 0.09, 'triangle', 0.17);
    scheduleTone(1046.5, 0.1, 0.09, 'triangle', 0.17);
    scheduleTone(783.99, 0.2, 0.15, 'triangle', 0.19);
  } else if (severity === 'warning') {
    scheduleTone(659.25, 0.0, 0.1, 'sine', 0.14);
    scheduleTone(523.25, 0.11, 0.15, 'sine', 0.15);
  } else {
    scheduleTone(880.0, 0.0, 0.075, 'sine', 0.12);
    scheduleTone(1174.66, 0.085, 0.13, 'sine', 0.13);
  }
}
