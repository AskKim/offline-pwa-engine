/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * First engine suite for genericSync (audit #8: 0/17 mutants killed, no test referenced it) and
 * regression for audit #5 F-1: the same-entity comparator compared `record_rev` only within one
 * record and timestamps across records, which cycles (A>B>C>A) on mixed batches, so merge outcome
 * depended on arrival order (3,317/12,000 permutations diverged; idempotence failed 315/3,000).
 */

import { describe, expect, it } from 'vitest';
import {
  bumpGenericRecordRevision,
  compareGenericSyncOperations,
  compareSameEntityGenericSyncOperations,
  computeCollectionSetImpact,
  createGenericOutboxOperation,
  createGenericP2pDeltaMessage,
  decodeGenericP2pSignalToken,
  diffGenericEntityFieldsToOperations,
  encodeGenericP2pSignalToken,
  generateGenericId,
  isValidGenericSyncOperation,
  parseGenericP2pWirePayload,
  type GenericSyncOperation,
} from '../genericSync';

type Op = GenericSyncOperation<'record'>;

function op(partial: Partial<Op> & { op_id: string }): Op {
  return {
    entity_type: 'record',
    entity_uuid: 'e1',
    device_id: 'dev-a',
    timestamp: '2026-01-01T10:00:00.000Z',
    logical_counter: 1,
    field_name: 'name',
    new_value: 'x',
    ...partial,
  };
}

/** mulberry32, seeded so every property failure reproduces exactly. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomOp(rand: () => number, index: number): Op {
  const entities = ['e1', 'e2', 'e3'];
  const fields = ['name', 'note', '__create__', '__delete__'];
  const field = fields[Math.floor(rand() * fields.length)];
  const result = op({
    op_id: `op-${index}-${Math.floor(rand() * 4)}`,
    entity_uuid: entities[Math.floor(rand() * entities.length)],
    device_id: rand() < 0.5 ? 'dev-a' : 'dev-b',
    timestamp: `2026-01-01T${String(10 + Math.floor(rand() * 3)).padStart(2, '0')}:00:00.000Z`,
    logical_counter: Math.floor(rand() * 3),
    field_name: field,
    new_value:
      field === '__create__'
        ? { id: 'e1', name: `v${Math.floor(rand() * 5)}` }
        : `v${Math.floor(rand() * 5)}`,
  });
  // Mix rev-bearing and rev-less ops: the cycle lived in exactly that mixture.
  if (rand() < 0.75) result.record_rev = Math.floor(rand() * 4);
  return result;
}

function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** The obvious last-writer-wins apply loop a consumer writes over a sorted batch. */
function applyOps(ops: readonly Op[]): Record<string, Record<string, unknown>> {
  const state: Record<string, Record<string, unknown>> = {};
  for (const operation of [...ops].sort(compareSameEntityGenericSyncOperations)) {
    if (operation.field_name === '__create__') {
      state[operation.entity_uuid] = { ...(operation.new_value as Record<string, unknown>) };
    } else if (operation.field_name === '__delete__') {
      delete state[operation.entity_uuid];
    } else {
      if (!state[operation.entity_uuid]) state[operation.entity_uuid] = {};
      state[operation.entity_uuid][operation.field_name] = operation.new_value;
    }
  }
  return state;
}

describe('compareSameEntityGenericSyncOperations: one total order for mixed batches', () => {
  it('does not cycle on the audit #5 minimal example', () => {
    const a = op({
      op_id: 'a',
      entity_uuid: 'e1',
      record_rev: 3,
      timestamp: '2026-01-01T10:00:00.000Z',
      new_value: 'A-rev3-early',
    });
    const b = op({
      op_id: 'b',
      entity_uuid: 'e1',
      record_rev: 1,
      timestamp: '2026-01-01T12:00:00.000Z',
      new_value: 'B-rev1-late',
    });
    const c = op({
      op_id: 'c',
      entity_uuid: 'e2',
      record_rev: 1,
      timestamp: '2026-01-01T11:00:00.000Z',
    });
    // Same record: higher revision still wins over a later wall clock.
    expect(compareSameEntityGenericSyncOperations(a, b)).toBeGreaterThan(0);
    // The three pairwise answers must now agree with a single ordering.
    const sorted = [c, b, a].sort(compareSameEntityGenericSyncOperations);
    expect(sorted.map((o) => o.op_id)).toEqual(['c', 'b', 'a']);
    for (const perm of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ]) {
      expect(applyOps(perm).e1.name).toBe('A-rev3-early');
    }
  });

  it('orders by revision, then timestamp, counter, device, op id — for every pair', () => {
    const base = op({ op_id: 'm', record_rev: 2 });
    expect(
      compareSameEntityGenericSyncOperations(op({ op_id: 'z', record_rev: 3, entity_uuid: 'e9' }), base)
    ).toBeGreaterThan(0);
    // A rev-bearing op outranks a rev-less one even across records and clocks.
    expect(
      compareSameEntityGenericSyncOperations(
        op({ op_id: 'a', record_rev: 0, timestamp: '2026-01-01T09:00:00.000Z' }),
        op({ op_id: 'z', entity_uuid: 'e9', timestamp: '2026-01-01T23:00:00.000Z' })
      )
    ).toBeGreaterThan(0);
    expect(
      compareSameEntityGenericSyncOperations(
        op({ op_id: 'a', record_rev: 2, timestamp: '2026-01-01T11:00:00.000Z' }),
        base
      )
    ).toBeGreaterThan(0);
    expect(
      compareSameEntityGenericSyncOperations(op({ op_id: 'a', record_rev: 2, logical_counter: 2 }), base)
    ).toBeGreaterThan(0);
    expect(
      compareSameEntityGenericSyncOperations(
        op({ op_id: 'a', record_rev: 2, device_id: 'dev-b' }),
        base
      )
    ).toBeGreaterThan(0);
    expect(compareSameEntityGenericSyncOperations(op({ op_id: 'z', record_rev: 2 }), base)).toBeGreaterThan(0);
  });

  it('never returns 0 or NaN for distinct ops, even with identical ordering keys', () => {
    const alice = op({ op_id: 'same', record_rev: 1, new_value: 'Alice' });
    const bob = op({ op_id: 'same', record_rev: 1, new_value: 'Bob' });
    expect(compareSameEntityGenericSyncOperations(alice, bob)).toBeLessThan(0);
    expect(compareSameEntityGenericSyncOperations(bob, alice)).toBeGreaterThan(0);
    expect(compareGenericSyncOperations(alice, bob)).toBeLessThan(0);
    // Truly identical ops still compare equal.
    expect(compareSameEntityGenericSyncOperations(alice, { ...alice })).toBe(0);
    // Malformed counters/revisions from a peer cannot poison the comparator with NaN.
    const broken = op({ op_id: 'broken', logical_counter: NaN, record_rev: NaN });
    expect(Number.isNaN(compareSameEntityGenericSyncOperations(broken, alice))).toBe(false);
    expect(Number.isNaN(compareGenericSyncOperations(broken, alice))).toBe(false);
  });

  it('is antisymmetric and transitive over seeded mixed-entity triples', () => {
    const rand = rng(0x5eed1234);
    for (let i = 0; i < 20000; i++) {
      const a = randomOp(rand, i * 3);
      const b = randomOp(rand, i * 3 + 1);
      const c = randomOp(rand, i * 3 + 2);
      const ab = Math.sign(compareSameEntityGenericSyncOperations(a, b));
      const ba = Math.sign(compareSameEntityGenericSyncOperations(b, a));
      expect(ab).toBe(-ba);
      const bc = Math.sign(compareSameEntityGenericSyncOperations(b, c));
      const ac = Math.sign(compareSameEntityGenericSyncOperations(a, c));
      if (ab <= 0 && bc <= 0) expect(ac).toBeLessThanOrEqual(0);
      if (ab >= 0 && bc >= 0) expect(ac).toBeGreaterThanOrEqual(0);
    }
  });

  it('merge converges for every arrival permutation and is idempotent (seeded)', () => {
    const rand = rng(42);
    for (let set = 0; set < 600; set++) {
      const ops = Array.from({ length: 8 }, (_, i) => randomOp(rand, set * 8 + i));
      const expected = applyOps(ops);
      for (let perm = 0; perm < 6; perm++) {
        expect(applyOps(shuffled(ops, rand))).toEqual(expected);
      }
      // Applying the same batch twice (a replayed delta) changes nothing.
      expect(applyOps([...ops, ...ops])).toEqual(expected);
    }
  });
});

describe('compareGenericSyncOperations: plain timestamp order', () => {
  it('orders by timestamp, counter, device, then op id, ignoring revision', () => {
    const earlyHighRev = op({ op_id: 'z', record_rev: 99, timestamp: '2026-01-01T09:00:00.000Z' });
    const lateLowRev = op({ op_id: 'a', record_rev: 0, timestamp: '2026-01-01T10:00:00.000Z' });
    expect(compareGenericSyncOperations(earlyHighRev, lateLowRev)).toBeLessThan(0);
    expect(compareGenericSyncOperations(op({ op_id: 'a', logical_counter: 2 }), op({ op_id: 'z' }))).toBeGreaterThan(0);
    expect(compareGenericSyncOperations(op({ op_id: 'a', device_id: 'dev-b' }), op({ op_id: 'z' }))).toBeGreaterThan(0);
    expect(compareGenericSyncOperations(op({ op_id: 'b' }), op({ op_id: 'a' }))).toBeGreaterThan(0);
  });
});

describe('outbox creation, revision bump, and diff', () => {
  it('creates an operation with a floored revision only when one is supplied', () => {
    const created = createGenericOutboxOperation({
      entityType: 'record',
      entityUuid: 'e1',
      deviceId: 'dev-a',
      logicalCounter: 7,
      fieldName: 'name',
      newValue: 'Maple',
      timestamp: '2026-01-01T10:00:00.000Z',
      recordRev: 2.9,
      opId: 'fixed',
    });
    expect(created).toMatchObject({ op_id: 'fixed', record_rev: 2, logical_counter: 7 });
    const revLess = createGenericOutboxOperation({
      entityType: 'record',
      entityUuid: 'e1',
      deviceId: 'dev-a',
      logicalCounter: 8,
      fieldName: 'name',
      newValue: 'Birch',
      generateId: () => 'generated',
    });
    expect(revLess.op_id).toBe('generated');
    expect('record_rev' in revLess).toBe(false);
    expect(generateGenericId()).toBeTruthy();
    expect(generateGenericId()).not.toBe(generateGenericId());
  });

  it('bumps revisions monotonically from any previous shape', () => {
    expect(bumpGenericRecordRevision()).toBe(1);
    expect(bumpGenericRecordRevision(null)).toBe(1);
    expect(bumpGenericRecordRevision({ _rev: 4 })).toBe(5);
    expect(bumpGenericRecordRevision({ _rev: -3 })).toBe(1);
  });

  it('diffs create, one changed field, no change, and ignored fields', () => {
    let counter = 0;
    const nextCounter = () => ++counter;
    const create = diffGenericEntityFieldsToOperations({
      entityType: 'record',
      previous: undefined,
      next: { id: 'e1', name: 'Maple', _rev: 1 },
      deviceId: 'dev-a',
      nextCounter,
      timestamp: '2026-01-01T10:00:00.000Z',
      generateId: () => `id-${counter}`,
    });
    expect(create).toHaveLength(1);
    expect(create[0].field_name).toBe('__create__');
    expect(create[0].record_rev).toBe(1);

    const edit = diffGenericEntityFieldsToOperations({
      entityType: 'record',
      previous: { id: 'e1', name: 'Maple', note: 'a', _rev: 1, updatedAt: 't1' },
      next: { id: 'e1', name: 'Birch', note: 'a', _rev: 2, updatedAt: 't2' },
      deviceId: 'dev-a',
      nextCounter,
      generateId: () => `id-${counter}`,
    });
    expect(edit).toHaveLength(1);
    expect(edit[0]).toMatchObject({ field_name: 'name', new_value: 'Birch', record_rev: 2 });

    const none = diffGenericEntityFieldsToOperations({
      entityType: 'record',
      previous: { id: 'e1', name: 'Maple', secret: 1 },
      next: { id: 'e1', name: 'Maple', secret: 2 },
      deviceId: 'dev-a',
      nextCounter,
      ignoreFields: ['secret'],
    });
    expect(none).toEqual([]);
  });
});

describe('operation validation', () => {
  const schema = {
    validEntityTypes: new Set(['record'] as const),
    allowedFieldsByEntity: { record: new Set(['name', 'note']) },
  };

  it('accepts schema fields and create/delete, refuses the rest', () => {
    expect(isValidGenericSyncOperation(op({ op_id: 'a' }), schema)).toBe(true);
    expect(
      isValidGenericSyncOperation(op({ op_id: 'a', field_name: '__create__', new_value: { id: 'e1' } }), schema)
    ).toBe(true);
    expect(isValidGenericSyncOperation(op({ op_id: 'a', field_name: '__delete__', new_value: null }), schema)).toBe(true);
    expect(isValidGenericSyncOperation(op({ op_id: 'a', field_name: 'owner' }), schema)).toBe(false);
    expect(isValidGenericSyncOperation(op({ op_id: 'a', field_name: '__proto__' }), schema)).toBe(false);
    expect(isValidGenericSyncOperation({ ...op({ op_id: 'a' }), entity_type: 'other' }, schema)).toBe(false);
    expect(isValidGenericSyncOperation(null, schema)).toBe(false);
    expect(isValidGenericSyncOperation(op({ op_id: ' ' }), schema)).toBe(false);
    expect(isValidGenericSyncOperation(op({ op_id: 'a', record_rev: -1 }), schema)).toBe(false);
    expect(
      isValidGenericSyncOperation(op({ op_id: 'a', field_name: '__create__', new_value: 'nope' }), schema)
    ).toBe(false);
  });
});

describe('P2P delta, wire payload, and signal token', () => {
  const mine = op({ op_id: 'mine-1' });
  const mine2 = op({ op_id: 'mine-2' });
  const relayed = op({ op_id: 'peer-1', device_id: 'dev-b' });

  it('delta keeps own ops by default, relays on request, and slices the newest', () => {
    const delta = createGenericP2pDeltaMessage({
      deltaKind: 'delta',
      senderDeviceId: 'dev-a',
      operations: [mine, relayed, mine2],
      sentAtIso: '2026-01-01T10:00:00.000Z',
    });
    expect(delta.operations.map((o) => o.op_id)).toEqual(['mine-1', 'mine-2']);
    const withRelays = createGenericP2pDeltaMessage({
      deltaKind: 'delta',
      senderDeviceId: 'dev-a',
      operations: [mine, relayed, mine2],
      includePeerRelays: true,
      maxOperations: 2,
    });
    expect(withRelays.operations.map((o) => o.op_id)).toEqual(['peer-1', 'mine-2']);
  });

  it('wire payload parses deltas and acks and refuses foreign kinds and oversize batches', () => {
    const schema = {
      validEntityTypes: new Set(['record'] as const),
      allowedFieldsByEntity: { record: new Set(['name']) },
    };
    const validate = (candidate: unknown): candidate is Op =>
      isValidGenericSyncOperation(candidate, schema);
    const parsed = parseGenericP2pWirePayload(
      JSON.stringify({ kind: 'delta', senderDeviceId: 'dev-b', operations: [mine] }),
      { ackKind: 'ack', deltaKinds: ['delta'], validateOperation: validate }
    );
    expect(parsed).toMatchObject({ messageKind: 'delta', senderDeviceId: 'dev-b' });
    expect(parsed.operations).toHaveLength(1);
    const ack = parseGenericP2pWirePayload(JSON.stringify({ kind: 'ack', senderDeviceId: 'dev-b' }), {
      ackKind: 'ack',
      validateOperation: validate,
    });
    expect(ack.messageKind).toBe('ack');
    expect(() =>
      parseGenericP2pWirePayload(JSON.stringify({ kind: 'other', operations: [] }), {
        ackKind: 'ack',
        deltaKinds: ['delta'],
        validateOperation: validate,
      })
    ).toThrow(/not a valid/);
    expect(() =>
      parseGenericP2pWirePayload(JSON.stringify({ kind: 'delta', operations: [mine, mine2] }), {
        ackKind: 'ack',
        maxOperations: 1,
        validateOperation: validate,
      })
    ).toThrow(/safety limit/);
  });

  it('signal tokens round-trip and refuse garbage', () => {
    const token = encodeGenericP2pSignalToken({
      v: 1,
      type: 'offer',
      deviceId: 'dev-a',
      sdp: 'v=0 ünïcode',
      createdAtIso: '2026-01-01T10:00:00.000Z',
    });
    expect(token.startsWith('LAN-P2P1:')).toBe(true);
    expect(decodeGenericP2pSignalToken(token)).toMatchObject({ type: 'offer', sdp: 'v=0 ünïcode' });
    expect(() => decodeGenericP2pSignalToken('')).toThrow(/Paste/);
    expect(() => decodeGenericP2pSignalToken('LAN-P2P1:not-base64!!')).toThrow(/Invalid/);
    expect(() => decodeGenericP2pSignalToken('{"v":2}')).toThrow(/Invalid/);
  });
});

describe('computeCollectionSetImpact', () => {
  it('counts new, matched, and current-only ids, deduplicated', () => {
    expect(computeCollectionSetImpact(['a', 'b', 'b', 'c'], ['b', 'c', 'd'])).toEqual({
      incomingCount: 3,
      currentCount: 3,
      netDelta: 0,
      currentOnlyCount: 1,
      newIncomingCount: 1,
      matchedExistingCount: 2,
    });
    expect(computeCollectionSetImpact([], ['x'])).toMatchObject({ netDelta: -1, currentOnlyCount: 1 });
  });
});
