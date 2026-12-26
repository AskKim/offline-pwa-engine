/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Batch 12: Helium 6.10 engine half — transferId collision, total mismatch,
 * per-chunk/per-transfer bounds.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGenericLanWebRtcSession } from '../lanWebRtcTransport';

class FakeChannel {
  label = 'x';
  readyState = 'open';
  onopen: unknown = null;
  onclose: unknown = null;
  onerror: unknown = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  sent: string[] = [];
  send(s: string) { this.sent.push(s); }
  close() {}
}
class FakePc {
  static last: FakePc;
  channel = new FakeChannel();
  iceGatheringState = 'complete';
  localDescription = { sdp: 'sdp' };
  connectionState = 'connected';
  onconnectionstatechange: unknown = null;
  ondatachannel: unknown = null;
  constructor() { FakePc.last = this; }
  createDataChannel() { return this.channel; }
  async createOffer() { return { sdp: 'sdp' }; }
  async setLocalDescription() {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function session(onText = vi.fn()) {
  vi.stubGlobal('RTCPeerConnection', FakePc);
  const s = createGenericLanWebRtcSession({
    deviceId: 'dev',
    chunkSizeChars: 4,
    encodeSignal: () => 'tok',
    decodeSignal: () => ({ v: 1, type: 'offer', deviceId: 'p', sdp: 's', createdAtIso: '' }),
    onTextMessage: onText,
  });
  await s.createOfferToken();
  return { s, ch: FakePc.last.channel, onText };
}
const frame = (transferId: string, index: number, total: number, data: string) =>
  JSON.stringify({ kind: 'engine-lan-chunk-v1', transferId, index, total, data });

describe('batch12 webrtc bounds', () => {
  it('same-millisecond multi-chunk sends get distinct transferIds', async () => {
    const { s, ch } = await session();
    s.sendMessage('abcdefghij');
    s.sendMessage('klmnopqrst');
    const ids = ch.sent.map((m) => JSON.parse(m).transferId);
    expect(new Set(ids).size).toBe(2);
  });
  it('two sessions in the same millisecond get distinct transferIds', async () => {
    let tick = 0;
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        for (let i = 0; i < bytes.length; i += 1) {
          tick = (tick + 31) & 0xff;
          bytes[i] = tick;
        }
        return bytes;
      },
    });
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    const first = await session();
    first.s.sendMessage('abcdefghij');
    const second = await session();
    second.s.sendMessage('abcdefghij');

    const idA = JSON.parse(first.ch.sent[0]).transferId;
    const idB = JSON.parse(second.ch.sent[0]).transferId;
    expect(idA).toMatch(/^dev-/);
    expect(idA).not.toBe(idB);
  });

  it('total mismatch and oversized chunk do not deliver a spliced message', async () => {
    const onText = vi.fn();
    const { ch } = await session(onText);
    ch.onmessage?.({ data: frame('t1', 0, 2, 'aaaa') });
    ch.onmessage?.({ data: frame('t1', 1, 3, 'bbbb') }); // mismatched total
    expect(onText).not.toHaveBeenCalled();
    ch.onmessage?.({ data: frame('t2', 0, 1, 'x'.repeat(300_000)) }); // oversized chunk
    expect(onText).not.toHaveBeenCalledWith('x'.repeat(300_000));
    // A well-formed transfer still lands.
    ch.onmessage?.({ data: frame('t3', 0, 2, 'ab') });
    ch.onmessage?.({ data: frame('t3', 1, 2, 'cd') });
    expect(onText).toHaveBeenCalledWith('abcd');
  });
  it('send refuses a message the peer would refuse (total cap)', async () => {
    const { s } = await session();
    expect(() => s.sendMessage('x'.repeat(4 * 2048 + 1))).toThrow(/too large|limit/i);
  });
});
