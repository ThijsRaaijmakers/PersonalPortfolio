import { playEcgPulseBeep, playMedicalError, playStressAlarm, vibrateDevice } from './audioSynth';
import { formatDutchNumber, updateState } from './state';

export interface EcgTelemetryUpdate {
  bpmText: string;
  gsrText: string;
  statusText: string;
  statusTone: 'neutral' | 'blue' | 'warning' | 'alarm';
  progressPct: number;
  completed: boolean;
  earlyReleaseWarning: boolean;
}

export interface EcgMonitorCallbacks {
  onUpdate: (data: EcgTelemetryUpdate) => void;
  onComplete: () => void;
}

const HOLD_DURATION_MS = 4500;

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
  private maxSamples = 240;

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
      statusText: 'Wachtend op vingercontact op het optische scanveld...',
      statusTone: 'neutral',
      progressPct: 0,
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
    this.beatPhase = 0.22; // Zorg dat eerste R-piek snel en natuurlijk volgt
    this.prevBeatPhase = 0.22;
    vibrateDevice(20);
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
        'Contact verbroken — houd uw duim 4,5 seconden stil op de sensor tijdens uw antwoord.',
      statusTone: 'warning',
      progressPct: 0,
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

      let statusText = 'Basislijn kalibreren...';
      let statusTone: EcgTelemetryUpdate['statusTone'] = 'blue';

      if (sec < 1.6) {
        // 0.0s – 1.6s: Rustige hartslag (72–76 BPM)
        this.currentBpm = 72 + (sec / 1.6) * 4;
        this.currentGsr = 2.4 + (sec / 1.6) * 0.14 + Math.sin(now * 0.008) * 0.03;
        statusText = 'Basislijn kalibreren...';
        statusTone = 'blue';
      } else if (sec < 3.4) {
        // 1.6s – 3.4s: Versnelling 86 -> 112 -> 136 BPM + oplopende GSR
        const t = (sec - 1.6) / 1.8;
        this.currentBpm = 86 + t * 52;
        this.currentGsr =
          2.55 +
          t * 0.95 +
          Math.sin(now * 0.024) * 0.09 +
          Math.cos(now * 0.041) * 0.06;
        statusText = 'Verhoogde sympathische activiteit / micro-tremor...';
        statusTone = 'warning';
      } else {
        // 3.4s – 4.5s: Piek op 148 BPM (+64% GSR: 2.4 -> 3.94 μS)
        const t = Math.min(1, (sec - 3.4) / 0.7);
        this.currentBpm = Math.min(148, 138 + t * 10);
        this.currentGsr =
          3.55 +
          t * 0.39 +
          Math.sin(now * 0.045) * 0.11 +
          Math.cos(now * 0.07) * 0.07;
        statusText = 'ALARM: Acute autonome stresspiek gedetecteerd (148 BPM)!';
        statusTone = 'alarm';
      }

      // Advance hartslagfase
      const beatsPerMs = this.currentBpm / 60000;
      this.prevBeatPhase = this.beatPhase;
      this.beatPhase = (this.beatPhase + dt * beatsPerMs) % 1;

      // Trigger R-piek biep + haptische tik zodra fase langs 0.305 kruist
      const crossedRPeak =
        (this.prevBeatPhase < 0.305 && this.beatPhase >= 0.305) ||
        (this.prevBeatPhase > this.beatPhase && this.beatPhase >= 0.305);

      if (crossedRPeak) {
        playEcgPulseBeep(this.currentBpm);
        vibrateDevice(sec >= 1.6 ? 30 : 20);
      }

      const tremor =
        sec >= 1.6 ? (Math.random() - 0.5) * 0.09 * ((sec - 1.4) / 2.5) : (Math.random() - 0.5) * 0.015;
      const ecgVal = computePqrstAmplitude(this.beatPhase) + tremor;
      const gsrNormalized = Math.max(0.06, Math.min(0.95, (this.currentGsr - 2.2) / 2.0));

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
          statusText: 'METING VOLTOOID: Afwijkende stressrespons geregistreerd.',
          statusTone: 'alarm',
          progressPct: 100,
          completed: true,
          earlyReleaseWarning: false,
        });
        this.callbacks.onComplete();
        return;
      }

      this.callbacks.onUpdate({
        bpmText: `${Math.round(this.currentBpm)}`,
        gsrText: formatDutchNumber(this.currentGsr, 2),
        statusText,
        statusTone,
        progressPct: pct,
        completed: false,
        earlyReleaseWarning: false,
      });
    } else if (this.completed) {
      // Blijf op verhoogde 148 BPM trace doorlopen voor dramatisch medisch scherm-effect
      const beatsPerMs = 148 / 60000;
      this.beatPhase = (this.beatPhase + dt * beatsPerMs) % 1;
      const tremor = (Math.random() - 0.5) * 0.06;
      const ecgVal = computePqrstAmplitude(this.beatPhase) + tremor;
      const gsrNorm = Math.max(0.75, Math.min(0.95, 0.86 + Math.sin(now * 0.03) * 0.05));
      this.pushSamples(ecgVal, gsrNorm);
    } else {
      // Standby-lijn zonder duimcontact
      const idleNoise = (Math.random() - 0.5) * 0.02;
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

    // Achtergrond: klinisch wit-blauw millimeterpapier
    ctx.fillStyle = '#F8FBFF';
    ctx.fillRect(0, 0, cw, ch);

    // 1mm fijn raster
    const minorStep = 6;
    ctx.strokeStyle = '#E0F2FE';
    ctx.lineWidth = 0.75;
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

    // 5mm hoofdraster
    const majorStep = minorStep * 5;
    ctx.strokeStyle = '#BAE6FD';
    ctx.lineWidth = 1.1;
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

    // Scheidingslijn tussen Kanaal 1 (ECG) en Kanaal 2 (GSR)
    const splitY = ch * 0.58;
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, splitY);
    ctx.lineTo(cw, splitY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Kanaallabels
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.fillStyle = '#154273';
    ctx.fillText('CH1: ECG II (25mm/s • 10mm/mV)', 8, 14);
    ctx.fillStyle = '#01689B';
    ctx.fillText('CH2: HUIDGELEIDING / GSR (μS)', 8, splitY + 14);

    const isAlarm = this.completed || (this.pressing && this.pressElapsedMs >= 3400);

    // Teken ECG Golfvorm (bovenste kanaal)
    const ecgBaselineY = splitY * 0.66;
    const ecgScaleY = splitY * 0.42;
    ctx.strokeStyle = isAlarm ? '#B91C1C' : '#154273';
    ctx.lineWidth = 2.1;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    this.ecgSamples.forEach((val, i) => {
      const x = (i / (this.maxSamples - 1)) * cw;
      const y = ecgBaselineY - val * ecgScaleY;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Kop-dot op ECG
    const lastEcg = this.ecgSamples[this.ecgSamples.length - 1] ?? 0;
    ctx.fillStyle = isAlarm ? '#B91C1C' : '#154273';
    ctx.beginPath();
    ctx.arc(cw - 2, ecgBaselineY - lastEcg * ecgScaleY, 3.2, 0, Math.PI * 2);
    ctx.fill();

    // Teken GSR Lijn (onderste kanaal)
    const gsrTop = splitY + 20;
    const gsrHeight = ch - gsrTop - 10;
    ctx.strokeStyle = isAlarm ? '#D97706' : '#01689B';
    ctx.lineWidth = 2.0;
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
