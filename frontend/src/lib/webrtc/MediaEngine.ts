/**
 * Media Engine — Result-based WebRTC pipeline with codec hardening.
 *
 * Key safety features:
 * - No throw-based API on join path (Result<T, WebRTCError> only).
 * - Proactive codec filtering with RTCRtpSender.getCapabilities + setCodecPreferences.
 * - Stable video codec policy: VP8 + H264 Baseline only.
 */

import { SignalingClient } from './SignalingClient';
import { BitrateController, QualityMetrics } from './BitrateController';
import { forceEncoderBitrate, mungeSdp } from './SdpMunger';
import {
  AUDIO_TARGET_BITRATE_BPS,
  TARGET_FPS,
  VIDEO_MIN_FPS,
  VIDEO_MIN_HEIGHT,
  VIDEO_MIN_WIDTH,
  VIDEO_TARGET_BITRATE_BPS,
  VIDEO_TARGET_HEIGHT,
  VIDEO_TARGET_WIDTH,
} from './qualityProfile';
import { Result, err, ok } from './result';
import {
  WebRTCError,
  createWebRTCError,
  webRTCErrorFromUnknown,
} from './WebRTCError';

// ═══════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════

export type VideoCodecPolicy = 'balanced' | 'vp8-only';

export interface ConferenceOptions {
  signalingUrl: string;
  roomId: string;
  displayName: string;
  videoCodecPolicy?: VideoCodecPolicy;
  iceServers?: RTCIceServer[];
}

export interface RemoteStream {
  peerId: string;
  displayName: string;
  consumerId: string;
  kind: 'audio' | 'video';
  track: MediaStreamTrack;
  stream: MediaStream;
}

export interface MediaEngineEvents {
  onRemoteStream: (stream: RemoteStream) => void;
  onRemoteStreamRemoved: (consumerId: string) => void;
  onActiveSpeakers: (speakers: Array<{ peerId: string; isPrimary: boolean }>) => void;
  onParticipantJoined: (peerId: string, displayName: string) => void;
  onParticipantLeft: (peerId: string) => void;
  onQualityMetrics: (metrics: QualityMetrics) => void;
  onConnectionStateChange: (state: string) => void;
  onError: (error: WebRTCError) => void;
}

interface JoinRoomResult {
  routerRtpCapabilities: any;
  participants: Array<{ peerId: string; displayName: string }>;
  turnConfig?: TurnConfig;
}

interface MediasoupIceParameters {
  usernameFragment: string;
  password: string;
  iceLite?: boolean;
}

interface MediasoupDtlsFingerprint {
  algorithm: string;
  value: string;
}

interface MediasoupDtlsParameters {
  role?: 'auto' | 'client' | 'server';
  fingerprints: MediasoupDtlsFingerprint[];
}

interface CreateTransportResult {
  id: string;
  iceParameters: MediasoupIceParameters;
  iceCandidates: RTCIceCandidate[];
  dtlsParameters: MediasoupDtlsParameters;
}

interface TurnConfig {
  urls?: string[];
  url?: string;
  username?: string;
  credential?: string;
}

interface NewConsumerEvent {
  consumerId: string;
  producerId?: string;
  kind: 'audio' | 'video';
  rtpParameters: any;
  peerId: string;
  displayName: string;
}

interface ActiveConsumerEntry {
  consumerId: string;
  mid: string;
  kind: 'audio' | 'video';
  rtpParameters: any;
  peerId: string;
  displayName: string;
}

// ═══════════════════════════════════════════════════════════
// MediaEngine Class
// ═══════════════════════════════════════════════════════════

export class MediaEngine {
  private static readonly DEFAULT_ICE_SERVERS: RTCIceServer[] = [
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

  private signaling: SignalingClient;
  private events: Partial<MediaEngineEvents>;
  private options: ConferenceOptions;

  private sendPc: RTCPeerConnection | null = null;
  private recvPc: RTCPeerConnection | null = null;
  private sendTransportId: string | null = null;
  private sendTransportData: CreateTransportResult | null = null;

  private localStream: MediaStream | null = null;
  private remoteStreams: Map<string, RemoteStream> = new Map();
  private bitrateController: BitrateController | null = null;

  private joined = false;
  private videoCodecPolicy: VideoCodecPolicy;

  private routerAudioCodecs: Set<string> = new Set();
  private routerVideoCodecs: Set<string> = new Set();
  private routerH264Profiles: Set<string> = new Set();

  // ── Receive transport state ──
  private recvTransportConnected = false;
  private recvTransportData: CreateTransportResult | null = null;
  private nextRecvMid = 0;
  private canProcessConsumers = false;
  private consumerQueue: NewConsumerEvent[] = [];
  private queuedConsumerIds: Set<string> = new Set();
  private consumerQueueDrainPromise: Promise<void> | null = null;
  private recvPipelineWaiters: Set<() => void> = new Set();
  private activeConsumers: Map<string, ActiveConsumerEntry> = new Map();
  // Stable ordered history of all m-lines ever negotiated on recvPc.
  // Entries are never removed, only marked inactive. This guarantees
  // subsequent SDP re-offers keep m-lines in the original order
  // (Chrome rejects re-offers where m-line order changes).
  private recvMLineHistory: Array<{
    mid: string;
    kind: 'audio' | 'video';
    consumerId: string;
    rtpParameters: any;
    active: boolean;
  }> = [];
  private recvNegotiationLock: Promise<void> = Promise.resolve();

  constructor(options: ConferenceOptions, events: Partial<MediaEngineEvents> = {}) {
    this.options = options;
    this.events = events;
    this.signaling = new SignalingClient(options.signalingUrl);
    this.videoCodecPolicy = options.videoCodecPolicy || 'balanced';
  }

  setVideoCodecPolicy(policy: VideoCodecPolicy): void {
    this.videoCodecPolicy = policy;
  }

  getVideoCodecPolicy(): VideoCodecPolicy {
    return this.videoCodecPolicy;
  }

  // ─────────────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────────────

  async join(): Promise<Result<MediaStream, WebRTCError>> {
    this.events.onConnectionStateChange?.('connecting');
    try {
      const connectResult = await this.signaling.connect({ roomId: this.options.roomId });
      if (!connectResult.ok) {
        return this.failJoin(connectResult.error);
      }

      this.setupSignalingEvents();

      const joinResult = await this.signaling.request<JoinRoomResult>('joinRoom', {
        roomId: this.options.roomId,
        displayName: this.options.displayName,
      });
      if (!joinResult.ok) {
        return this.failJoin(joinResult.error);
      }

      const roomData = joinResult.value;
      this.updateRouterCodecWhitelist(roomData.routerRtpCapabilities);

      // Intersect router capabilities with real browser receiver capabilities.
      const clientCaps = this.buildClientRtpCapabilities(roomData.routerRtpCapabilities);

      const setCapsResult = await this.signaling.request('setRtpCapabilities', {
        rtpCapabilities: clientCaps,
      });
      if (!setCapsResult.ok) {
        return this.failJoin(setCapsResult.error);
      }

      const sendTransportResult = await this.signaling.request<CreateTransportResult>(
        'createTransport',
        { direction: 'send' }
      );
      if (!sendTransportResult.ok) {
        return this.failJoin(sendTransportResult.error);
      }
      this.sendTransportId = sendTransportResult.value.id;
      this.sendTransportData = sendTransportResult.value;

      const recvTransportResult = await this.signaling.request<CreateTransportResult>(
        'createTransport',
        { direction: 'recv' }
      );
      if (!recvTransportResult.ok) {
        return this.failJoin(recvTransportResult.error);
      }
      this.recvTransportData = recvTransportResult.value;

      this.sendPc = this.createPeerConnection(sendTransportResult.value, roomData.turnConfig);
      this.recvPc = this.createPeerConnection(recvTransportResult.value, roomData.turnConfig);
      this.attachRecvPipelineStateListeners();
      this.notifyRecvPipelineStateChanged();

      const localStreamResult = await this.captureMedia();
      if (!localStreamResult.ok) {
        return this.failJoin(localStreamResult.error);
      }
      this.localStream = localStreamResult.value;

      for (const track of this.localStream.getTracks()) {
        this.sendPc.addTrack(track, this.localStream);
      }

      // Proactively narrow browser codec set before createOffer().
      const codecPreferenceResult = this.setCodecPreferences();
      if (!codecPreferenceResult.ok) {
        // Not fatal: keep connection attempt running and let fallback policy recover.
        this.events.onError?.(codecPreferenceResult.error);
      }

      const offerResult = await this.createAndSetLocalOffer();
      if (!offerResult.ok) {
        return this.failJoin(offerResult.error);
      }

      // Tell the server our DTLS fingerprint so it can accept the handshake.
      // Force role to 'client' — browser is always DTLS-active.
      const clientDtls = this.extractDtlsFromSdp(offerResult.value.sdp || '');
      clientDtls.role = 'client';

      const connectTransportResult = await this.signaling.request('connectTransport', {
        transportId: this.sendTransportId,
        dtlsParameters: clientDtls,
      });
      if (!connectTransportResult.ok) {
        return this.failJoin(connectTransportResult.error);
      }

      // Build synthetic SDP answer from server transport params and set as
      // remote description. Without this the browser cannot perform ICE
      // connectivity checks or DTLS handshake, so no RTP would ever flow.
      const sendAnswerSdp = this.buildSendAnswerSdp(offerResult.value.sdp || '');
      console.log('[MediaEngine] Send answer SDP:\n', sendAnswerSdp);
      await this.sendPc.setRemoteDescription({ type: 'answer', sdp: sendAnswerSdp });
      console.log('[MediaEngine] Send transport: remote answer set, ICE/DTLS starting');

      for (const sender of this.sendPc.getSenders()) {
        if (!sender.track) continue;
        const kind = sender.track.kind as 'audio' | 'video';
        const rtpParameters = this.extractRtpParameters(sender);

        const produceResult = await this.signaling.request('produce', {
          transportId: this.sendTransportId,
          kind,
          rtpParameters,
        });

        if (!produceResult.ok) {
          return this.failJoin(produceResult.error);
        }
      }

      // Force catch-up for existing producers already in room.
      const syncConsumersResult = await this.signaling.request('syncConsumers', {});
      if (!syncConsumersResult.ok) {
        // Non-fatal: regular push notifications may still populate remote streams.
        this.events.onError?.(syncConsumersResult.error);
      }

      await forceEncoderBitrate(
        this.sendPc,
        VIDEO_TARGET_BITRATE_BPS,
        AUDIO_TARGET_BITRATE_BPS
      );

      this.bitrateController = new BitrateController(this.sendPc);
      this.bitrateController.start((metrics) => {
        this.events.onQualityMetrics?.(metrics);
        const qualityReportResult = this.signaling.notify('qualityReport', {
          packetLossRate: metrics.packetLossRate,
          rttMs: metrics.rttMs,
        });
        if (!qualityReportResult.ok) {
          this.events.onError?.(qualityReportResult.error);
        }
      });

      for (const participant of roomData.participants || []) {
        // Skip self — getParticipants() includes the joining peer,
        // but the UI already counts the local user separately (+1).
        if (participant.peerId === this.signaling.peerId) continue;
        this.events.onParticipantJoined?.(participant.peerId, participant.displayName);
      }

      this.joined = true;
      this.canProcessConsumers = true;
      this.notifyRecvPipelineStateChanged();
      void this.scheduleConsumerQueueDrain();

      this.events.onConnectionStateChange?.('connected');

      return ok(this.localStream);
    } catch (cause) {
      return this.failJoin(
        createWebRTCError('TRANSPORT_SETUP_FAILURE', 'Unexpected join pipeline failure', {
          retriable: true,
          cause,
        })
      );
    }
  }

  async leave(): Promise<Result<void, WebRTCError>> {
    this.joined = false;
    this.bitrateController?.stop();
    this.bitrateController = null;

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
      this.localStream = null;
    }

    this.sendPc?.close();
    this.recvPc?.close();
    this.sendPc = null;
    this.recvPc = null;

    const leaveResult = await this.signaling.request('leaveRoom', {});
    if (!leaveResult.ok) {
      // Non-fatal: connection may already be closed.
      console.warn('[MediaEngine] leaveRoom request failed:', leaveResult.error.message);
    }

    this.signaling.disconnect();

    this.remoteStreams.clear();
    this.activeConsumers.clear();
    this.recvMLineHistory = [];
    this.recvTransportConnected = false;
    this.recvTransportData = null;
    this.nextRecvMid = 0;
    this.recvNegotiationLock = Promise.resolve();
    this.canProcessConsumers = false;
    this.consumerQueue = [];
    this.queuedConsumerIds.clear();
    this.consumerQueueDrainPromise = null;
    this.notifyRecvPipelineStateChanged();
    this.sendTransportId = null;
    this.sendTransportData = null;
    this.events.onConnectionStateChange?.('disconnected');
    return ok(undefined);
  }

  setAudioEnabled(enabled: boolean): Result<void, WebRTCError> {
    const audioTrack = this.localStream?.getAudioTracks()[0];
    if (!audioTrack) {
      return err(
        createWebRTCError('MEDIA_CAPTURE_FAILURE', 'Local audio track is not available', {
          retriable: true,
        })
      );
    }

    audioTrack.enabled = enabled;
    return ok(undefined);
  }

  setVideoEnabled(enabled: boolean): Result<void, WebRTCError> {
    const videoTrack = this.localStream?.getVideoTracks()[0];
    if (!videoTrack) {
      return err(
        createWebRTCError('MEDIA_CAPTURE_FAILURE', 'Local video track is not available', {
          retriable: true,
        })
      );
    }

    videoTrack.enabled = enabled;
    return ok(undefined);
  }

  getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  getRemoteStreams(): RemoteStream[] {
    return Array.from(this.remoteStreams.values());
  }

  // ─────────────────────────────────────────────────────
  // Media Capture + Offer
  // ─────────────────────────────────────────────────────

  private async captureMedia(): Promise<Result<MediaStream, WebRTCError>> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: VIDEO_TARGET_WIDTH, min: VIDEO_MIN_WIDTH },
          height: { ideal: VIDEO_TARGET_HEIGHT, min: VIDEO_MIN_HEIGHT },
          frameRate: { ideal: TARGET_FPS, min: VIDEO_MIN_FPS },
        },
        audio: {
          channelCount: 2,
          sampleRate: 48000,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      return ok(stream);
    } catch (cause) {
      return err(
        createWebRTCError('MEDIA_CAPTURE_FAILURE', 'Failed to capture camera/microphone', {
          retriable: false,
          cause,
        })
      );
    }
  }

  private async createAndSetLocalOffer(): Promise<Result<RTCSessionDescriptionInit, WebRTCError>> {
    if (!this.sendPc) {
      return err(
        createWebRTCError('TRANSPORT_SETUP_FAILURE', 'Send PeerConnection is not initialized')
      );
    }

    try {
      const offer = await this.sendPc.createOffer();
      offer.sdp = mungeSdp(offer.sdp || '');
      await this.sendPc.setLocalDescription(offer);
      return ok(offer);
    } catch (cause) {
      return err(
        createWebRTCError(
          'NATIVE_SDP_REJECTION',
          'Browser rejected local SDP during offer creation',
          { retriable: true, cause }
        )
      );
    }
  }

  // ─────────────────────────────────────────────────────
  // PeerConnection setup
  // ─────────────────────────────────────────────────────

  private createPeerConnection(
    _transportData: CreateTransportResult,
    turnConfig?: TurnConfig
  ): RTCPeerConnection {
    let gatheredCandidates = 0;
    const iceServers = this.getIceServers(turnConfig);

    const pc = new RTCPeerConnection({
      iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    pc.oniceconnectionstatechange = () => {
      if (pc === this.recvPc) {
        this.notifyRecvPipelineStateChanged();
      }
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        this.events.onConnectionStateChange?.(pc.iceConnectionState);
      }
    };

    pc.onsignalingstatechange = () => {
      if (pc === this.recvPc) {
        this.notifyRecvPipelineStateChanged();
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        gatheredCandidates++;
      }
    };

    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete' && gatheredCandidates === 0) {
        this.events.onError?.(
          createWebRTCError(
            'ICE_GATHERING_FAILURE',
            'ICE gathering completed with zero candidates',
            {
              retriable: true,
              details: {
                iceServers: iceServers.map((server) => server.urls),
              },
            }
          )
        );
      }
    };

    pc.onicecandidateerror = (event) => {
      // Error 701: STUN binding request timed out.
      // This fires on every network interface that cannot reach a public STUN server
      // (WSL2 virtual NIC, VPN adapters, offline interfaces, etc.).
      // It is already non-fatal — ICE continues with other candidates and TURN.
      // No action needed; suppress all 701 noise.
      if (event.errorCode === 701) {
        return;
      }

      this.events.onError?.(
        createWebRTCError('ICE_GATHERING_FAILURE', 'ICE candidate gathering failed', {
          retriable: true,
          details: {
            address: event.address,
            errorCode: event.errorCode,
            errorText: event.errorText,
            url: event.url,
          },
        })
      );
    };

    pc.ontrack = (event: RTCTrackEvent) => {
      console.log(`[MediaEngine] Remote track: ${event.track.kind} mid=${event.transceiver?.mid}`);
      this.handleRecvTrack(event);
    };

    return pc;
  }

  private getIceServers(
    turnConfig?: TurnConfig
  ): RTCIceServer[] {
    const seenUrls = new Set<string>();
    const servers: RTCIceServer[] = [];

    const pushServer = (server: RTCIceServer, prioritizeUdp = false): void => {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      const normalizedUrls = this.normalizeIceUrls(urls, prioritizeUdp);

      if (normalizedUrls.length === 0) return;

      const uniqueUrls = normalizedUrls.filter((url) => {
        if (seenUrls.has(url)) return false;
        seenUrls.add(url);
        return true;
      });

      if (uniqueUrls.length === 0) return;

      servers.push({
        ...server,
        urls: uniqueUrls.length === 1 ? uniqueUrls[0] : uniqueUrls,
      });
    };

    const baseIceServers =
      this.options.iceServers && this.options.iceServers.length > 0
        ? this.options.iceServers
        : MediaEngine.DEFAULT_ICE_SERVERS;

    for (const server of baseIceServers) {
      pushServer(server);
    }

    const turnUrls = Array.from(
      new Set(
        [
          ...(turnConfig?.urls || []),
          turnConfig?.url || '',
        ]
          .map((url) => url.trim())
          .filter(Boolean)
      )
    );

    const expandedTurnUrls: string[] = [];
    for (const url of turnUrls) {
      expandedTurnUrls.push(url);
      const fallbackUrl = this.buildUdpFallbackTurnUrl(url);
      if (fallbackUrl) {
        expandedTurnUrls.push(fallbackUrl);
      }
    }

    if (expandedTurnUrls.length > 0) {
      pushServer({
        urls: expandedTurnUrls,
        username: turnConfig?.username,
        credential: turnConfig?.credential,
      }, true);
    }

    return servers;
  }

  private normalizeIceUrls(
    rawUrls: Array<string | null | undefined>,
    prioritizeUdp: boolean
  ): string[] {
    const dedupe = new Set<string>();
    const normalized: string[] = [];

    for (const rawUrl of rawUrls) {
      const trimmed = String(rawUrl || '').trim();
      if (!trimmed) continue;

      if (this.shouldFilterIpv6LiteralIceUrl(trimmed)) {
        console.info(`[MediaEngine] Skipping IPv6 ICE URL on IPv4-only route: ${trimmed}`);
        continue;
      }

      if (dedupe.has(trimmed)) continue;
      dedupe.add(trimmed);
      normalized.push(trimmed);
    }

    if (!prioritizeUdp) {
      return normalized;
    }

    return normalized.sort((left, right) => {
      return this.getIceUrlPriority(left) - this.getIceUrlPriority(right);
    });
  }

  private getIceUrlPriority(url: string): number {
    const normalized = url.toLowerCase();
    const hasTransportUdp = /(?:\?|&)transport=udp(?:&|$)/.test(normalized);
    const hasTransportTcp = /(?:\?|&)transport=tcp(?:&|$)/.test(normalized);

    if (hasTransportUdp) return 0;
    if (!hasTransportTcp) return 1;
    if (normalized.startsWith('turns:')) return 3;
    return 2;
  }

  private isIpv6LiteralIceUrl(url: string): boolean {
    const match = url.match(/^(?:stun|stuns|turn|turns):(\[[^\]]+\])/i);
    return Boolean(match);
  }

  private shouldFilterIpv6LiteralIceUrl(url: string): boolean {
    if (!this.isIpv6LiteralIceUrl(url)) {
      return false;
    }

    if (typeof window === 'undefined' || !window.location) {
      return false;
    }

    // If the app itself is reached over IPv6, keep literal IPv6 ICE URLs.
    const currentHost = String(window.location.hostname || '');
    return !currentHost.includes(':');
  }

  private buildUdpFallbackTurnUrl(url: string): string | null {
    const normalized = url.toLowerCase();
    if (!normalized.startsWith('turn:') && !normalized.startsWith('turns:')) {
      return null;
    }

    const hasTransportTcp = /(?:\?|&)transport=tcp(?:&|$)/.test(normalized);
    if (!hasTransportTcp) {
      // turns: without explicit transport has no UDP path by definition.
      if (normalized.startsWith('turns:') && !/(?:\?|&)transport=/.test(normalized)) {
        const base = `turn:${url.slice('turns:'.length)}`;
        const separator = base.includes('?') ? '&' : '?';
        return `${base}${separator}transport=udp`;
      }
      return null;
    }

    const withUdpTransport = url.replace(
      /([?&])transport=tcp(?=&|$)/i,
      '$1transport=udp'
    );

    // `turns` implies TLS-over-TCP. UDP fallback must use `turn`.
    if (withUdpTransport.toLowerCase().startsWith('turns:')) {
      return `turn:${withUdpTransport.slice('turns:'.length)}`;
    }

    return withUdpTransport;
  }

  // ─────────────────────────────────────────────────────
  // Codec hardening
  // ─────────────────────────────────────────────────────

  /**
   * Narrow browser advertised video codecs before createOffer() to avoid
   * unstable profile negotiation (especially H264 profile fragmentation).
   */
  private setCodecPreferences(): Result<void, WebRTCError> {
    if (!this.sendPc) {
      return ok(undefined);
    }

    const caps = RTCRtpSender.getCapabilities?.('video');
    const codecs = caps?.codecs || [];
    if (codecs.length === 0) {
      return ok(undefined);
    }

    const preferredPrimaryCodecs = codecs.filter((codec) =>
      this.isPreferredVideoCodec(codec)
    );
    const retransmissionCodecs = this.selectAssociatedRtxCodecs(
      preferredPrimaryCodecs,
      codecs
    );
    const preferredCodecs = [...preferredPrimaryCodecs, ...retransmissionCodecs];

    if (preferredCodecs.length === 0) {
      return err(
        createWebRTCError(
          'NATIVE_SDP_REJECTION',
          'No compatible video codecs left after preference filtering',
          { retriable: true }
        )
      );
    }

    try {
      for (const transceiver of this.sendPc.getTransceivers()) {
        if (transceiver.sender.track?.kind !== 'video') continue;
        if (typeof transceiver.setCodecPreferences !== 'function') continue;
        transceiver.setCodecPreferences(preferredCodecs);
      }
      return ok(undefined);
    } catch (cause) {
      return err(
        createWebRTCError(
          'NATIVE_SDP_REJECTION',
          'Failed to apply codec preferences on transceiver',
          { retriable: true, cause }
        )
      );
    }
  }

  private isPreferredVideoCodec(codec: RTCRtpCodec): boolean {
    const mimeType = String(codec.mimeType || '').toLowerCase();

    if (mimeType === 'video/vp8') {
      return true;
    }

    if (this.videoCodecPolicy === 'vp8-only') {
      return false;
    }

    // Explicitly reject HEVC/H265 and everything except H264 baseline family.
    if (mimeType === 'video/h265' || mimeType === 'video/hevc') {
      return false;
    }

    if (mimeType !== 'video/h264') {
      return false;
    }

    const fmtp = String(codec.sdpFmtpLine || '');
    const profileLevelId = this.extractFmtpParam(fmtp, 'profile-level-id').toLowerCase();
    if (!profileLevelId) return false;

    // Keep only the most stable H264 Baseline profiles:
    // - Constrained Baseline 42e01f
    // - Baseline 42001f
    return profileLevelId === '42e01f' || profileLevelId === '42001f';
  }

  private isRetransmissionVideoCodec(codec: RTCRtpCodec): boolean {
    const mimeType = String(codec.mimeType || '').toLowerCase();
    return mimeType === 'video/rtx';
  }

  private getCodecPayloadType(codec: RTCRtpCodec): number | null {
    // preferredPayloadType is returned by browsers but absent from TypeScript's RTCRtpCodec type.
    const pt = (codec as any).preferredPayloadType;
    return typeof pt === 'number' && Number.isFinite(pt) ? pt : null;
  }

  private selectAssociatedRtxCodecs(
    primaryCodecs: RTCRtpCodec[],
    allCodecs: RTCRtpCodec[]
  ): RTCRtpCodec[] {
    const selectedPrimaryPts = new Set<number>();
    for (const codec of primaryCodecs) {
      const pt = this.getCodecPayloadType(codec);
      if (pt !== null) {
        selectedPrimaryPts.add(pt);
      }
    }

    if (selectedPrimaryPts.size === 0) {
      return [];
    }

    return allCodecs.filter((codec) => {
      if (!this.isRetransmissionVideoCodec(codec)) {
        return false;
      }

      const aptRaw = this.extractFmtpParam(String(codec.sdpFmtpLine || ''), 'apt');
      const apt = Number(aptRaw);
      if (!Number.isFinite(apt)) {
        return false;
      }

      // Keep only RTX that references codecs we actually kept.
      return selectedPrimaryPts.has(apt);
    });
  }

  private extractFmtpParam(fmtpLine: string, key: string): string {
    const chunks = fmtpLine.split(';').map((entry) => entry.trim());
    for (const chunk of chunks) {
      const [k, v] = chunk.split('=').map((entry) => entry.trim());
      if (k?.toLowerCase() === key.toLowerCase() && v) {
        return v;
      }
    }
    return '';
  }

  // ─────────────────────────────────────────────────────
  // Signaling event handlers
  // ─────────────────────────────────────────────────────

  private attachRecvPipelineStateListeners(): void {
    if (!this.recvPc) return;

    this.recvPc.addEventListener('signalingstatechange', () => {
      this.notifyRecvPipelineStateChanged();
    });
    this.recvPc.addEventListener('connectionstatechange', () => {
      this.notifyRecvPipelineStateChanged();
    });
    this.recvPc.addEventListener('iceconnectionstatechange', () => {
      this.notifyRecvPipelineStateChanged();
    });
  }

  private notifyRecvPipelineStateChanged(): void {
    if (this.recvPipelineWaiters.size === 0) return;
    const waiters = Array.from(this.recvPipelineWaiters);
    this.recvPipelineWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  private waitForRecvPipelineStateChange(): Promise<void> {
    return new Promise((resolve) => {
      this.recvPipelineWaiters.add(resolve);
    });
  }

  private isRecvPipelineReadyForConsumer(): boolean {
    if (!this.canProcessConsumers || !this.joined) {
      return false;
    }

    if (!this.recvPc || !this.recvTransportData) {
      return false;
    }

    if (this.recvPc.signalingState !== 'stable') {
      return false;
    }

    // First consumer establishes DTLS for recv transport.
    // Subsequent consumers require an already connected recv transport.
    if (!this.recvTransportConnected && this.activeConsumers.size > 0) {
      return false;
    }

    return true;
  }

  private async waitForRecvPipelineReady(consumerId: string): Promise<void> {
    while (!this.isRecvPipelineReadyForConsumer()) {
      if (!this.joined || !this.canProcessConsumers) {
        throw createWebRTCError(
          'TRANSPORT_SETUP_FAILURE',
          `Receive pipeline unavailable for consumer ${consumerId}`,
          { retriable: true }
        );
      }
      await this.waitForRecvPipelineStateChange();
    }
  }

  private enqueueConsumer(data: unknown): void {
    const parsed = data as Partial<NewConsumerEvent>;
    const consumerId = String(parsed.consumerId || '').trim();
    const kind = parsed.kind === 'audio' || parsed.kind === 'video' ? parsed.kind : null;

    if (!consumerId || !kind || !parsed.rtpParameters) {
      console.warn('[MediaEngine] newConsumer missing required fields', data);
      return;
    }

    if (this.activeConsumers.has(consumerId) || this.queuedConsumerIds.has(consumerId)) {
      console.log(`[MediaEngine] Duplicate newConsumer ignored: ${consumerId}`);
      return;
    }

    this.consumerQueue.push({
      consumerId,
      producerId: parsed.producerId,
      kind,
      rtpParameters: parsed.rtpParameters,
      peerId: String(parsed.peerId || ''),
      displayName: String(parsed.displayName || ''),
    });
    this.queuedConsumerIds.add(consumerId);
    if (this.canProcessConsumers && this.joined) {
      void this.scheduleConsumerQueueDrain();
    }
  }

  private async scheduleConsumerQueueDrain(): Promise<void> {
    if (this.consumerQueueDrainPromise) {
      return this.consumerQueueDrainPromise;
    }

    this.consumerQueueDrainPromise = this.drainConsumerQueue()
      .catch((error) => {
        if (!this.joined || !this.canProcessConsumers) {
          return;
        }
        console.error('[MediaEngine] Consumer queue drain failed:', error);
      })
      .finally(() => {
        this.consumerQueueDrainPromise = null;
        if (this.consumerQueue.length > 0) {
          void this.scheduleConsumerQueueDrain();
        }
      });

    return this.consumerQueueDrainPromise;
  }

  private async drainConsumerQueue(): Promise<void> {
    while (this.consumerQueue.length > 0) {
      const next = this.consumerQueue[0];
      const consumerId = next.consumerId;

      try {
        await this.waitForRecvPipelineReady(consumerId);

        if (this.consumerQueue[0]?.consumerId !== consumerId) {
          continue;
        }

        await this.handleNewConsumer(next);

        if (this.consumerQueue[0]?.consumerId === consumerId) {
          this.consumerQueue.shift();
        } else {
          this.consumerQueue = this.consumerQueue.filter(
            (queuedConsumer) => queuedConsumer.consumerId !== consumerId
          );
        }
        this.queuedConsumerIds.delete(consumerId);
      } catch (error) {
        if (!this.joined || !this.canProcessConsumers) {
          return;
        }

        if (this.isRecoverableConsumerError(error)) {
          await this.waitForRecvPipelineStateChange();
          continue;
        }

        console.error(
          `[MediaEngine] Dropping consumer ${consumerId} after non-recoverable error`,
          error
        );
        this.removeQueuedConsumer(consumerId);
        this.events.onError?.(
          webRTCErrorFromUnknown(error, 'TRANSPORT_SETUP_FAILURE')
        );
      }
    }
  }

  private isRecoverableConsumerError(error: unknown): boolean {
    if (!error) return false;

    if (
      typeof error === 'object' &&
      error !== null &&
      'retriable' in (error as Record<string, unknown>)
    ) {
      return Boolean((error as { retriable?: boolean }).retriable);
    }

    const errorName = String((error as { name?: string })?.name || '').toLowerCase();
    if (errorName === 'invalidstateerror' || errorName === 'operationerror') {
      return true;
    }

    const message = String((error as { message?: string })?.message || '').toLowerCase();
    return message.includes('signalingstate') || message.includes('state');
  }

  private removeQueuedConsumer(consumerId: string): void {
    if (!consumerId) return;
    const beforeSize = this.consumerQueue.length;
    this.queuedConsumerIds.delete(consumerId);
    this.consumerQueue = this.consumerQueue.filter(
      (queuedConsumer) => queuedConsumer.consumerId !== consumerId
    );
    if (this.consumerQueue.length !== beforeSize) {
      this.notifyRecvPipelineStateChanged();
    }
  }

  private setupSignalingEvents(): void {
    this.signaling.on('newConsumer', (data: unknown) => {
      this.enqueueConsumer(data);
    });

    this.signaling.on('activeSpeakerUpdate', (data: any) => {
      this.events.onActiveSpeakers?.(data.speakers || []);
    });

    this.signaling.on('participantJoined', (data: any) => {
      this.events.onParticipantJoined?.(data.peerId, data.displayName);
    });

    this.signaling.on('participantLeft', (data: any) => {
      this.events.onParticipantLeft?.(data.peerId);
      const queueSizeBefore = this.consumerQueue.length;
      this.consumerQueue = this.consumerQueue.filter((queuedConsumer) => {
        if (queuedConsumer.peerId !== data.peerId) {
          return true;
        }
        this.queuedConsumerIds.delete(queuedConsumer.consumerId);
        return false;
      });
      if (this.consumerQueue.length !== queueSizeBefore) {
        this.notifyRecvPipelineStateChanged();
      }
      for (const [consumerId, rs] of this.remoteStreams) {
        if (rs.peerId === data.peerId) {
          this.remoteStreams.delete(consumerId);
          this.activeConsumers.delete(consumerId);
          this.removeQueuedConsumer(consumerId);
          // Mark m-line as inactive (keep in history for stable SDP ordering)
          const mEntry = this.recvMLineHistory.find(m => m.consumerId === consumerId);
          if (mEntry) mEntry.active = false;
          this.events.onRemoteStreamRemoved?.(consumerId);
        }
      }
    });

    this.signaling.on('consumerClosed', (data: any) => {
      const consumerId = data.consumerId;
      this.activeConsumers.delete(consumerId);
      this.removeQueuedConsumer(consumerId);
      // Mark m-line as inactive (keep in history for stable SDP ordering)
      const mEntry = this.recvMLineHistory.find(m => m.consumerId === consumerId);
      if (mEntry) mEntry.active = false;
      if (this.remoteStreams.has(consumerId)) {
        this.remoteStreams.delete(consumerId);
        this.events.onRemoteStreamRemoved?.(consumerId);
      }
    });

    this.signaling.on('reconnectFailed', () => {
      this.events.onError?.(
        createWebRTCError('SIGNALING_CONNECTION_FAILED', 'Signaling reconnect failed', {
          retriable: true,
        })
      );
    });

    this.signaling.on('signalingError', (error: WebRTCError) => {
      this.events.onError?.(error);
    });
  }

  /**
   * Serialize consumer negotiation — each newConsumer must complete
   * its SDP negotiation before the next one starts.
   */
  private async handleNewConsumer(data: NewConsumerEvent): Promise<void> {
    const negotiation = this.recvNegotiationLock.then(() => this.processNewConsumer(data));
    this.recvNegotiationLock = negotiation.catch((err) => {
      console.error('[MediaEngine] Consumer negotiation error:', err);
    });
    await negotiation;
  }

  /**
   * Core consumer receive pipeline:
   *  1) Register consumer metadata + assign a mid
   *  2) Build synthetic remote SDP offer from server transport params + all consumers' RTP params
   *  3) setRemoteDescription(offer) → browser creates ICE/DTLS connection to server
   *  4) createAnswer() → setLocalDescription(answer)
   *  5) connectTransport (DTLS) — first consumer only
   *  6) resumeConsumer → server starts sending RTP
   *  7) ontrack fires → handleRecvTrack matches track to consumer → RemoteStream
   */
  private async processNewConsumer(data: NewConsumerEvent): Promise<void> {
    const {
      consumerId,
      kind,
      rtpParameters,
      peerId,
      displayName,
    } = data;

    if (!consumerId || !kind) {
      console.warn('[MediaEngine] newConsumer missing consumerId or kind', data);
      return;
    }

    if (this.activeConsumers.has(consumerId)) {
      // Duplicate notification for the same consumer can cause mid churn and
      // unstable re-offers; keep the first registration.
      console.log(`[MediaEngine] Duplicate newConsumer ignored: ${consumerId}`);
      return;
    }

    if (!this.recvPc || !this.recvTransportData) {
      throw createWebRTCError(
        'TRANSPORT_SETUP_FAILURE',
        `Receive pipeline not ready for consumer ${consumerId}`,
        { retriable: true }
      );
    }

    const mid = String(this.nextRecvMid++);
    console.log(
      `[MediaEngine] newConsumer: ${kind} mid=${mid} consumerId=${consumerId} from=${displayName} (${peerId})`
    );

    // Register consumer with assigned mid.
    this.activeConsumers.set(consumerId, {
      consumerId,
      mid,
      kind,
      rtpParameters,
      peerId,
      displayName,
    });

    // Append to m-line history (never removed, only deactivated).
    this.recvMLineHistory.push({
      mid,
      kind,
      consumerId,
      rtpParameters,
      active: true,
    });

    try {
      // Build a synthetic remote offer SDP from the server's transport params
      // + all active consumers' RTP parameters.
      const offerSdp = this.buildRecvOfferSdp();
      await this.recvPc.setRemoteDescription({
        type: 'offer',
        sdp: offerSdp,
      });

      const answer = await this.recvPc.createAnswer();
      await this.recvPc.setLocalDescription(answer);

      // First consumer: connect the recv transport (DTLS handshake).
      if (!this.recvTransportConnected) {
        const dtlsParams = this.extractDtlsFromSdp(answer.sdp || '');
        const connectResult = await this.signaling.request('connectTransport', {
          transportId: this.recvTransportData.id,
          dtlsParameters: dtlsParams,
        });

        if (!connectResult.ok) {
          console.error('[MediaEngine] Failed to connect recv transport:', connectResult.error);
          this.events.onError?.(connectResult.error);
          return;
        }

        this.recvTransportConnected = true;
        console.log('[MediaEngine] Recv transport connected (DTLS)');
        this.notifyRecvPipelineStateChanged();
      }
    } catch (err) {
      console.error('[MediaEngine] Failed to negotiate recvPc for consumer', consumerId, err);
      // Mark m-line as inactive but keep in history for stable ordering.
      this.activeConsumers.delete(consumerId);
      const mEntry = this.recvMLineHistory.find(m => m.consumerId === consumerId);
      if (mEntry) mEntry.active = false;
      if (this.remoteStreams.has(consumerId)) {
        this.remoteStreams.delete(consumerId);
        this.events.onRemoteStreamRemoved?.(consumerId);
      }
      this.events.onError?.(
        webRTCErrorFromUnknown(err, 'TRANSPORT_SETUP_FAILURE')
      );
      return;
    }

    // Resume the consumer on the server → mediasoup starts sending RTP.
    const resumeResult = await this.signaling.request('resumeConsumer', { consumerId });
    if (!resumeResult.ok) {
      const resumeErrorMessage = String(resumeResult.error?.message || '');
      if (/consumer\s+.+\s+not found/i.test(resumeErrorMessage)) {
        // Server-side consumer may disappear in race windows (producer closed / peer left).
        // Treat as non-fatal and clean stale local mappings.
        console.warn(
          `[MediaEngine] Consumer ${consumerId} not found during resume, dropping stale entry`
        );
        this.activeConsumers.delete(consumerId);
        if (this.remoteStreams.has(consumerId)) {
          this.remoteStreams.delete(consumerId);
          this.events.onRemoteStreamRemoved?.(consumerId);
        }
        return;
      }
      this.events.onError?.(resumeResult.error);
    }
  }

  /**
   * Handle incoming track on recvPc — match it with an active consumer
   * by transceiver mid and create a RemoteStream.
   */
  private handleRecvTrack(event: RTCTrackEvent): void {
    const track = event.track;
    const mid = event.transceiver?.mid?.trim() ?? null;
    const stream = event.streams?.[0] || new MediaStream([track]);

    console.log(
      `[MediaEngine] handleRecvTrack: kind=${track.kind} mid=${mid} id=${track.id} readyState=${track.readyState}`
    );

    type ConsumerEntry = {
      consumerId: string;
      mid: string;
      kind: 'audio' | 'video';
      rtpParameters: any;
      peerId: string;
      displayName: string;
    };

    // Match by transceiver mid → consumer mid.
    let matchedConsumer: ConsumerEntry | null = null;
    if (mid !== null) {
      for (const [, consumer] of this.activeConsumers) {
        if (consumer.mid === mid) {
          matchedConsumer = consumer;
          break;
        }
      }
    }

    // Fallback 1: match by kind among consumers that don't have a remote stream yet.
    if (!matchedConsumer) {
      for (const [, consumer] of this.activeConsumers) {
        if (consumer.kind === track.kind && !this.remoteStreams.has(consumer.consumerId)) {
          matchedConsumer = consumer;
          console.log(
            `[MediaEngine] handleRecvTrack fallback match: consumer=${consumer.consumerId} kind=${consumer.kind}`
          );
          break;
        }
      }
    }

    // Fallback 2: match by transceiver index (ordered by mid number).
    if (!matchedConsumer && this.recvPc) {
      const transceivers = this.recvPc.getTransceivers();
      const idx = transceivers.indexOf(event.transceiver);
      if (idx >= 0) {
        const consumers = Array.from(this.activeConsumers.values());
        if (idx < consumers.length && !this.remoteStreams.has(consumers[idx].consumerId)) {
          matchedConsumer = consumers[idx];
          console.log(
            `[MediaEngine] handleRecvTrack index fallback: idx=${idx} consumer=${matchedConsumer.consumerId}`
          );
        }
      }
    }

    if (!matchedConsumer) {
      console.warn(
        `[MediaEngine] Received track without matching consumer, mid=${mid}, kind=${track.kind}, ` +
        `activeConsumers=${this.activeConsumers.size}, remoteStreams=${this.remoteStreams.size}`
      );
      return;
    }

    const remoteStream: RemoteStream = {
      peerId: matchedConsumer.peerId,
      displayName: matchedConsumer.displayName,
      consumerId: matchedConsumer.consumerId,
      kind: matchedConsumer.kind as 'audio' | 'video',
      track,
      stream,
    };

    this.remoteStreams.set(matchedConsumer.consumerId, remoteStream);
    this.events.onRemoteStream?.(remoteStream);
    console.log(
      `[MediaEngine] Remote stream ready: ${matchedConsumer.kind} from ${matchedConsumer.displayName} (consumer=${matchedConsumer.consumerId})`
    );
  }

  /**
   * Build a synthetic SDP remote offer from the mediasoup transport parameters
   * and all active consumers' RTP parameters.
   *
   * This is what mediasoup-client does internally — we replicate it here
   * to avoid the dependency.
   *
   * Re-offer strategy: for m-lines that were already negotiated, reuse the
   * exact SDP section text from currentRemoteDescription. Chrome rejects
   * re-offers that change codec parameters for already-negotiated m-sections
   * (InvalidAccessError: "Failed to set remote video description send parameters
   * for m-section with mid='N'"). Only newly added m-lines are generated fresh.
   */
  private buildRecvOfferSdp(): string {
    const td = this.recvTransportData!;
    const iceParams = td.iceParameters as any;
    const dtlsParams = td.dtlsParameters as any;
    const iceCandidates = td.iceCandidates as any[];

    // ALL m-lines must stay in BUNDLE (including inactive ones).
    // Using port=9 + a=inactive keeps inactive m-lines in the ICE/DTLS session.
    // port=0 (rejected) removes mids from BUNDLE and forces a DTLS restart,
    // which destroys all consumers on the transport.
    const allMids = this.recvMLineHistory.map(m => m.mid);

    // Parse already-negotiated m-line sections from the current remote
    // description so we can reuse them verbatim for existing mids.
    const currentSdp = this.recvPc?.currentRemoteDescription?.sdp ?? '';
    const negotiatedSections = MediaEngine.parseSdpSectionsByMid(currentSdp);

    let sessId = Date.now().toString();
    let sessVersion = 2;

    if (currentSdp) {
      const oLineMatch = currentSdp.match(/^o=[^\s]+\s+(\d+)\s+(\d+)/m);
      if (oLineMatch) {
        sessId = oLineMatch[1];
        sessVersion = parseInt(oLineMatch[2], 10) + 1;
      }
    }

    let sdp = '';
    sdp += 'v=0\r\n';
    sdp += `o=mediasoup-server ${sessId} ${sessVersion} IN IP4 127.0.0.1\r\n`;
    sdp += 's=-\r\n';
    sdp += 't=0 0\r\n';
    sdp += `a=group:BUNDLE ${allMids.join(' ')}\r\n`;
    sdp += 'a=msid-semantic: WMS *\r\n';

    // ice-lite at session level (mediasoup is always ice-lite)
    if (iceParams.iceLite) {
      sdp += 'a=ice-lite\r\n';
    }

    for (let i = 0; i < this.recvMLineHistory.length; i++) {
      const entry = this.recvMLineHistory[i];

      // Reuse the verbatim negotiated section for already-negotiated mids.
      // This prevents Chrome from rejecting a re-offer because codec parameters
      // differ from what was agreed in the initial offer/answer exchange.
      if (negotiatedSections.has(entry.mid)) {
        sdp += negotiatedSections.get(entry.mid)!;
        continue;
      }
      const codecs = entry.rtpParameters?.codecs || [];
      const headerExtensions = entry.rtpParameters?.headerExtensions || [];
      const encoding = entry.rtpParameters?.encodings?.[0];

      if (!entry.active) {
        // Inactive (closed) m-line: use port=9 (discard) + a=inactive so it
        // stays in BUNDLE. port=0 would reject the m-line, remove it from
        // BUNDLE, and trigger a DTLS restart that destroys live consumers.
        const pts = codecs.length > 0
          ? codecs.map((c: any) => c.payloadType).join(' ')
          : '0';
        sdp += `m=${entry.kind} 9 UDP/TLS/RTP/SAVPF ${pts}\r\n`;
        sdp += 'c=IN IP4 0.0.0.0\r\n';
        sdp += 'a=rtcp:9 IN IP4 0.0.0.0\r\n';
        sdp += `a=ice-ufrag:${iceParams.usernameFragment}\r\n`;
        sdp += `a=ice-pwd:${iceParams.password}\r\n`;
        for (const fp of dtlsParams.fingerprints || []) {
          sdp += `a=fingerprint:${fp.algorithm} ${fp.value}\r\n`;
        }
        sdp += 'a=setup:actpass\r\n';
        sdp += `a=mid:${entry.mid}\r\n`;
        sdp += 'a=inactive\r\n';
        sdp += 'a=rtcp-mux\r\n';
        continue;
      }

      const pts = codecs.map((c: any) => c.payloadType).join(' ');

      sdp += `m=${entry.kind} 7 UDP/TLS/RTP/SAVPF ${pts}\r\n`;
      sdp += 'c=IN IP4 0.0.0.0\r\n';
      sdp += 'a=rtcp:9 IN IP4 0.0.0.0\r\n';

      // ICE credentials (per m= line, required for BUNDLE)
      sdp += `a=ice-ufrag:${iceParams.usernameFragment}\r\n`;
      sdp += `a=ice-pwd:${iceParams.password}\r\n`;

      // DTLS fingerprints
      for (const fp of dtlsParams.fingerprints || []) {
        sdp += `a=fingerprint:${fp.algorithm} ${fp.value}\r\n`;
      }
      sdp += 'a=setup:actpass\r\n';

      sdp += `a=mid:${entry.mid}\r\n`;
      sdp += 'a=sendonly\r\n';
      sdp += 'a=rtcp-mux\r\n';
      sdp += 'a=rtcp-rsize\r\n';

      // Codec rtpmap + fmtp + rtcp-fb
      for (const codec of codecs) {
        const codecName = (codec.mimeType || '').split('/')[1];
        const channels = codec.channels && codec.channels > 1 ? `/${codec.channels}` : '';
        sdp += `a=rtpmap:${codec.payloadType} ${codecName}/${codec.clockRate}${channels}\r\n`;

        const fmtpParts = Object.entries(codec.parameters || {})
          .map(([k, v]) => `${k}=${v}`)
          .join(';');
        if (fmtpParts) {
          sdp += `a=fmtp:${codec.payloadType} ${fmtpParts}\r\n`;
        }

        for (const fb of codec.rtcpFeedback || []) {
          const fbStr = fb.parameter ? `${fb.type} ${fb.parameter}` : fb.type;
          sdp += `a=rtcp-fb:${codec.payloadType} ${fbStr}\r\n`;
        }
      }

      // Header extensions
      for (const ext of headerExtensions) {
        sdp += `a=extmap:${ext.id} ${ext.uri}\r\n`;
      }

      // msid at media level (Unified Plan requires this instead of ssrc-level msid)
      const msid = `mediasoup-${entry.mid}`;
      const trackLabel = `${entry.kind}-${entry.mid}`;
      sdp += `a=msid:${msid} ${trackLabel}\r\n`;

      // SSRC lines. Keep a single track identity (same msid/trackLabel) for
      // primary+RTX SSRC to satisfy Unified Plan parser requirements.
      const ssrc = encoding?.ssrc;
      const cname = entry.rtpParameters.rtcp?.cname || 'mediasoup';
      if (ssrc) {
        sdp += `a=ssrc:${ssrc} cname:${cname}\r\n`;
        sdp += `a=ssrc:${ssrc} msid:${msid} ${trackLabel}\r\n`;

        // RTX SSRC (retransmission)
        const rtxSsrc = encoding?.rtx?.ssrc;
        if (rtxSsrc) {
          sdp += `a=ssrc:${rtxSsrc} cname:${cname}\r\n`;
          sdp += `a=ssrc:${rtxSsrc} msid:${msid} ${trackLabel}\r\n`;
          sdp += `a=ssrc-group:FID ${ssrc} ${rtxSsrc}\r\n`;
        }
      }

      // ICE candidates (on every m= line for compatibility)
      for (const cand of iceCandidates) {
        let line = `a=candidate:${cand.foundation} 1 ${cand.protocol} ${cand.priority} ${cand.ip} ${cand.port} typ ${cand.type}`;
        if (cand.protocol === 'tcp' && cand.tcpType) {
          line += ` tcptype ${cand.tcpType}`;
        }
        sdp += line + '\r\n';
      }
      sdp += 'a=end-of-candidates\r\n';
    }

    return sdp;
  }

  /**
   * Build a synthetic SDP answer from the server send-transport params.
   * The browser created a local offer for sendPc but never received an
   * answer, so ICE/DTLS cannot proceed. This method mirrors what
   * mediasoup-client does internally for the send handler.
   */
  private buildSendAnswerSdp(offerSdp: string): string {
    const td = this.sendTransportData!;
    const iceParams = td.iceParameters as any;
    const dtlsParams = td.dtlsParameters as any;
    const iceCandidates = td.iceCandidates as any[];

    // Split offer into lines, separate session header from media sections.
    const allLines = offerSdp.split('\r\n');
    const sessionLines: string[] = [];
    const mediaSections: string[][] = [];
    let cur: string[] | null = null;

    for (const line of allLines) {
      if (line.trim() === '') continue;
      if (line.startsWith('m=')) {
        if (cur) mediaSections.push(cur);
        cur = [line];
      } else if (cur) {
        cur.push(line);
      } else {
        sessionLines.push(line);
      }
    }
    if (cur) mediaSections.push(cur);

    // ── Session header ──
    let sdp = '';
    for (const line of sessionLines) {
      if (
        line.startsWith('v=') ||
        line.startsWith('o=') ||
        line.startsWith('s=') ||
        line.startsWith('t=') ||
        line.startsWith('a=group:BUNDLE') ||
        line.startsWith('a=msid-semantic')
      ) {
        sdp += line + '\r\n';
      }
    }

    if (iceParams.iceLite) {
      sdp += 'a=ice-lite\r\n';
    }

    // ── Media sections ──
    for (const section of mediaSections) {
      // m= line (keep same payload types as the offer)
      sdp += section[0] + '\r\n';
      sdp += 'c=IN IP4 0.0.0.0\r\n';
      sdp += 'a=rtcp:9 IN IP4 0.0.0.0\r\n';

      // Server ICE credentials
      sdp += `a=ice-ufrag:${iceParams.usernameFragment}\r\n`;
      sdp += `a=ice-pwd:${iceParams.password}\r\n`;

      // Server DTLS fingerprints
      for (const fp of dtlsParams.fingerprints || []) {
        sdp += `a=fingerprint:${fp.algorithm} ${fp.value}\r\n`;
      }
      sdp += 'a=setup:passive\r\n'; // Server passive, browser active

      // Copy mid from offer
      for (const line of section) {
        if (line.startsWith('a=mid:')) {
          sdp += line + '\r\n';
          break;
        }
      }

      sdp += 'a=recvonly\r\n'; // Server receives from client
      sdp += 'a=rtcp-mux\r\n';
      sdp += 'a=rtcp-rsize\r\n';

      // Copy codec-related lines from offer (rtpmap, fmtp, rtcp-fb, extmap)
      for (const line of section) {
        if (
          line.startsWith('a=rtpmap:') ||
          line.startsWith('a=fmtp:') ||
          line.startsWith('a=rtcp-fb:') ||
          line.startsWith('a=extmap:') ||
          line.startsWith('a=extmap-allow-mixed')
        ) {
          sdp += line + '\r\n';
        }
      }

      // Server ICE candidates
      for (const cand of iceCandidates) {
        let candLine = `a=candidate:${cand.foundation} 1 ${cand.protocol} ${cand.priority} ${cand.ip} ${cand.port} typ ${cand.type}`;
        if (cand.protocol === 'tcp' && cand.tcpType) {
          candLine += ` tcptype ${cand.tcpType}`;
        }
        sdp += candLine + '\r\n';
      }
      sdp += 'a=end-of-candidates\r\n';
    }

    return sdp;
  }

  // ─────────────────────────────────────────────────────
  // SDP helpers
  // ─────────────────────────────────────────────────────

  /**
   * Parse an SDP string into a map of mid → full m-line section text
   * (including the trailing \r\n). Used to reuse negotiated sections verbatim.
   */
  private static parseSdpSectionsByMid(sdp: string): Map<string, string> {
    const sections = new Map<string, string>();
    if (!sdp) return sections;

    const lines = sdp.split('\r\n');
    let currentLines: string[] = [];
    let currentMid: string | null = null;

    const flush = () => {
      if (currentMid !== null && currentLines.length > 0) {
        const validLines = currentLines.filter(line => line.trim().length > 0);
        sections.set(currentMid, validLines.join('\r\n') + '\r\n');
      }
    };

    for (const line of lines) {
      if (line.trim() === '') continue;
      if (line.startsWith('m=')) {
        flush();
        currentLines = [line];
        currentMid = null;
      } else if (currentLines.length > 0) {
        currentLines.push(line);
        if (line.startsWith('a=mid:')) {
          currentMid = line.slice('a=mid:'.length).trim();
        }
      }
    }
    flush();

    return sections;
  }

  private extractDtlsFromSdp(sdp: string): any {
    const fingerprintMatch = sdp.match(/a=fingerprint:(\S+)\s+([0-9A-Fa-f:]+)/);
    const setupMatch = sdp.match(/a=setup:(\S+)/);

    return {
      role: setupMatch?.[1] === 'active' ? 'client' : 'server',
      fingerprints: fingerprintMatch
        ? [
            {
              algorithm: fingerprintMatch[1],
              value: fingerprintMatch[2],
            },
          ]
        : [],
    };
  }

  private static SUPPORTED_AUDIO_CODECS = ['opus'];
  private static SUPPORTED_VIDEO_CODECS = ['vp8', 'h264'];

  private extractRtpParameters(sender: RTCRtpSender): any {
    const params = sender.getParameters();
    const kind = sender.track?.kind as 'audio' | 'video';

    const sdp = this.sendPc?.localDescription?.sdp;
    const codecs = sdp ? this.extractCodecsFromSdp(sdp, kind) : [];
    const sdpHints = sdp ? this.extractMediaEncodingHintsFromSdp(sdp, kind) : {};
    const headerExtensions = sdp ? this.extractHeaderExtensionsFromSdp(sdp, kind) : [];
    const transceiverMid = this.sendPc
      ?.getTransceivers()
      .find((t) => t.sender === sender)?.mid;

    const encodingsFromSender =
      params.encodings?.map((encoding: any) => ({
        ssrc: encoding.ssrc,
        rid: encoding.rid,
        maxBitrate: encoding.maxBitrate,
        maxFramerate: encoding.maxFramerate,
      })) || [];

    const encodings = (encodingsFromSender.length > 0 ? encodingsFromSender : [{}]).map(
      (encoding: any) => {
        const out: any = { ...encoding };
        if (!out.ssrc && !out.rid && sdpHints.ssrc) {
          out.ssrc = sdpHints.ssrc;
        }
        if (kind === 'video' && out.ssrc && sdpHints.rtxSsrc) {
          out.rtx = { ssrc: sdpHints.rtxSsrc };
        }
        return out;
      }
    );

    return {
      mid: sdpHints.mid || transceiverMid || undefined,
      codecs,
      encodings,
      headerExtensions,
      rtcp: { cname: sdpHints.cname || '', reducedSize: true },
    };
  }

  private extractMediaEncodingHintsFromSdp(
    sdp: string,
    kind: 'audio' | 'video'
  ): { mid?: string; ssrc?: number; rtxSsrc?: number; cname?: string } {
    const section = this.getMediaSectionFromSdp(sdp, kind);
    if (!section) return {};

    const midMatch = section.match(/^a=mid:([^\r\n]+)/m);
    const fidMatch = section.match(/^a=ssrc-group:FID\s+(\d+)\s+(\d+)/m);
    const firstSsrcMatch = section.match(/^a=ssrc:(\d+)\s+/m);
    const cnameMatch = section.match(/^a=ssrc:(\d+)\s+cname:([^\r\n]+)/m);

    const primarySsrc = fidMatch
      ? Number(fidMatch[1])
      : firstSsrcMatch
        ? Number(firstSsrcMatch[1])
        : undefined;
    const rtxSsrc = fidMatch ? Number(fidMatch[2]) : undefined;

    return {
      mid: midMatch?.[1]?.trim(),
      ssrc: Number.isFinite(primarySsrc as number) ? primarySsrc : undefined,
      rtxSsrc: Number.isFinite(rtxSsrc as number) ? rtxSsrc : undefined,
      cname: cnameMatch?.[2]?.trim(),
    };
  }

  private getMediaSectionFromSdp(sdp: string, kind: 'audio' | 'video'): string | null {
    const sectionRegex = new RegExp(`(?:^|\\r\\n)(m=${kind}[\\s\\S]*?)(?=\\r\\nm=|$)`, 'm');
    const match = sdp.match(sectionRegex);
    return match?.[1] || null;
  }

  private extractHeaderExtensionsFromSdp(sdp: string, kind: 'audio' | 'video'): any[] {
    const section = this.getMediaSectionFromSdp(sdp, kind);
    if (!section) return [];

    const extensions: Array<{
      uri: string;
      id: number;
      encrypt: boolean;
      parameters: Record<string, never>;
    }> = [];

    const extmapRegex = /^a=extmap:(\d+)(?:\/encrypt)?\s+([^\s\r\n]+)/gm;
    let match: RegExpExecArray | null = null;

    while ((match = extmapRegex.exec(section)) !== null) {
      const id = Number(match[1]);
      const uri = String(match[2] || '').trim();
      if (!Number.isFinite(id) || !uri) {
        continue;
      }

      extensions.push({
        uri,
        id,
        encrypt: match[0].includes('/encrypt'),
        parameters: {},
      });
    }

    return extensions;
  }

  private extractCodecsFromSdp(sdp: string, kind: 'audio' | 'video'): any[] {
    const dynamicWhitelist =
      kind === 'audio'
        ? Array.from(this.routerAudioCodecs)
        : Array.from(this.routerVideoCodecs);
    const fallbackWhitelist =
      kind === 'audio'
        ? MediaEngine.SUPPORTED_AUDIO_CODECS
        : MediaEngine.SUPPORTED_VIDEO_CODECS;
    const whitelist = dynamicWhitelist.length > 0 ? dynamicWhitelist : fallbackWhitelist;

    const mLineRegex = new RegExp(`^m=${kind}\\s+\\d+\\s+\\S+\\s+(.+)$`, 'm');
    const mMatch = sdp.match(mLineRegex);
    if (!mMatch) return [];

    const payloadTypes = mMatch[1].trim().split(/\s+/).map(Number);
    const codecs: any[] = [];

    for (const pt of payloadTypes) {
      const rtpMapRegex = new RegExp(
        `^a=rtpmap:${pt}\\s+([^/\\s]+)/(\\d+)(?:/(\\d+))?`,
        'm'
      );
      const rtpMatch = sdp.match(rtpMapRegex);
      if (!rtpMatch) continue;

      const codecName = rtpMatch[1];
      const codecNameLower = codecName.toLowerCase();

      if (!whitelist.some((entry) => entry.toLowerCase() === codecNameLower)) {
        continue;
      }

      if (kind === 'video') {
        if (this.videoCodecPolicy === 'vp8-only' && codecNameLower !== 'vp8') {
          continue;
        }
        if (codecNameLower !== 'vp8' && codecNameLower !== 'h264') {
          continue;
        }
      }

      const fmtpRegex = new RegExp(`^a=fmtp:${pt}\\s+(.+)$`, 'm');
      const fmtpMatch = sdp.match(fmtpRegex);
      const parameters: Record<string, string | number> = {};
      if (fmtpMatch) {
        fmtpMatch[1].split(';').forEach((pair) => {
          const [key, val] = pair.trim().split('=');
          if (key && val !== undefined) {
            const trimmed = val.trim();
            const num = Number(trimmed);
            parameters[key.trim()] = Number.isFinite(num) ? num : trimmed;
          }
        });
      }

      if (kind === 'video' && codecNameLower === 'h264') {
        const profileLevelId = String(parameters['profile-level-id'] || '').toLowerCase();
        const isAllowedProfile =
          profileLevelId === '42e01f' || profileLevelId === '42001f';
        if (!isAllowedProfile) {
          continue;
        }

        const routerProfilePrefix = profileLevelId.slice(0, 4);
        if (
          this.routerH264Profiles.size > 0 &&
          routerProfilePrefix &&
          !this.routerH264Profiles.has(routerProfilePrefix)
        ) {
          continue;
        }
      }

      codecs.push({
        mimeType: `${kind}/${codecName}`,
        clockRate: parseInt(rtpMatch[2], 10),
        channels: rtpMatch[3] ? parseInt(rtpMatch[3], 10) : kind === 'audio' ? 2 : undefined,
        payloadType: pt,
        parameters,
      });
    }

    return codecs;
  }

  private buildClientRtpCapabilities(routerRtpCapabilities: any): any {
    const clientCaps = JSON.parse(JSON.stringify(routerRtpCapabilities || {}));
    const routerCodecs: any[] = Array.isArray(clientCaps.codecs) ? clientCaps.codecs : [];

    if (typeof RTCRtpReceiver === 'undefined' || !RTCRtpReceiver.getCapabilities) {
      return clientCaps;
    }

    const browserAudioCodecs = RTCRtpReceiver.getCapabilities('audio')?.codecs || [];
    const browserVideoCodecs = RTCRtpReceiver.getCapabilities('video')?.codecs || [];
    const browserCodecs = [...browserAudioCodecs, ...browserVideoCodecs];
    if (browserCodecs.length === 0) {
      return clientCaps;
    }

    const browserCodecsByMime = new Map<string, RTCRtpCodec[]>();
    for (const codec of browserCodecs) {
      const mimeType = String(codec.mimeType || '').toLowerCase();
      if (!mimeType) continue;
      const existing = browserCodecsByMime.get(mimeType) || [];
      existing.push(codec);
      browserCodecsByMime.set(mimeType, existing);
    }

    const retainedPrimaryPayloadTypes = new Set<number>();
    const primaryFilteredCodecs = routerCodecs.filter((routerCodec) => {
      const mimeType = String(routerCodec?.mimeType || '').toLowerCase();
      if (!mimeType) {
        return false;
      }

      const browserVariants = browserCodecsByMime.get(mimeType) || [];
      if (this.isAuxiliaryCodecMime(mimeType)) {
        if (mimeType === 'video/rtx' || mimeType === 'audio/rtx') {
          return true;
        }
        return browserVariants.length > 0;
      }

      if (browserVariants.length === 0) {
        return false;
      }

      const supported = browserVariants.some((browserCodec) => {
        if (mimeType !== 'video/h264') {
          return true;
        }
        return this.isCompatibleH264Capability(routerCodec, browserCodec);
      });

      if (supported) {
        const payloadType = this.getCodecPayloadTypeFromCapability(routerCodec);
        if (payloadType !== null) {
          retainedPrimaryPayloadTypes.add(payloadType);
        }
      }

      return supported;
    });

    clientCaps.codecs = primaryFilteredCodecs.filter((codec) => {
      const mimeType = String(codec?.mimeType || '').toLowerCase();
      if (mimeType !== 'video/rtx' && mimeType !== 'audio/rtx') {
        return true;
      }

      const apt = Number(codec?.parameters?.apt);
      if (!Number.isFinite(apt)) {
        return false;
      }
      return retainedPrimaryPayloadTypes.has(apt);
    });

    const hasVp8 = clientCaps.codecs.some(
      (codec: any) => String(codec?.mimeType || '').toLowerCase() === 'video/vp8'
    );
    const hasH264 = clientCaps.codecs.some(
      (codec: any) => String(codec?.mimeType || '').toLowerCase() === 'video/h264'
    );

    if (!hasH264 && hasVp8 && this.videoCodecPolicy !== 'vp8-only') {
      console.log('[MediaEngine] H264 unsupported on this client, forcing VP8 fallback');
      this.videoCodecPolicy = 'vp8-only';
    }

    return clientCaps;
  }

  private isAuxiliaryCodecMime(mimeType: string): boolean {
    const normalized = mimeType.toLowerCase();
    return (
      normalized === 'audio/rtx' ||
      normalized === 'video/rtx' ||
      normalized === 'video/ulpfec' ||
      normalized === 'video/red' ||
      normalized === 'video/flexfec-03' ||
      normalized === 'audio/cn' ||
      normalized === 'audio/telephone-event'
    );
  }

  private getCodecPayloadTypeFromCapability(codec: any): number | null {
    const payloadType =
      typeof codec?.preferredPayloadType === 'number'
        ? codec.preferredPayloadType
        : typeof codec?.payloadType === 'number'
          ? codec.payloadType
          : null;

    return Number.isFinite(payloadType) ? payloadType : null;
  }

  private isCompatibleH264Capability(
    routerCodec: any,
    browserCodec: RTCRtpCodec
  ): boolean {
    const routerPacketizationMode = String(
      routerCodec?.parameters?.['packetization-mode'] ?? '0'
    );
    const routerProfileLevelId = String(
      routerCodec?.parameters?.['profile-level-id'] || ''
    ).toLowerCase();

    const browserFmtp = String(browserCodec.sdpFmtpLine || '');
    const browserPacketizationMode = this.extractFmtpParam(browserFmtp, 'packetization-mode') || '0';
    const browserProfileLevelId = this.extractFmtpParam(browserFmtp, 'profile-level-id').toLowerCase();

    if (routerPacketizationMode !== browserPacketizationMode) {
      return false;
    }

    if (!routerProfileLevelId) {
      return true;
    }

    if (!browserProfileLevelId) {
      return false;
    }

    return routerProfileLevelId === browserProfileLevelId;
  }

  private updateRouterCodecWhitelist(routerRtpCapabilities: any): void {
    this.routerAudioCodecs.clear();
    this.routerVideoCodecs.clear();
    this.routerH264Profiles.clear();

    for (const codec of routerRtpCapabilities?.codecs || []) {
      const mimeType = String(codec?.mimeType || '');
      const [kind, name] = mimeType.split('/');
      if (!kind || !name) continue;

      const normalizedKind = kind.toLowerCase();
      const normalizedName = name.toLowerCase();

      if (normalizedKind === 'audio') {
        this.routerAudioCodecs.add(normalizedName);
        continue;
      }

      if (normalizedKind === 'video') {
        if (
          normalizedName === 'rtx' ||
          normalizedName === 'ulpfec' ||
          normalizedName === 'red' ||
          normalizedName === 'flexfec-03'
        ) {
          continue;
        }

        // Explicitly exclude H265/HEVC and unknown video codecs from producer mapping.
        if (normalizedName !== 'vp8' && normalizedName !== 'h264') {
          continue;
        }

        this.routerVideoCodecs.add(normalizedName);

        if (normalizedName === 'h264') {
          const plid = String(codec.parameters?.['profile-level-id'] || '').toLowerCase();
          if (plid.length >= 4) {
            this.routerH264Profiles.add(plid.slice(0, 4));
          }
        }
      }
    }
  }

  private async failJoin(error: WebRTCError): Promise<Result<MediaStream, WebRTCError>> {
    const leaveResult = await this.leave();
    if (!leaveResult.ok) {
      this.events.onError?.(leaveResult.error);
    }
    this.events.onConnectionStateChange?.('failed');
    return err(error);
  }
}

// ═══════════════════════════════════════════════════════════
// Convenience Export
// ═══════════════════════════════════════════════════════════

export { mungeSdp, forceEncoderBitrate } from './SdpMunger';
export { SignalingClient } from './SignalingClient';
export { BitrateController } from './BitrateController';
export type { QualityMetrics } from './BitrateController';
