import type { MdoMemberProfile, MdoPhase, VoteOptionId } from './mdoConfig';

export type IntakeStep = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type MatchedIdentity = 'thomas' | 'thijs' | 'unknown' | 'dev_bypass' | null;

export type AnoukUrgency = 'standard' | 'code_red' | null;

export interface ThomasIntakeState {
  currentStep: IntakeStep;
  matchedIdentity: MatchedIdentity;
  matchConfidence: number;
  mugshotDataUrl: string | null;
  inLawsScore: number;
  inLawsCorrected: boolean;
  therapyHours: number;
  peakBpm: number;
  speechTranscript: string;
  mdoPhase: MdoPhase;
  mdoParticipants: Record<string, MdoMemberProfile>;
  mdoRound1Votes: Record<string, VoteOptionId>;
  mdoRound2Votes: Record<string, VoteOptionId>;
  mdoSignatures: Record<string, string>;
  anoukUrgency: AnoukUrgency;
  devMode: boolean;
  therapistTestMode: boolean;
}

type StateListener = (state: Readonly<ThomasIntakeState>, prevStep: IntakeStep) => void;

const INITIAL_STATE: ThomasIntakeState = {
  currentStep: 0,
  matchedIdentity: null,
  matchConfidence: 94.6,
  mugshotDataUrl: null,
  inLawsScore: 3.5,
  inLawsCorrected: true,
  therapyHours: 8.5,
  peakBpm: 148,
  speechTranscript: '',
  mdoPhase: 'idle',
  mdoParticipants: {},
  mdoRound1Votes: {},
  mdoRound2Votes: {},
  mdoSignatures: {},
  anoukUrgency: null,
  devMode: false,
  therapistTestMode: false,
};

let state: ThomasIntakeState = {
  ...INITIAL_STATE,
  mdoParticipants: {},
  mdoRound1Votes: {},
  mdoRound2Votes: {},
  mdoSignatures: {},
};
const listeners = new Set<StateListener>();

export function getState(): Readonly<ThomasIntakeState> {
  return state;
}

export function updateState(patch: Partial<ThomasIntakeState>): void {
  const prevStep = state.currentStep;
  state = { ...state, ...patch };
  for (const listener of listeners) {
    try {
      listener(state, prevStep);
    } catch (err) {
      console.error('[MijnGGZ State] Listener error:', err);
    }
  }
}

export function goToStep(step: IntakeStep): void {
  const clamped = Math.max(0, Math.min(7, step)) as IntakeStep;
  updateState({ currentStep: clamped });
}

export function nextStep(): void {
  if (state.currentStep < 7) {
    goToStep((state.currentStep + 1) as IntakeStep);
  }
}

export function prevStep(): void {
  if (state.currentStep > 0) {
    goToStep((state.currentStep - 1) as IntakeStep);
  }
}

export function resetMdoDataOnly(nextPhase: MdoPhase = 'lobby'): void {
  updateState({
    mdoPhase: nextPhase,
    mdoParticipants: {},
    mdoRound1Votes: {},
    mdoRound2Votes: {},
    mdoSignatures: {},
  });
}

export function resetState(): void {
  const keepDevMode = state.devMode;
  const prevStep = state.currentStep;
  state = {
    ...INITIAL_STATE,
    mdoParticipants: {},
    mdoRound1Votes: {},
    mdoRound2Votes: {},
    mdoSignatures: {},
    devMode: keepDevMode,
  };
  for (const listener of listeners) {
    try {
      listener(state, prevStep);
    } catch (err) {
      console.error('[MijnGGZ State] Reset listener error:', err);
    }
  }
}

export function subscribe(listener: StateListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function formatDutchNumber(value: number, decimals = 1): string {
  return value.toFixed(decimals).replace('.', ',');
}

export function getAnoukSummaryLabel(urgency: AnoukUrgency): string {
  if (urgency === 'code_red') {
    return 'URGENTIECODE ROOD — Escalatie door Mevr. A. (Anouk) Raaijmakers';
  }
  return 'Bevestigd door referent Mevr. A. (Anouk) Raaijmakers';
}
