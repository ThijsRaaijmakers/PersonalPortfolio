import type { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '../supabase';
import type { MdoMemberProfile, MdoPhase, VoteOptionId } from './mdoConfig';

export const MDO_CHANNEL_NAME = 'ggz-mdo-2026';

export interface MdoSharedSessionState {
  currentStep: number;
  mdoPhase: MdoPhase;
  participants: Record<string, MdoMemberProfile>;
  round1Votes: Record<string, VoteOptionId>;
  round2Votes: Record<string, VoteOptionId>;
  signatures: Record<string, string>; // memberId -> ISO timestamp
}

export interface RegieAlertPayload {
  message: string;
  severity: 'info' | 'warning' | 'urgent';
  sentAt?: number;
}

export interface RegieForceStepPayload {
  action: 'next' | 'prev' | 'reset_mdo';
}

export type MdoConnectionStatus = 'connecting' | 'connected' | 'reconnecting';

export interface MdoRealtimeHandlers {
  onConnectionChange?: (status: MdoConnectionStatus) => void;
  onParticipantJoin?: (profile: MdoMemberProfile) => void;
  onParticipantLeave?: (payload: { memberId: string }) => void;
  onVoteSubmit?: (payload: { round: 1 | 2; memberId: string; optionId: VoteOptionId }) => void;
  onSignRelease?: (payload: { memberId: string; signedAt: string }) => void;
  onRegiePhase?: (payload: { phase: MdoPhase }) => void;
  onRegieAlert?: (payload: RegieAlertPayload) => void;
  onRegieForceStep?: (payload: RegieForceStepPayload) => void;
  onThomasStatus?: (payload: { currentStep: number; mdoPhase: MdoPhase }) => void;
  onRequestSync?: () => void;
  onStateSync?: (snapshot: MdoSharedSessionState) => void;
}

export function createEmptyMdoSession(currentStep = 0): MdoSharedSessionState {
  return {
    currentStep,
    mdoPhase: 'idle',
    participants: {},
    round1Votes: {},
    round2Votes: {},
    signatures: {},
  };
}

/**
 * Robuuste wrapper rond het Supabase Realtime Broadcast-kanaal `ggz-mdo-2026`.
 * Gebruikt ack: true en herstelt automatisch bij terugkeer uit telefoon-slaapstand.
 */
export class MdoRealtimeClient {
  private channel: RealtimeChannel | null = null;
  private handlers: MdoRealtimeHandlers;
  private connected = false;
  private visibilityListenerBound: (() => void) | null = null;
  private onlineListenerBound: (() => void) | null = null;
  private onReconnectAction: (() => void) | null = null;

  constructor(handlers: MdoRealtimeHandlers, onReconnectAction?: () => void) {
    this.handlers = handlers;
    this.onReconnectAction = onReconnectAction ?? null;
  }

  public connect(): void {
    this.disconnect();
    this.handlers.onConnectionChange?.('connecting');

    try {
      const ch = supabase.channel(MDO_CHANNEL_NAME, {
        config: {
          broadcast: {
            self: false,
            ack: true,
          },
        },
      });

      ch.on('broadcast', { event: 'PARTICIPANT_JOIN' }, ({ payload }) => {
        if (payload?.memberId) {
          this.handlers.onParticipantJoin?.(payload as MdoMemberProfile);
        }
      });

      ch.on('broadcast', { event: 'PARTICIPANT_LEAVE' }, ({ payload }) => {
        if (payload?.memberId) {
          this.handlers.onParticipantLeave?.({ memberId: String(payload.memberId) });
        }
      });

      ch.on('broadcast', { event: 'VOTE_SUBMIT' }, ({ payload }) => {
        if (payload?.memberId && (payload?.round === 1 || payload?.round === 2)) {
          this.handlers.onVoteSubmit?.(payload);
        }
      });

      ch.on('broadcast', { event: 'SIGN_RELEASE' }, ({ payload }) => {
        if (payload?.memberId) {
          this.handlers.onSignRelease?.(payload);
        }
      });

      ch.on('broadcast', { event: 'REGIE_PHASE' }, ({ payload }) => {
        if (payload?.phase) {
          this.handlers.onRegiePhase?.(payload);
        }
      });

      ch.on('broadcast', { event: 'REGIE_ALERT' }, ({ payload }) => {
        if (payload?.message) {
          this.handlers.onRegieAlert?.(payload);
        }
      });

      ch.on('broadcast', { event: 'REGIE_FORCE_STEP' }, ({ payload }) => {
        if (payload?.action) {
          this.handlers.onRegieForceStep?.(payload);
        }
      });

      ch.on('broadcast', { event: 'THOMAS_STATUS' }, ({ payload }) => {
        if (typeof payload?.currentStep === 'number') {
          this.handlers.onThomasStatus?.(payload);
        }
      });

      ch.on('broadcast', { event: 'REQUEST_SYNC' }, () => {
        this.handlers.onRequestSync?.();
      });

      ch.on('broadcast', { event: 'STATE_SYNC' }, ({ payload }) => {
        if (payload && typeof payload.currentStep === 'number') {
          this.handlers.onStateSync?.(payload as MdoSharedSessionState);
        }
      });

      ch.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          this.connected = true;
          this.handlers.onConnectionChange?.('connected');
          this.onReconnectAction?.();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          this.connected = false;
          this.handlers.onConnectionChange?.('reconnecting');
        }
      });

      this.channel = ch;
    } catch (err) {
      console.warn('[MijnGGZ MDO Realtime] Kanaalfout:', err);
      this.handlers.onConnectionChange?.('reconnecting');
    }

    if (typeof document !== 'undefined') {
      this.visibilityListenerBound = () => {
        if (document.visibilityState === 'visible') {
          if (!this.connected) {
            this.connect();
          } else {
            this.onReconnectAction?.();
          }
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListenerBound);
    }

    if (typeof window !== 'undefined') {
      this.onlineListenerBound = () => {
        if (!this.connected) {
          this.connect();
        } else {
          this.onReconnectAction?.();
        }
      };
      window.addEventListener('online', this.onlineListenerBound);
    }
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public async sendEvent(event: string, payload: Record<string, any> = {}): Promise<boolean> {
    try {
      if (!this.channel) return false;
      const resp = await this.channel.send({
        type: 'broadcast',
        event,
        payload,
      });
      return resp === 'ok';
    } catch {
      return false;
    }
  }

  public sendParticipantJoin(profile: MdoMemberProfile): Promise<boolean> {
    return this.sendEvent('PARTICIPANT_JOIN', profile);
  }

  public sendParticipantLeave(memberId: string): Promise<boolean> {
    return this.sendEvent('PARTICIPANT_LEAVE', { memberId });
  }

  public sendVote(round: 1 | 2, memberId: string, optionId: VoteOptionId): Promise<boolean> {
    return this.sendEvent('VOTE_SUBMIT', { round, memberId, optionId });
  }

  public sendSignature(memberId: string, signedAt: string): Promise<boolean> {
    return this.sendEvent('SIGN_RELEASE', { memberId, signedAt });
  }

  public sendRegiePhase(phase: MdoPhase): Promise<boolean> {
    return this.sendEvent('REGIE_PHASE', { phase });
  }

  public sendRegieAlert(payload: RegieAlertPayload): Promise<boolean> {
    return this.sendEvent('REGIE_ALERT', { ...payload, sentAt: Date.now() });
  }

  public sendRegieForceStep(action: 'next' | 'prev' | 'reset_mdo'): Promise<boolean> {
    return this.sendEvent('REGIE_FORCE_STEP', { action });
  }

  public sendThomasStatus(currentStep: number, mdoPhase: MdoPhase): Promise<boolean> {
    return this.sendEvent('THOMAS_STATUS', { currentStep, mdoPhase });
  }

  public requestSync(): Promise<boolean> {
    return this.sendEvent('REQUEST_SYNC', { requestedAt: Date.now() });
  }

  public sendStateSync(snapshot: MdoSharedSessionState): Promise<boolean> {
    return this.sendEvent('STATE_SYNC', snapshot);
  }

  public disconnect(): void {
    this.connected = false;
    if (this.visibilityListenerBound && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListenerBound);
      this.visibilityListenerBound = null;
    }
    if (this.onlineListenerBound && typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineListenerBound);
      this.onlineListenerBound = null;
    }
    if (this.channel) {
      try {
        supabase.removeChannel(this.channel);
      } catch {
        // Ignore cleanup errors
      }
      this.channel = null;
    }
  }
}
