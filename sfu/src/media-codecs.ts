/**
 * Mediasoup Media Codecs — tolerant cross-device profile set.
 *
 * This is the central codec registry used when creating Mediasoup Routers.
 * Each Room gets its own Router with these capabilities.
 *
 * Each H264 profile must have BOTH packetization-mode=1 AND packetization-mode=0 entries.
 * Mediasoup auto-includes pm=0 variants in the transport SDP for browser compatibility,
 * but the router codec mapping requires an explicit pm=0 entry or produce() will fail.
 */

import type { types as mediasoupTypes } from 'mediasoup';

export const mediaCodecs: mediasoupTypes.RtpCodecCapability[] = [
  {
    kind: 'audio',
    mimeType: 'audio/opus',
    preferredPayloadType: 111,
    clockRate: 48000,
    channels: 2,
    parameters: {
      maxaveragebitrate: 192000,
      stereo: 1,
      cbr: 1,
      useinbandfec: 1,
      usedtx: 0,
      'sprop-stereo': 1,
      minptime: 10,
      maxptime: 40,
    },
  },

  // VP8 — universal fallback across all browsers.
  {
    kind: 'video',
    mimeType: 'video/VP8',
    preferredPayloadType: 96,
    clockRate: 90000,
    parameters: {},
  },

  // H264 Constrained Baseline (42e01f) — pm=1
  {
    kind: 'video',
    mimeType: 'video/H264',
    preferredPayloadType: 102,
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '42e01f',
      'level-asymmetry-allowed': 1,
    },
  },

  // H264 Constrained Baseline (42e01f) — pm=0 (required: mediasoup includes this in SDP)
  {
    kind: 'video',
    mimeType: 'video/H264',
    preferredPayloadType: 104,
    clockRate: 90000,
    parameters: {
      'packetization-mode': 0,
      'profile-level-id': '42e01f',
      'level-asymmetry-allowed': 1,
    },
  },

  // H264 Baseline (42001f) — pm=1
  {
    kind: 'video',
    mimeType: 'video/H264',
    preferredPayloadType: 108,
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '42001f',
      'level-asymmetry-allowed': 1,
    },
  },

  // H264 Baseline (42001f) — pm=0 (Chrome PT 107 in SDP)
  {
    kind: 'video',
    mimeType: 'video/H264',
    preferredPayloadType: 110,
    clockRate: 90000,
    parameters: {
      'packetization-mode': 0,
      'profile-level-id': '42001f',
      'level-asymmetry-allowed': 1,
    },
  },
];
