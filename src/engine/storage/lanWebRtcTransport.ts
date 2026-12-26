/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Sends records directly between two devices on the same network, with no server in between.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Serverless LAN WebRTC DataChannel Transport
 * (`@engine/storage/lanWebRtcTransport.ts`).
 *
 * Manages local-only ICE gathering (`iceServers: []`), chunk framing/reassembly,
 * and reliable ordered message delivery without cloud servers or signaling relays.
 */

import { randomHexToken } from '../primitives/randomToken';

export type GenericLanP2pSessionState =
  | 'idle'
  | 'creating_offer'
  | 'awaiting_answer'
  | 'creating_answer'
  | 'connecting'
  | 'connected'
  | 'closed'
  | 'error';

export interface GenericLanSignalEnvelope {
  v: 1;
  type: 'offer' | 'answer';
  deviceId: string;
  sdp: string;
  createdAtIso: string;
}

export interface GenericLanWebRtcSessionOptions<TMessage> {
  deviceId: string;
  dataChannelLabel?: string;
  chunkKind?: string;
  signalPrefixLabel?: string;
  iceGatherTimeoutMs?: number;
  chunkSizeChars?: number;
  encodeSignal: (envelope: GenericLanSignalEnvelope) => string;
  decodeSignal: (token: string) => GenericLanSignalEnvelope;
  getNowIso?: () => string;
  onTextMessage: (rawText: string) => void;
  serializeMessage?: (message: TMessage) => string;
  onStateChange?: (state: GenericLanP2pSessionState, detail?: string) => void;
  onError?: (message: string) => void;
}

export interface GenericLanWebRtcController<TMessage> {
  getState: () => GenericLanP2pSessionState;
  createOfferToken: () => Promise<string>;
  acceptOfferAndCreateAnswerToken: (offerToken: string) => Promise<string>;
  completeHandshakeWithAnswer: (answerToken: string) => Promise<void>;
  sendMessage: (message: TMessage) => void;
  close: () => void;
}

interface ChunkFrame {
  kind: string;
  transferId: string;
  index: number;
  total: number;
  data: string;
}

/** Incomplete transfers kept at once; the oldest is evicted when a new one arrives. */
const MAX_INCOMPLETE_CHUNK_TRANSFERS = 16;
/** Incomplete transfers older than this are dropped before a new frame is accepted. */
const INCOMPLETE_CHUNK_TTL_MS = 60_000;
/** Largest chunk frame accepted; the sender default is 16,384 chars. */
const MAX_CHUNK_DATA_CHARS = 262_144;
/** Largest reassembled message: 2,048 chunks at the sender default size. */
const MAX_TRANSFER_CHARS = 2048 * 16_384;
const MAX_CHUNK_TOTAL = 2048;

export function supportsLanWebRtcP2p(): boolean {
  return typeof RTCPeerConnection !== 'undefined';
}

function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs: number,
  signalClosed: () => boolean
): Promise<void> {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };

    const onStateChange = () => {
      if (signalClosed() || pc.iceGatheringState === 'complete') {
        finish();
      }
    };

    const onCandidate = (ev: RTCPeerConnectionIceEvent) => {
      if (signalClosed() || ev.candidate === null) {
        finish();
      }
    };

    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onCandidate);
    timer = setTimeout(finish, timeoutMs);
  });
}

export function createGenericLanWebRtcSession<TMessage = unknown>(
  options: GenericLanWebRtcSessionOptions<TMessage>
): GenericLanWebRtcController<TMessage> {
  const channelLabel = options.dataChannelLabel || 'engine-lan-sync';
  const chunkKind = options.chunkKind || 'engine-lan-chunk-v1';
  const signalPrefixLabel = options.signalPrefixLabel || 'LAN1:...';
  const iceGatherTimeoutMs = Number.isFinite(options.iceGatherTimeoutMs)
    ? Math.min(30_000, Math.max(0, options.iceGatherTimeoutMs as number))
    : 2200;
  const chunkSizeChars = Number.isFinite(options.chunkSizeChars)
    ? Math.min(MAX_CHUNK_DATA_CHARS, Math.max(1, Math.floor(options.chunkSizeChars as number)))
    : 16384;
  let transferSeq = 0;

  let state: GenericLanP2pSessionState = 'idle';
  let pc: RTCPeerConnection | null = null;
  let dc: RTCDataChannel | null = null;
  let closed = false;
  const incomingChunkMap = new Map<
    string,
    { parts: string[]; received: number; total: number; updatedAt: number; chars: number }
  >();

  const setState = (next: GenericLanP2pSessionState, detail?: string) => {
    if (closed && next !== 'closed') return;
    state = next;
    options.onStateChange?.(next, detail);
  };

  const fail = (msg: string) => {
    setState('error', msg);
    options.onError?.(msg);
  };

  const attachDataChannel = (channel: RTCDataChannel) => {
    dc = channel;
    channel.onopen = () => {
      setState('connected', `Peer link open (${channel.label})`);
    };
    channel.onclose = () => {
      if (!closed) {
        setState('closed', 'Peer disconnected');
      }
    };
    channel.onerror = () => {
      if (!closed) {
        fail('WebRTC DataChannel transport error.');
      }
    };
    channel.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return;
      const text = ev.data;
      if (text.includes(`"${chunkKind}"`)) {
        try {
          const frame = JSON.parse(text) as Partial<ChunkFrame>;
          if (
            frame.kind === chunkKind &&
            typeof frame.transferId === 'string' &&
            typeof frame.index === 'number' &&
            typeof frame.total === 'number' &&
            typeof frame.data === 'string' &&
            Number.isInteger(frame.index) &&
            Number.isInteger(frame.total) &&
            frame.total > 0 &&
            frame.total <= MAX_CHUNK_TOTAL &&
            frame.index >= 0 &&
            frame.index < frame.total &&
            frame.transferId.length > 0 &&
            frame.transferId.length <= 128 &&
            frame.data.length <= MAX_CHUNK_DATA_CHARS
          ) {
            const now = Date.now();
            for (const [id, existing] of incomingChunkMap) {
              if (now - existing.updatedAt >= INCOMPLETE_CHUNK_TTL_MS) {
                incomingChunkMap.delete(id);
              }
            }
            let bucket = incomingChunkMap.get(frame.transferId);
            if (!bucket) {
              while (incomingChunkMap.size >= MAX_INCOMPLETE_CHUNK_TRANSFERS) {
                const oldest = incomingChunkMap.keys().next().value;
                if (oldest === undefined) break;
                incomingChunkMap.delete(oldest);
              }
              bucket = {
                parts: new Array<string>(frame.total),
                received: 0,
                total: frame.total,
                updatedAt: now,
                chars: 0,
              };
              incomingChunkMap.set(frame.transferId, bucket);
            }
            // A frame that disagrees about the transfer shape, repeats an
            // index with different bytes, or pushes the transfer past its
            // size bound poisons the bucket: drop it whole rather than
            // splicing two messages into one (Helium 6.10).
            if (
              frame.total !== bucket.total ||
              (bucket.parts[frame.index] !== undefined &&
                bucket.parts[frame.index] !== frame.data) ||
              bucket.chars + (bucket.parts[frame.index] === undefined ? frame.data.length : 0) >
                MAX_TRANSFER_CHARS
            ) {
              incomingChunkMap.delete(frame.transferId);
              return;
            }
            bucket.updatedAt = now;
            if (bucket.parts[frame.index] === undefined) {
              bucket.parts[frame.index] = frame.data;
              bucket.received += 1;
              bucket.chars += frame.data.length;
            }
            if (bucket.received === bucket.total) {
              incomingChunkMap.delete(frame.transferId);
              options.onTextMessage(bucket.parts.join(''));
            }
            return;
          }
          // It claims to be a chunk frame but breaks the bounds: drop it.
          // Handing the raw frame to the app would let an oversized or
          // malformed transfer in through the normal-message door.
          if (frame.kind === chunkKind) return;
        } catch {
          // Not JSON at all: hand the raw text to the normal handler instead of dropping the message
        }
      }
      options.onTextMessage(text);
    };
  };

  const ensurePeerConnection = () => {
    if (!supportsLanWebRtcP2p()) {
      throw new Error(
        'WebRTC DataChannel is not supported in this browser. Use LAN Folder Sync or Delta JSON instead.'
      );
    }
    if (pc) {
      try {
        pc.close();
      } catch {
        // Ignore cleanup error
      }
    }
    closed = false;
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.onconnectionstatechange = () => {
      if (!pc || closed) return;
      if (pc.connectionState === 'connected') {
        if (dc?.readyState === 'open') {
          setState('connected');
        }
      } else if (pc.connectionState === 'failed') {
        fail('LAN peer connection failed. Verify both devices are on the same Wi-Fi/LAN.');
      } else if (pc.connectionState === 'closed') {
        setState('closed');
      }
    };
    pc.ondatachannel = (ev) => {
      attachDataChannel(ev.channel);
    };
    return pc;
  };

  const currentIso = () => (options.getNowIso ? options.getNowIso() : new Date().toISOString());

  return {
    getState: () => state,

    createOfferToken: async () => {
      const conn = ensurePeerConnection();
      setState('creating_offer');
      const channel = conn.createDataChannel(channelLabel, { ordered: true });
      attachDataChannel(channel);

      const offer = await conn.createOffer();
      await conn.setLocalDescription(offer);
      await waitForIceGathering(conn, iceGatherTimeoutMs, () => closed);

      const localSdp = conn.localDescription?.sdp || offer.sdp || '';
      if (!localSdp) {
        throw new Error('Failed to generate local WebRTC offer SDP.');
      }
      setState('awaiting_answer');
      return options.encodeSignal({
        v: 1,
        type: 'offer',
        deviceId: options.deviceId,
        sdp: localSdp,
        createdAtIso: currentIso(),
      });
    },

    acceptOfferAndCreateAnswerToken: async (offerToken: string) => {
      const env = options.decodeSignal(offerToken);
      if (env.type !== 'offer') {
        throw new Error(
          `Expected a peer Offer code (\`${signalPrefixLabel}\`) from the initiating device.`
        );
      }
      const conn = ensurePeerConnection();
      setState('creating_answer');
      await conn.setRemoteDescription({ type: 'offer', sdp: env.sdp });
      const answer = await conn.createAnswer();
      await conn.setLocalDescription(answer);
      await waitForIceGathering(conn, iceGatherTimeoutMs, () => closed);

      const localSdp = conn.localDescription?.sdp || answer.sdp || '';
      if (!localSdp) {
        throw new Error('Failed to generate local WebRTC answer SDP.');
      }
      setState('connecting', `Connecting to ${env.deviceId}...`);
      return options.encodeSignal({
        v: 1,
        type: 'answer',
        deviceId: options.deviceId,
        sdp: localSdp,
        createdAtIso: currentIso(),
      });
    },

    completeHandshakeWithAnswer: async (answerToken: string) => {
      if (!pc) {
        throw new Error('Create a LAN Offer code first before applying a peer Answer code.');
      }
      const env = options.decodeSignal(answerToken);
      if (env.type !== 'answer') {
        throw new Error(
          `Expected a peer Answer code (\`${signalPrefixLabel}\`) from the joining device.`
        );
      }
      setState('connecting', `Connecting to ${env.deviceId}...`);
      await pc.setRemoteDescription({ type: 'answer', sdp: env.sdp });
    },

    sendMessage: (message: TMessage) => {
      if (!dc || dc.readyState !== 'open') {
        throw new Error('LAN DataChannel is not open yet. Complete pairing first.');
      }
      const serialized = options.serializeMessage
        ? options.serializeMessage(message)
        : JSON.stringify(message);
      if (serialized.length <= chunkSizeChars) {
        dc.send(serialized);
        return;
      }
      const total = Math.ceil(serialized.length / chunkSizeChars);
      if (total > MAX_CHUNK_TOTAL || serialized.length > MAX_TRANSFER_CHARS) {
        throw new Error(
          `Message is too large for LAN transfer (${serialized.length.toLocaleString('en-US')} characters; limit ${MAX_TRANSFER_CHARS.toLocaleString('en-US')}). Split it or use a file export.`
        );
      }
      // Monotonic sequence + random token: Date.now() alone collides for two multi-chunk sends
      // inside the same millisecond, and the token separates two tabs or reloads of one device.
      transferSeq += 1;
      const rand = randomHexToken(8);
      const transferId = `${options.deviceId}-${Date.now().toString(36)}-${transferSeq.toString(36)}-${rand}`;
      for (let i = 0; i < total; i++) {
        const chunk: ChunkFrame = {
          kind: chunkKind,
          transferId,
          index: i,
          total,
          data: serialized.slice(i * chunkSizeChars, (i + 1) * chunkSizeChars),
        };
        dc.send(JSON.stringify(chunk));
      }
    },

    close: () => {
      closed = true;
      incomingChunkMap.clear();
      if (dc) {
        try {
          dc.onopen = null;
          dc.onclose = null;
          dc.onerror = null;
          dc.onmessage = null;
          dc.close();
        } catch {
          // Ignore close error
        }
        dc = null;
      }
      if (pc) {
        try {
          pc.onconnectionstatechange = null;
          pc.ondatachannel = null;
          pc.close();
        } catch {
          // Ignore close error
        }
        pc = null;
      }
      state = 'closed';
      options.onStateChange?.('closed');
    },
  };
}
