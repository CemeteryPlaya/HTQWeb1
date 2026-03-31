/**
 * Bitrate Controller — Runtime monitoring and enforcement of target bitrates
 *
 * Periodically reads RTCStatsReport and re-applies target bitrates via
 * RTCRtpSender.setParameters() to fight Chrome's automatic adjustments.
 * Also collects metrics for QualityReport messages to the SFU.
 */

import { forceEncoderBitrate } from './SdpMunger';
import {
  AUDIO_TARGET_BITRATE_BPS,
  VIDEO_TARGET_BITRATE_BPS,
  VIDEO_MIN_BITRATE_BPS,
} from './qualityProfile';

export interface QualityMetrics {
  rttMs: number;
  packetLossRate: number;
  jitterMs: number;
  currentVideoBitrateBps: number;
  currentAudioBitrateBps: number;
  codec: string;
  width: number;
  height: number;
  fps: number;
}

export type MetricsCallback = (metrics: QualityMetrics) => void;

export class BitrateController {
  private pc: RTCPeerConnection;
  private monitorIntervalId: ReturnType<typeof setInterval> | null = null;
  private enforceIntervalId: ReturnType<typeof setInterval> | null = null;
  private metricsCallback: MetricsCallback | null = null;

  // Targets
  private targetVideoBps: number;
  private targetAudioBps: number;

  // Tracking previous stats for delta calculation
  private prevBytesSent: Map<string, number> = new Map();
  private prevTimestamp: Map<string, number> = new Map();

  // Enforcement interval (re-apply setParameters every N seconds)
  private enforceIntervalMs = 5000;
  private monitorIntervalMs = 2000;

  // Grace period: skip enforcement triggers during initial stream ramp-up.
  // The browser encoder starts slowly — forcing enforcement before the stream
  // stabilises can cause unnecessary re-negotiation noise.
  private readonly startupGraceMs = 10_000;
  private startTime = 0;

  // Prevent concurrent enforceBitrate() calls. Chrome's setParameters()
  // requires getParameters() and setParameters() to be called atomically
  // per-sender. If two enforcement calls overlap and both call getParameters()
  // on the same sender, the second call invalidates the first's transactionId,
  // causing an InvalidStateError on the first setParameters() call.
  private enforcing = false;

  constructor(
    pc: RTCPeerConnection,
    targetVideoBps: number = VIDEO_TARGET_BITRATE_BPS,
    targetAudioBps: number = AUDIO_TARGET_BITRATE_BPS
  ) {
    this.pc = pc;
    this.targetVideoBps = targetVideoBps;
    this.targetAudioBps = targetAudioBps;
  }

  /**
   * Start periodic monitoring and enforcement.
   */
  start(metricsCallback?: MetricsCallback): void {
    this.stop();
    this.metricsCallback = metricsCallback ?? null;
    this.startTime = Date.now();

    // Monitor stats every 2 seconds
    this.monitorIntervalId = setInterval(() => {
      void this.collectMetrics();
    }, this.monitorIntervalMs);

    // Re-enforce sender parameters periodically to resist BWE throttling.
    this.enforceIntervalId = setInterval(() => {
      void this.enforceBitrate();
    }, this.enforceIntervalMs);

    // Also enforce bitrate immediately.
    void this.enforceBitrate();

    console.log(
      `[BitrateCtrl] Started: video=${(this.targetVideoBps / 1e6).toFixed(1)} Mbps, ` +
        `audio=${(this.targetAudioBps / 1000).toFixed(0)} kbps`
    );
  }

  /**
   * Stop monitoring.
   */
  stop(): void {
    if (this.monitorIntervalId) {
      clearInterval(this.monitorIntervalId);
      this.monitorIntervalId = null;
    }

    if (this.enforceIntervalId) {
      clearInterval(this.enforceIntervalId);
      this.enforceIntervalId = null;
    }
  }

  /**
   * Force re-apply target bitrates via setParameters().
   * Skips if a previous call is still in progress to avoid Chrome's
   * InvalidStateError (concurrent getParameters() invalidates transactionId).
   */
  async enforceBitrate(): Promise<void> {
    if (this.enforcing) return;
    this.enforcing = true;
    try {
      await forceEncoderBitrate(
        this.pc,
        this.targetVideoBps,
        this.targetAudioBps
      );
    } catch (err) {
      console.warn('[BitrateCtrl] Failed to enforce bitrate:', err);
    } finally {
      this.enforcing = false;
    }
  }

  /**
   * Collect WebRTC stats and compute quality metrics.
   */
  private async collectMetrics(): Promise<void> {
    let stats: RTCStatsReport;
    try {
      stats = await this.pc.getStats();
    } catch {
      return;
    }

    const metrics: QualityMetrics = {
      rttMs: 0,
      packetLossRate: 0,
      jitterMs: 0,
      currentVideoBitrateBps: 0,
      currentAudioBitrateBps: 0,
      codec: 'unknown',
      width: 0,
      height: 0,
      fps: 0,
    };

    let needsEnforcement = false;
    const codecById = new Map<string, string>();

    stats.forEach((report) => {
      const item = report as RTCStats & { mimeType?: string };
      if (item.type === 'codec' && typeof item.mimeType === 'string') {
        codecById.set(item.id, item.mimeType);
      }
    });

    stats.forEach((report) => {
      const item = report as RTCStats & Record<string, any>;

      // Outbound RTP (what we're sending)
      if (item.type === 'outbound-rtp') {
        const id = item.id;
        const bytesSent = item.bytesSent ?? 0;
        const timestamp = item.timestamp ?? 0;

        const prevBytes = this.prevBytesSent.get(id) ?? 0;
        const prevTs = this.prevTimestamp.get(id) ?? timestamp;
        const deltaMs = timestamp - prevTs;

        if (deltaMs > 0) {
          const bitrate = ((bytesSent - prevBytes) * 8 * 1000) / deltaMs;

          if (item.kind === 'video') {
            metrics.currentVideoBitrateBps = Math.round(
              Math.max(metrics.currentVideoBitrateBps, bitrate)
            );
            metrics.width = Math.max(metrics.width, item.frameWidth ?? 0);
            metrics.height = Math.max(metrics.height, item.frameHeight ?? 0);
            metrics.fps = Math.max(metrics.fps, item.framesPerSecond ?? 0);

            if (item.codecId && codecById.has(item.codecId)) {
              const fullMime = codecById.get(item.codecId) || '';
              metrics.codec = fullMime.includes('/')
                ? fullMime.split('/')[1]
                : fullMime;
            }

            // Only re-enforce if bitrate falls below the minimum floor AND
            // the stream has had time to ramp up past the startup grace period.
            // During startup the encoder legitimately produces low bitrate —
            // fighting it just creates log spam without helping.
            const pastGrace = Date.now() - this.startTime > this.startupGraceMs;
            if (pastGrace && bitrate < VIDEO_MIN_BITRATE_BPS && bitrate > 0) {
              needsEnforcement = true;
            }
          } else if (item.kind === 'audio') {
            metrics.currentAudioBitrateBps = Math.round(
              Math.max(metrics.currentAudioBitrateBps, bitrate)
            );
          }
        }

        this.prevBytesSent.set(id, bytesSent);
        this.prevTimestamp.set(id, timestamp);
      }

      // Candidate pair (RTT)
      if (item.type === 'candidate-pair') {
        const isSelected =
          item.nominated === true ||
          item.selected === true ||
          item.state === 'succeeded';
        if (isSelected && typeof item.currentRoundTripTime === 'number') {
          metrics.rttMs = Math.round(item.currentRoundTripTime * 1000);
        }
      }

      // Remote inbound (packet loss, jitter)
      if (item.type === 'remote-inbound-rtp') {
        if (typeof item.fractionLost === 'number') {
          // Some implementations expose 0..1, others use RTCP-style 0..255.
          const normalizedLoss =
            item.fractionLost > 1 ? item.fractionLost / 256 : item.fractionLost;
          metrics.packetLossRate = Math.max(
            metrics.packetLossRate,
            Math.min(Math.max(normalizedLoss, 0), 1)
          );
        }

        if (typeof item.jitter === 'number') {
          metrics.jitterMs = Math.max(
            metrics.jitterMs,
            Math.round(item.jitter * 1000)
          );
        }
      }
    });

    // Re-enforce bitrate if it dropped too much
    if (needsEnforcement) {
      const currentKbps = Math.round(metrics.currentVideoBitrateBps / 1000);
      console.warn(
        `[BitrateCtrl] Bitrate dropped to ${currentKbps} kbps, ` +
          `re-enforcing ${(this.targetVideoBps / 1e6).toFixed(1)} Mbps`
      );
      await this.enforceBitrate();
    }

    // Report metrics
    if (this.metricsCallback) {
      this.metricsCallback(metrics);
    }
  }
}
