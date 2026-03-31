import {
  ConferenceOptions,
  MediaEngine,
  MediaEngineEvents,
  RemoteStream,
  VideoCodecPolicy,
} from './MediaEngine';
import { Result, err, ok } from './result';
import { WebRTCError, createWebRTCError } from './WebRTCError';
import { QualityMetrics } from './BitrateController';

export interface WebRTCManagerEvents {
  onRemoteStream?: (stream: RemoteStream) => void;
  onRemoteStreamRemoved?: (consumerId: string) => void;
  onActiveSpeakers?: (speakers: Array<{ peerId: string; isPrimary: boolean }>) => void;
  onParticipantJoined?: (peerId: string, displayName: string) => void;
  onParticipantLeft?: (peerId: string) => void;
  onQualityMetrics?: (metrics: QualityMetrics) => void;
  onConnectionStateChange?: (state: string) => void;
  onError?: (error: WebRTCError) => void;
  onInfo?: (message: string) => void;
  onCodecPolicyChanged?: (policy: VideoCodecPolicy) => void;
}

export interface WebRTCManagerOptions
  extends Omit<ConferenceOptions, 'videoCodecPolicy'> {
  initialVideoCodecPolicy?: VideoCodecPolicy;
  autoVp8Fallback?: boolean;
}

/**
 * Orchestrates MediaEngine lifecycle and automatic codec fallback.
 *
 * Behavior:
 * 1) Try balanced profile (VP8 + H264 baseline)
 * 2) If signaling rejects codec, retry with VP8-only policy
 */
export class WebRTCManager {
  private readonly baseOptions: Omit<ConferenceOptions, 'videoCodecPolicy'>;
  private readonly events: WebRTCManagerEvents;
  private readonly initialVideoCodecPolicy: VideoCodecPolicy;
  private readonly autoVp8Fallback: boolean;
  private engine: MediaEngine | null = null;
  private codecPolicy: VideoCodecPolicy = 'balanced';

  constructor(options: WebRTCManagerOptions, events: WebRTCManagerEvents = {}) {
    const {
      initialVideoCodecPolicy = 'balanced',
      autoVp8Fallback = true,
      ...conferenceOptions
    } = options;

    this.initialVideoCodecPolicy = initialVideoCodecPolicy;
    this.autoVp8Fallback = autoVp8Fallback;
    this.baseOptions = {
      ...conferenceOptions,
      iceServers:
        conferenceOptions.iceServers && conferenceOptions.iceServers.length > 0
          ? conferenceOptions.iceServers
          : WebRTCManager.buildDefaultIceServers(),
    };
    this.events = events;
  }

  async join(): Promise<Result<MediaStream, WebRTCError>> {
    this.codecPolicy = this.initialVideoCodecPolicy;
    this.events.onCodecPolicyChanged?.(this.codecPolicy);
    const primaryResult = await this.joinWithPolicy(this.codecPolicy);
    if (primaryResult.ok) {
      return primaryResult;
    }

    const shouldRetryWithVp8 =
      this.autoVp8Fallback &&
      this.codecPolicy !== 'vp8-only' &&
      (
        primaryResult.error.code === 'SIGNALING_UNSUPPORTED_CODEC' ||
        primaryResult.error.code === 'NATIVE_SDP_REJECTION'
      );

    if (!shouldRetryWithVp8) {
      this.events.onError?.(primaryResult.error);
      return primaryResult;
    }

    this.events.onInfo?.('Оптимизация видеопотока (fallback на VP8)...');
    this.codecPolicy = 'vp8-only';
    this.events.onCodecPolicyChanged?.(this.codecPolicy);

    const leaveBeforeFallbackResult = await this.leave();
    if (!leaveBeforeFallbackResult.ok) {
      this.events.onError?.(leaveBeforeFallbackResult.error);
    }

    const fallbackResult = await this.joinWithPolicy(this.codecPolicy);
    if (!fallbackResult.ok) {
      this.events.onError?.(fallbackResult.error);
    }

    return fallbackResult;
  }

  async leave(): Promise<Result<void, WebRTCError>> {
    if (!this.engine) return ok(undefined);
    const leaveResult = await this.engine.leave();
    this.engine = null;
    return leaveResult;
  }

  setAudioEnabled(enabled: boolean): Result<void, WebRTCError> {
    if (!this.engine) {
      return err(
        createWebRTCError('TRANSPORT_SETUP_FAILURE', 'Media engine is not initialized', {
          retriable: true,
        })
      );
    }

    return this.engine.setAudioEnabled(enabled);
  }

  setVideoEnabled(enabled: boolean): Result<void, WebRTCError> {
    if (!this.engine) {
      return err(
        createWebRTCError('TRANSPORT_SETUP_FAILURE', 'Media engine is not initialized', {
          retriable: true,
        })
      );
    }

    return this.engine.setVideoEnabled(enabled);
  }

  getLocalStream(): MediaStream | null {
    return this.engine?.getLocalStream() || null;
  }

  getRemoteStreams(): RemoteStream[] {
    return this.engine?.getRemoteStreams() || [];
  }

  getCodecPolicy(): VideoCodecPolicy {
    return this.codecPolicy;
  }

  private async joinWithPolicy(
    policy: VideoCodecPolicy
  ): Promise<Result<MediaStream, WebRTCError>> {
    const leaveResult = await this.leave();
    if (!leaveResult.ok) {
      this.events.onError?.(leaveResult.error);
    }

    const engine = new MediaEngine(
      {
        ...this.baseOptions,
        videoCodecPolicy: policy,
      },
      this.buildEngineEvents()
    );

    this.engine = engine;
    const joinResult = await engine.join();

    if (!joinResult.ok) {
      this.engine = null;
    }

    return joinResult;
  }

  private buildEngineEvents(): Partial<MediaEngineEvents> {
    return {
      onRemoteStream: (stream) => this.events.onRemoteStream?.(stream),
      onRemoteStreamRemoved: (consumerId) =>
        this.events.onRemoteStreamRemoved?.(consumerId),
      onActiveSpeakers: (speakers) => this.events.onActiveSpeakers?.(speakers),
      onParticipantJoined: (peerId, displayName) =>
        this.events.onParticipantJoined?.(peerId, displayName),
      onParticipantLeft: (peerId) => this.events.onParticipantLeft?.(peerId),
      onQualityMetrics: (metrics) => this.events.onQualityMetrics?.(metrics),
      onConnectionStateChange: (state) =>
        this.events.onConnectionStateChange?.(state),
      onError: (error) => this.events.onError?.(error),
    };
  }

  private static buildDefaultIceServers(): RTCIceServer[] {
    // Multiple STUN providers reduce ICE 701 lookup failures on broken IPv6 / virtual NIC setups.
    return [
      {
        urls: [
          'stun:stun.l.google.com:19302',
          'stun:stun1.l.google.com:19302',
          'stun:stun2.l.google.com:19302',
          'stun:stun3.l.google.com:19302',
          'stun:stun4.l.google.com:19302',
        ],
      },
      {
        urls: ['stun:stun.cloudflare.com:3478'],
      },
      {
        urls: ['stun:global.stun.twilio.com:3478'],
      },
    ];
  }
}
