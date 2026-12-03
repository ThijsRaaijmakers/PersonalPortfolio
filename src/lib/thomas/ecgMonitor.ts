import {
  playEcgPulseBeep,
  playMedicalError,
  playStressAlarm,
  stopVibration,
  vibrateDevice,
} from './audioSynth';
import { formatDutchNumber, updateState } from './state';

export interface EcgTelemetryUpdate {
  bpmText: string;
  spo2Text: string;
  hrvText: string;
  gsrText: string;
  signalBadgeText: string;
  statusText: string;
  statusTone: 'neutral' | 'teal' | 'warning' | 'alarm';
  progressPct: number;
  elapsedSecText: string;
  isPressing: boolean;
  completed: boolean;
  earlyReleaseWarning: boolean;
}

export interface EcgMonitorCallbacks {
  onUpdate: (data: EcgTelemetryUpdate) => void;
  onBeat?: (isAlarm: boolean) => void;
  onVibrateLog?: (ms: number, ok: boolean, count: number) => void;
  onComplete: () => void;
}

export interface ScheduledBeat {
  timeMs: number;
  bpm: number;
}

export const SCAN_HOLD_DURATION_MS = 14500;
const START_LOCK_PULSE_MS = 40;
const BEAT_WINDOW_MIN_MS = 1500;
const BEAT_WINDOW_MAX_MS = 14300;
const MIN_PULSE_GAP_MS = 20;

interface SingleIntLubDubSpec {
  lubMs: number;
  dubOffsetMs: number;
  dubMs: number;
}

/**
 * Samsung One UI gekalibreerde single-integer Lub-Dub specificatie per hartslag:
 * - 70–95 BPM:   lub op beatMs -> 75ms,  dub op beatMs + 160 -> 45ms
 * - 96–125 BPM:  lub op beatMs -> 90ms,  dub op beatMs + 150 -> 55ms
 * - 126–148 BPM: lub op beatMs -> 110ms, dub op beatMs + 145 -> 65ms
 */
function getSingleIntLubDubSpec(bpm: number): SingleIntLubDubSpec {
  if (bpm <= 95) {
    return { lubMs: 75, dubOffsetMs: 160, dubMs: 45 };
  }
  if (bpm <= 125) {
    return { lubMs: 90, dubOffsetMs: 150, dubMs: 55 };
  }
  return { lubMs: 110, dubOffsetMs: 145, dubMs: 65 };
}

/**
 * Deterministische BPM-curve over 14.500 ms:
 * - 1.5s – 6.8s: rustige basislijn (~72 BPM)
 * - 6.8s – 11.5s: sympathische opbouw (76 -> 130 BPM)
 * - 11.5s – 14.5s: stresspiek (134 -> 148 BPM)
 */
function targetBpmAtMs(tMs: number): number {
  if (tMs < 6800) {
    const t = Math.max(0, (tMs - 1500) / 5300);
    return 71.5 + Math.sin(t * Math.PI * 2) * 1.1 + t * 1.5;
  }
  if (tMs < 11500) {
    const t = (tMs - 6800) / 4700;
    return 76 + t * 54; // 76 -> 130 BPM
  }
  const t = Math.min(1, (tMs - 11500) / 3000);
  return 134 + t * 14; // 134 -> 148 BPM
}

/**
 * Bouwt de gedeelde beatTimestampsMs-tijdlijn (1500 ms – 14300 ms) zodat visuele ECG R-pieken,
 * ICU-audiobiepjes en geplande single-integer setTimeout-pulsen exact synchroon lopen.
 */
export function buildPpgBeatSchedule(): ScheduledBeat[] {
  const beats: ScheduledBeat[] = [];
  let cursorMs = 1560; // Eerste rustige hartslag na sensor-lock (0–1.5s)

  while (cursorMs <= BEAT_WINDOW_MAX_MS) {
    const bpm = Math.round(targetBpmAtMs(cursorMs));
    beats.push({ timeMs: Math.round(cursorMs), bpm });
    const intervalMs = 60000 / bpm;
    cursorMs += intervalMs;
  }

  return beats;
}

/**
 * Berekent een realistische P-QRS-T golfvorm op basis van de hartslagfase [0..1),
 * met R-piek exact op phase = 0.305.
 */
function computePqrstAmplitude(phase: number): number {
  const gaussian = (x: number, mu: number, sigma: number, amp: number): number => {
    const z = (x - mu) / sigma;
    return amp * Math.exp(-0.5 * z * z);
  };

  return (
    gaussian(phase, 0.15, 0.032, 0.16) + // P-top
    gaussian(phase, 0.275, 0.011, -0.18) + // Q-dal
    gaussian(phase, 0.305, 0.013, 1.05) + // R-piek
    gaussian(phase, 0.338, 0.013, -0.28) + // S-dal
    gaussian(phase, 0.54, 0.048, 0.26) // T-top
  );
}

export class ClinicalEcgMonitor {
  private canvas: HTMLCanvasElement;
  private callbacks: EcgMonitorCallbacks;
  private beatTimestampsMs: ScheduledBeat[];

  private active = false;
  private pressing = false;
  private completed = false;

  private pressStartPerfMs = 0;
  private pressElapsedMs = 0;
  private nextBeatIndex = 0;
  private vibrationTimers: number[] = [];
  private vibrateFireCount = 0;
  private postCompleteBeatPhase = 0;
  private lastFrameTime = 0;
  private rafId: number | null = null;

  private currentBpm = 72;
  private currentGsr = 2.4;

  private ecgSamples: number[] = [];
  private gsrSamples: number[] = [];
  private maxSamples = 240;

  constructor(canvas: HTMLCanvasElement, callbacks: EcgMonitorCallbacks) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.beatTimestampsMs = buildPpgBeatSchedule();

    console.debug('[MijnGGZ PPG] Single-integer setTimeout beat-tijdlijn berekend:', {
      beatsCount: this.beatTimestampsMs.length,
      firstBeatMs: this.beatTimestampsMs[0]?.timeMs ?? 0,
      lastBeatMs: this.beatTimestampsMs[this.beatTimestampsMs.length - 1]?.timeMs ?? 0,
    });
  }

  public isScanning(): boolean {
    return this.active && this.pressing && !this.completed;
  }

  private clearVibrationTimers(): void {
    for (const timerId of this.vibrationTimers) {
      window.clearTimeout(timerId);
    }
    this.vibrationTimers = [];
  }

  private fireSingleIntegerVibrate(durationMs: number): void {
    const safeMs = Math.max(1, Math.round(durationMs));
    const ok = vibrateDevice(safeMs);
    this.vibrateFireCount += 1;
    this.callbacks.onVibrateLog?.(safeMs, ok, this.vibrateFireCount);
  }

  private scheduleHeartbeatVibrationTimers(): void {
    this.clearVibrationTimers();

    // 1. Synchrone bevestigingspuls op 0 ms (binnen pointerdown user-gesture)
    this.fireSingleIntegerVibrate(START_LOCK_PULSE_MS);
    let lastScheduledEndMs = START_LOCK_PULSE_MS;

    // 2. Plan alle hartslagen (1500 ms – 14300 ms) als losse single-integer setTimeout-pulsen
    const beats = this.beatTimestampsMs;
    for (let i = 0; i < beats.length; i++) {
      const beat = beats[i]!;
      const beatMs = beat.timeMs;
      if (beatMs < BEAT_WINDOW_MIN_MS || beatMs > BEAT_WINDOW_MAX_MS) {
        continue;
      }

      const nextBeatOrAlarmMs =
        i + 1 < beats.length && beats[i + 1]!.timeMs <= BEAT_WINDOW_MAX_MS
          ? beats[i + 1]!.timeMs
          : SCAN_HOLD_DURATION_MS;

      const { lubMs, dubOffsetMs, dubMs } = getSingleIntLubDubSpec(beat.bpm);

      // Plan LUB alleen als er geen overlap is met vorige puls of eindalarm
      if (
        beatMs >= lastScheduledEndMs + MIN_PULSE_GAP_MS &&
        beatMs + lubMs + MIN_PULSE_GAP_MS <= SCAN_HOLD_DURATION_MS
      ) {
        const lubTimer = window.setTimeout(() => {
          if (!this.active || !this.pressing || this.completed) return;
          this.fireSingleIntegerVibrate(lubMs);
        }, beatMs);
        this.vibrationTimers.push(lubTimer);
        lastScheduledEndMs = beatMs + lubMs;

        // Plan DUB alleen als de volgende hartslag (of het 14500ms eindalarm) niet te dichtbij zit
        const dubStartMs = beatMs + dubOffsetMs;
        const dubEndMs = dubStartMs + dubMs;
        if (
          dubStartMs >= lastScheduledEndMs + MIN_PULSE_GAP_MS &&
          dubEndMs + MIN_PULSE_GAP_MS <= nextBeatOrAlarmMs
        ) {
          const dubTimer = window.setTimeout(() => {
            if (!this.active || !this.pressing || this.completed) return;
            this.fireSingleIntegerVibrate(dubMs);
          }, dubStartMs);
          this.vibrationTimers.push(dubTimer);
          lastScheduledEndMs = dubEndMs;
        }
      }
    }

    // 3. Eindalarm op 14500 ms: 3 losse single-integer pulsen (14500: 180, 14760: 180, 15020: 400)
    const alarmPulses: Array<{ delayMs: number; durationMs: number }> = [
      { delayMs: 14500, durationMs: 180 },
      { delayMs: 14760, durationMs: 180 },
      { delayMs: 15020, durationMs: 400 },
    ];

    for (const alarm of alarmPulses) {
      const alarmTimer = window.setTimeout(() => {
        if (!this.active) return;
        this.fireSingleIntegerVibrate(alarm.durationMs);
      }, alarm.delayMs);
      this.vibrationTimers.push(alarmTimer);
    }
  }

  public start(): void {
    this.stop();
    this.active = true;
    this.pressing = false;
    this.completed = false;
    this.pressElapsedMs = 0;
    this.nextBeatIndex = 0;
    this.vibrateFireCount = 0;
    this.currentBpm = 72;
    this.currentGsr = 2.4;
    this.postCompleteBeatPhase = 0;

    this.ecgSamples = new Array(this.maxSamples).fill(0);
    this.gsrSamples = new Array(this.maxSamples).fill(0.12);

    this.callbacks.onUpdate({
      bpmText: '--',
      spo2Text: '--',
      hrvText: '--',
      gsrText: '--',
      signalBadgeText: 'SIGNAAL: WACHT OP CONTACT',
      statusText: 'Plaats en houd uw duim op de vingerafdruksensor.',
      statusTone: 'neutral',
      progressPct: 0,
      elapsedSecText: '0,0s / 14,5s',
      isPressing: false,
      completed: false,
      earlyReleaseWarning: false,
    });

    this.lastFrameTime = performance.now();
    this.loop();
  }

  public stop(): void {
    this.active = false;
    this.pressing = false;
    this.clearVibrationTimers();
    stopVibration();
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  /**
   * Wordt direct synchroon vanuit `pointerdown` op de vingerafdruksensor aangeroepen.
   * Vuurt op 0 ms synchroon navigator.vibrate(40) af en plant alle losse single-integer setTimeout-pulsen.
   */
  public handlePressStart(): void {
    if (!this.active || this.completed || this.pressing) return;
    this.pressing = true;
    this.pressStartPerfMs = performance.now();
    this.pressElapsedMs = 0;
    this.nextBeatIndex = 0;
    this.scheduleHeartbeatVibrationTimers();
  }

  public handlePressEnd(): void {
    if (!this.active || this.completed || !this.pressing) return;
    this.pressing = false;
    this.pressElapsedMs = 0;
    this.nextBeatIndex = 0;
    this.clearVibrationTimers();
    stopVibration();
    playMedicalError();

    this.callbacks.onUpdate({
      bpmText: '--',
      spo2Text: '--',
      hrvText: '--',
      gsrText: '--',
      signalBadgeText: 'SIGNAAL: ONDERBROKEN',
      statusText: 'Vingercontact verbroken — plaats uw duim opnieuw op de sensor.',
      statusTone: 'warning',
      progressPct: 0,
      elapsedSecText: '0,0s / 14,5s',
      isPressing: false,
      completed: false,
      earlyReleaseWarning: true,
    });
  }

  private loop = (): void => {
    if (!this.active) return;

    const now = performance.now();
    const dt = Math.min(50, Math.max(1, now - this.lastFrameTime));
    this.lastFrameTime = now;

    this.stepSimulation(dt, now);
    this.renderCanvas();

    this.rafId = requestAnimationFrame(this.loop);
  };

  /**
   * Berekent de exacte ECG-fase [0..1) zodat elke visuele R-piek (0.305)
   * op de milliseconde samenvalt met `beatTimestampsMs[i].timeMs` en de lub-dub vibratie.
   */
  private computeSynchronizedPhase(tMs: number): number {
    const beats = this.beatTimestampsMs;
    if (!beats.length) return 0;

    const first = beats[0]!;
    if (tMs < first.timeMs) {
      const leadPeriod = 60000 / first.bpm;
      const distBefore = first.timeMs - tMs;
      const progress = 1 - Math.min(1, distBefore / leadPeriod);
      return (0.305 + progress) % 1;
    }

    for (let i = 0; i < beats.length; i++) {
      const cur = beats[i]!;
      const nextTime =
        i + 1 < beats.length ? beats[i + 1]!.timeMs : cur.timeMs + 60000 / cur.bpm;
      if (tMs >= cur.timeMs && tMs < nextTime) {
        const progress = (tMs - cur.timeMs) / Math.max(1, nextTime - cur.timeMs);
        return (0.305 + progress) % 1;
      }
    }

    const last = beats[beats.length - 1]!;
    const tailPeriod = 60000 / last.bpm;
    const progress = ((tMs - last.timeMs) % tailPeriod) / tailPeriod;
    return (0.305 + progress) % 1;
  }

  private stepSimulation(dt: number, now: number): void {
    if (this.pressing && !this.completed) {
      this.pressElapsedMs = Math.min(SCAN_HOLD_DURATION_MS, now - this.pressStartPerfMs);
      const sec = this.pressElapsedMs / 1000;
      const pct = (this.pressElapsedMs / SCAN_HOLD_DURATION_MS) * 100;

      let statusText = 'Ultrasone sensor gekoppeld — basislijn meten...';
      let statusTone: EcgTelemetryUpdate['statusTone'] = 'teal';
      let signalBadgeText = 'SIGNAAL: KALIBREREN...';
      let spo2Val = 98;
      let hrvVal = 64;

      if (sec < 2.5) {
        this.currentBpm = targetBpmAtMs(1500);
        this.currentGsr = 2.38 + (sec / 2.5) * 0.06 + Math.sin(now * 0.015) * 0.025;
        spo2Val = 98;
        hrvVal = 64;
        signalBadgeText = sec < 1.5 ? 'SIGNAAL: KALIBREREN...' : 'SIGNAAL: VERGRENDELD • 98%';
        statusText = 'Ultrasone sensor gekoppeld — basislijn meten...';
        statusTone = 'teal';
      } else if (sec < 6.8) {
        const t = (sec - 2.5) / 4.3;
        this.currentBpm = targetBpmAtMs(this.pressElapsedMs);
        this.currentGsr = 2.44 + t * 0.1 + Math.sin(now * 0.008) * 0.025;
        spo2Val = 98;
        hrvVal = Math.round(64 - t * 2);
        signalBadgeText = 'SIGNAAL: VERGRENDELD • 98%';
        statusText = 'Stabiele basislijn — lees de vraag hardop voor en beantwoord deze...';
        statusTone = 'teal';
      } else if (sec < 11.5) {
        const t = (sec - 6.8) / 4.7;
        this.currentBpm = targetBpmAtMs(this.pressElapsedMs);
        this.currentGsr =
          2.55 +
          t * 0.96 +
          Math.sin(now * 0.023) * 0.085 +
          Math.cos(now * 0.041) * 0.055;
        spo2Val = t < 0.55 ? 98 : 97;
        hrvVal = Math.round(62 - t * 34);
        signalBadgeText = 'SIGNAAL: VERGRENDELD • 98%';
        statusText = 'Verhoogde sympathische respons & micro-tremor gedetecteerd...';
        statusTone = 'warning';
      } else {
        const t = Math.min(1, (sec - 11.5) / 2.6);
        this.currentBpm = Math.min(148, targetBpmAtMs(this.pressElapsedMs));
        this.currentGsr =
          3.54 +
          t * 0.4 +
          Math.sin(now * 0.046) * 0.1 +
          Math.cos(now * 0.071) * 0.065;
        spo2Val = 96;
        hrvVal = Math.round(26 - t * 8);
        signalBadgeText = 'SIGNAAL: AFWIJKING (96%)';
        statusText = 'Afwijkende stressrespons — afwijking verifiëren...';
        statusTone = 'alarm';
      }

      // Vuur uitsluitend ICU-biep en visuele pulsgolf in rAF (alle vibraties draaien via losse setTimeout single-integers)
      while (
        this.nextBeatIndex < this.beatTimestampsMs.length &&
        this.pressElapsedMs >= this.beatTimestampsMs[this.nextBeatIndex]!.timeMs
      ) {
        const beat = this.beatTimestampsMs[this.nextBeatIndex]!;
        this.nextBeatIndex += 1;

        playEcgPulseBeep(beat.bpm);
        this.callbacks.onBeat?.(beat.timeMs >= 11500);
      }

      const syncPhase = this.computeSynchronizedPhase(this.pressElapsedMs);
      let ecgVal = 0;
      if (sec < 1.5) {
        const lockFactor = sec / 1.5;
        const calibNoise =
          (1 - lockFactor) *
          (Math.sin(now * 0.055) * 0.32 + (Math.random() - 0.5) * 0.42);
        ecgVal = computePqrstAmplitude(syncPhase) * lockFactor + calibNoise;
      } else {
        const tremor =
          sec >= 6.8
            ? (Math.random() - 0.5) * 0.08 * Math.min(1.25, (sec - 6.5) / 5.5)
            : (Math.random() - 0.5) * 0.014;
        ecgVal = computePqrstAmplitude(syncPhase) + tremor;
      }

      const gsrNormalized = Math.max(0.08, Math.min(0.95, (this.currentGsr - 2.2) / 2.0));
      this.pushSamples(ecgVal, gsrNormalized);

      if (this.pressElapsedMs >= SCAN_HOLD_DURATION_MS) {
        this.completed = true;
        this.pressing = false;
        this.currentBpm = 148;
        this.currentGsr = 3.94;
        updateState({ peakBpm: 148 });

        // Eindalarm-vibraties (14500ms, 14760ms, 15020ms) draaien al via de setTimeout-scheduler
        playStressAlarm();

        this.callbacks.onUpdate({
          bpmText: '148',
          spo2Text: '96%',
          hrvText: '18 ms',
          gsrText: `${formatDutchNumber(3.94, 2)} (+64%)`,
          signalBadgeText: 'SIGNAAL: AFWIJKING VASTGELEGD',
          statusText: 'Meting afgerond — afwijkende stressrespons vastgelegd.',
          statusTone: 'alarm',
          progressPct: 100,
          elapsedSecText: '14,5s / 14,5s',
          isPressing: false,
          completed: true,
          earlyReleaseWarning: false,
        });
        this.callbacks.onComplete();
        return;
      }

      this.callbacks.onUpdate({
        bpmText: sec < 1.3 ? 'KAL' : `${Math.round(this.currentBpm)}`,
        spo2Text: sec < 1.3 ? '--%' : `${spo2Val}%`,
        hrvText: sec < 1.3 ? '-- ms' : `${hrvVal} ms`,
        gsrText: `${formatDutchNumber(this.currentGsr, 2)} μS`,
        signalBadgeText,
        statusText,
        statusTone,
        progressPct: pct,
        elapsedSecText: `${formatDutchNumber(sec, 1)}s / 14,5s`,
        isPressing: true,
        completed: false,
        earlyReleaseWarning: false,
      });
    } else if (this.completed) {
      const beatsPerMs = 148 / 60000;
      this.postCompleteBeatPhase = (this.postCompleteBeatPhase + dt * beatsPerMs) % 1;
      const tremor = (Math.random() - 0.5) * 0.055;
      const ecgVal = computePqrstAmplitude(this.postCompleteBeatPhase) + tremor;
      const gsrNorm = Math.max(0.76, Math.min(0.95, 0.86 + Math.sin(now * 0.03) * 0.05));
      this.pushSamples(ecgVal, gsrNorm);
    } else {
      const idleNoise = (Math.random() - 0.5) * 0.018;
      this.pushSamples(idleNoise, 0.12 + Math.sin(now * 0.004) * 0.01);
    }
  }

  private pushSamples(ecgVal: number, gsrNorm: number): void {
    this.ecgSamples.push(ecgVal);
    if (this.ecgSamples.length > this.maxSamples) {
      this.ecgSamples.shift();
    }
    this.gsrSamples.push(gsrNorm);
    if (this.gsrSamples.length > this.maxSamples) {
      this.gsrSamples.shift();
    }
  }

  private renderCanvas(): void {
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

    ctx.fillStyle = '#FAFCFD';
    ctx.fillRect(0, 0, cw, ch);

    const minorStep = 6;
    ctx.strokeStyle = '#E8F1F2';
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    for (let x = 0; x <= cw; x += minorStep) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, ch);
    }
    for (let y = 0; y <= ch; y += minorStep) {
      ctx.moveTo(0, y);
      ctx.lineTo(cw, y);
    }
    ctx.stroke();

    const majorStep = minorStep * 5;
    ctx.strokeStyle = '#CFE3E6';
    ctx.lineWidth = 1.0;
    ctx.beginPath();
    for (let x = 0; x <= cw; x += majorStep) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, ch);
    }
    for (let y = 0; y <= ch; y += majorStep) {
      ctx.moveTo(0, y);
      ctx.lineTo(cw, y);
    }
    ctx.stroke();

    const splitY = ch * 0.58;
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, splitY);
    ctx.lineTo(cw, splitY);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = '600 9.5px "JetBrains Mono", monospace';
    ctx.fillStyle = '#102A43';
    ctx.fillText('CH1 • PPG / ECG II (25mm/s)', 7, 12);
    ctx.fillStyle = '#00666F';
    ctx.fillText('CH2 • GSR / EDA MICRO-TREMOR (μS)', 7, splitY + 12);

    const isAlarm = this.completed || (this.pressing && this.pressElapsedMs >= 11500);

    const ecgBaselineY = splitY * 0.67;
    const ecgScaleY = splitY * 0.43;
    ctx.strokeStyle = isAlarm ? '#B91C1C' : '#00666F';
    ctx.lineWidth = 2.0;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    this.ecgSamples.forEach((val, i) => {
      const x = (i / (this.maxSamples - 1)) * cw;
      const y = ecgBaselineY - val * ecgScaleY;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    const lastEcg = this.ecgSamples[this.ecgSamples.length - 1] ?? 0;
    ctx.fillStyle = isAlarm ? '#B91C1C' : '#00666F';
    ctx.beginPath();
    ctx.arc(cw - 2, ecgBaselineY - lastEcg * ecgScaleY, 2.8, 0, Math.PI * 2);
    ctx.fill();

    const gsrTop = splitY + 16;
    const gsrHeight = ch - gsrTop - 8;
    ctx.strokeStyle = isAlarm ? '#B45309' : '#102A43';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    this.gsrSamples.forEach((norm, i) => {
      const x = (i / (this.maxSamples - 1)) * cw;
      const y = gsrTop + gsrHeight * (1 - norm);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    ctx.restore();
  }
}
