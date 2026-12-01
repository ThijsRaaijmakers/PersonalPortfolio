import { playEcgPulseBeep, playMedicalError, playStressAlarm, vibrateDevice } from './audioSynth';
import { formatDutchNumber, updateState } from './state';

export interface EcgTelemetryUpdate {
  bpmText: string;
  gsrText: string;
  statusText: string;
  statusTone: 'neutral' | 'teal' | 'warning' | 'alarm';
  progressPct: number;
  isPressing: boolean;
  completed: boolean;
  earlyReleaseWarning: boolean;
}

export interface EcgMonitorCallbacks {
  onUpdate: (data: EcgTelemetryUpdate) => void;
  onComplete: () => void;
}

const HOLD_DURATION_MS = 9500;

/**
 * Berekent een realistische P-QRS-T golfvorm op basis van de hartslagfase [0..1).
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

  private active = false;
  private pressing = false;
  private completed = false;

  private pressElapsedMs = 0;
  private lastFrameTime = 0;
  private rafId: number | null = null;

  private beatPhase = 0;
  private prevBeatPhase = 0;
  private currentBpm = 72;
  private currentGsr = 2.4;

  private ecgSamples: number[] = [];
  private gsrSamples: number[] = [];
  private maxSamples = 230;

  constructor(canvas: HTMLCanvasElement, callbacks: EcgMonitorCallbacks) {
    this.canvas = canvas;
    this.callbacks = callbacks;
  }

  public start(): void {
    this.stop();
    this.active = true;
    this.pressing = false;
    this.completed = false;
    this.pressElapsedMs = 0;
    this.currentBpm = 72;
    this.currentGsr = 2.4;
    this.beatPhase = 0;
    this.prevBeatPhase = 0;

    this.ecgSamples = new Array(this.maxSamples).fill(0);
    this.gsrSamples = new Array(this.maxSamples).fill(0.12);

    this.callbacks.onUpdate({
      bpmText: '--',
      gsrText: '--',
      statusText: 'Plaats uw duim op de ultrasone sensor en beantwoord de vraag hardop.',
      statusTone: 'neutral',
      progressPct: 0,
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
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public handlePressStart(): void {
    if (!this.active || this.completed) return;
    this.pressing = true;
    this.pressElapsedMs = 0;
    this.beatPhase = 0.23; // Eerste R-piek volgt natuurlijk kort na contact
    this.prevBeatPhase = 0.23;
    // Korte, scherpe Samsung One UI haptische bevestiging
    vibrateDevice(15);
  }

  public handlePressEnd(): void {
    if (!this.active || this.completed || !this.pressing) return;
    this.pressing = false;
    this.pressElapsedMs = 0;
    playMedicalError();

    this.callbacks.onUpdate({
      bpmText: '--',
      gsrText: '--',
      statusText:
        'Sensorcontact verbroken — houd uw duim 9,5 seconden op de ultrasone sensor.',
      statusTone: 'warning',
      progressPct: 0,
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

  private stepSimulation(dt: number, now: number): void {
    if (this.pressing && !this.completed) {
      this.pressElapsedMs = Math.min(HOLD_DURATION_MS, this.pressElapsedMs + dt);
      const sec = this.pressElapsedMs / 1000;
      const pct = (this.pressElapsedMs / HOLD_DURATION_MS) * 100;

      let statusText = 'Ultrasone PPG-sensor actief — lees de stelling rustig hardop voor...';
      let statusTone: EcgTelemetryUpdate['statusTone'] = 'teal';

      if (sec < 3.5) {
        // 0.0s – 3.5s: Rustige basislijn (72–76 BPM)
        this.currentBpm = 72 + (sec / 3.5) * 3.5 + Math.sin(sec * 2.1) * 0.6;
        this.currentGsr = 2.4 + (sec / 3.5) * 0.14 + Math.sin(now * 0.007) * 0.025;
        statusText = 'Ultrasone PPG-sensor actief — lees de stelling rustig hardop voor...';
        statusTone = 'teal';
      } else if (sec < 7.2) {
        // 3.5s – 7.2s: Geleidelijke stijging (78 -> 96 -> 118 -> 135 BPM)
        const t = (sec - 3.5) / 3.7;
        this.currentBpm = 78 + t * 57;
        this.currentGsr =
          2.55 +
          t * 0.96 +
          Math.sin(now * 0.022) * 0.08 +
          Math.cos(now * 0.039) * 0.05;
        statusText = 'Verhoogde sympathische activiteit gedetecteerd...';
        statusTone = 'warning';
      } else {
        // 7.2s – 9.5s: Duidelijke stresspiek (138 -> 148 BPM)
        const t = Math.min(1, (sec - 7.2) / 2.1);
        this.currentBpm = Math.min(148, 138 + t * 10);
        this.currentGsr =
          3.54 +
          t * 0.40 +
          Math.sin(now * 0.044) * 0.10 +
          Math.cos(now * 0.068) * 0.06;
        statusText = 'Afwijkende stressrespons — meting afronden...';
        statusTone = 'alarm';
      }

      // Advance hartslagfase
      const beatsPerMs = this.currentBpm / 60000;
      this.prevBeatPhase = this.beatPhase;
      this.beatPhase = (this.beatPhase + dt * beatsPerMs) % 1;

      // Trigger R-piek biep + subtiele micro-trilling per hartslag
      const crossedRPeak =
        (this.prevBeatPhase < 0.305 && this.beatPhase >= 0.305) ||
        (this.prevBeatPhase > this.beatPhase && this.beatPhase >= 0.305);

      if (crossedRPeak) {
        playEcgPulseBeep(this.currentBpm);
        vibrateDevice(sec >= 3.5 ? 26 : 18);
      }

      const tremor =
        sec >= 3.5
          ? (Math.random() - 0.5) * 0.08 * Math.min(1.2, (sec - 3.2) / 4.5)
          : (Math.random() - 0.5) * 0.014;
      const ecgVal = computePqrstAmplitude(this.beatPhase) + tremor;
      const gsrNormalized = Math.max(0.08, Math.min(0.95, (this.currentGsr - 2.2) / 2.0));

      this.pushSamples(ecgVal, gsrNormalized);

      if (this.pressElapsedMs >= HOLD_DURATION_MS) {
        this.completed = true;
        this.pressing = false;
        this.currentBpm = 148;
        this.currentGsr = 3.94;
        updateState({ peakBpm: 148 });

        vibrateDevice([120, 60, 120, 60, 350]);
        playStressAlarm();

        this.callbacks.onUpdate({
          bpmText: '148',
          gsrText: `${formatDutchNumber(3.94, 2)} (+64%)`,
          statusText: 'Meting afgerond — afwijkende stressrespons vastgelegd.',
          statusTone: 'alarm',
          progressPct: 100,
          isPressing: false,
          completed: true,
          earlyReleaseWarning: false,
        });
        this.callbacks.onComplete();
        return;
      }

      this.callbacks.onUpdate({
        bpmText: `${Math.round(this.currentBpm)}`,
        gsrText: `${formatDutchNumber(this.currentGsr, 2)} μS`,
        statusText,
        statusTone,
        progressPct: pct,
        isPressing: true,
        completed: false,
        earlyReleaseWarning: false,
      });
    } else if (this.completed) {
      // Blijf op 148 BPM doorlopen na afronding
      const beatsPerMs = 148 / 60000;
      this.beatPhase = (this.beatPhase + dt * beatsPerMs) % 1;
      const tremor = (Math.random() - 0.5) * 0.055;
      const ecgVal = computePqrstAmplitude(this.beatPhase) + tremor;
      const gsrNorm = Math.max(0.76, Math.min(0.95, 0.86 + Math.sin(now * 0.03) * 0.05));
      this.pushSamples(ecgVal, gsrNorm);
    } else {
      // Rustige standby-lijn zonder vingercontact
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

    // Klinisch medisch millimeterpapier (#FAFCFD + zachte petrol-grijze lijnen)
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
    ctx.fillText('ECG II (25mm/s)', 7, 12);
    ctx.fillStyle = '#00666F';
    ctx.fillText('GSR / EDA (μS)', 7, splitY + 12);

    const isAlarm = this.completed || (this.pressing && this.pressElapsedMs >= 7200);

    // ECG Golfvorm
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

    // GSR Lijn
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
