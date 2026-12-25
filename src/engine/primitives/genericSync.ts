/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The offline sync maths: queues of unsent changes, conflict ordering, and comparing two sets of records.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure Content-Agnostic Outbox Sync, Conflict Ordering, P2P Wire Framing & Set Diff Primitives
 * (`@engine/primitives/genericSync.ts`).
 *
 * Zero DOM, zero Node built-ins, zero domain terminology.
 */

import {
  base64ToBytesPure as base64ToBytes,
  bytesToBase64Pure as bytesToBase64,
  bytesToUtf8String,
  utf8StringToBytes,
} from '../binaryEncoding';
import { randomHexToken } from './randomToken';
import { isSafeObjectKey } from './sanitization';

export interface GenericSyncOperation<TEntityType extends string = string> {
  op_id: string;
  entity_type: TEntityType;
  entity_uuid: string;
  device_id: string;
  timestamp: string;
  logical_counter: number;
  record_rev?: number;
  field_name: string;
  new_value: unknown;
}

export interface GenericSyncSchema<TEntityType extends string = string> {
  validEntityTypes: ReadonlySet<TEntityType>;
  allowedFieldsByEntity: Record<TEntityType, ReadonlySet<string>>;
}

export function generateGenericId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // The fallback is the CSPRNG token helper, not `Math.random`: an outbox id decides which queued
  // operation wins a replay, so it should not be predictable from the id beside it.
  return `op-${Date.now().toString(16)}-${randomHexToken(8)}`;
}

function nowIsoUtcGeneric(): string {
  return new Date().toISOString();
}

export function createGenericOutboxOperation<TEntityType extends string = string>(params: {
  entityType: TEntityType;
  entityUuid: string;
  deviceId: string;
  logicalCounter: number;
  fieldName: string;
  newValue: unknown;
  timestamp?: string;
  recordRev?: number;
  opId?: string;
  generateId?: () => string;
}): GenericSyncOperation<TEntityType> {
  const op: GenericSyncOperation<TEntityType> = {
    op_id: params.opId || (params.generateId ? params.generateId() : generateGenericId()),
    entity_type: params.entityType,
    entity_uuid: params.entityUuid,
    device_id: params.deviceId,
    timestamp: params.timestamp || nowIsoUtcGeneric(),
    logical_counter: params.logicalCounter,
    field_name: params.fieldName,
    new_value: params.newValue,
  };
  if (
    typeof params.recordRev === 'number' &&
    Number.isFinite(params.recordRev) &&
    params.recordRev >= 0
  ) {
    op.record_rev = Math.floor(params.recordRev);
  }
  return op;
}

/**
 * Deterministic ordering of operations across multiple offline devices, by wall-clock timestamp
 * first. This is the plain chronological order; it deliberately ignores `record_rev`, so it must
 * not be used to pick a merge winner when device clocks can skew — use
 * `compareSameEntityGenericSyncOperations` for that, including on mixed-record batches.
 *
 * The key is one lexicographic tuple — (timestamp, logical_counter, device_id, op_id,
 * record_rev, entity, field, value) — so the order is total: two operations compare equal only
 * when every key matches, never merely because their ordering keys collide while their values
 * differ (which would let arrival order decide). Malformed counters/revisions from a peer sort
 * as older than any valid one instead of poisoning the comparison with NaN.
 */
export function compareGenericSyncOperations<TEntityType extends string = string>(
  a: GenericSyncOperation<TEntityType>,
  b: GenericSyncOperation<TEntityType>
): number {
  return compareOperationKeys(a, b, false);
}

/**
 * Merge ordering: the deterministic total order a batch of operations is sorted by before
 * last-writer-wins application. Safe — and intended — for batches mixing many records, despite
 * the historical name.
 *
 * The key is one lexicographic tuple for every pair, whatever records they target:
 * (record_rev, timestamp, logical_counter, device_id, op_id, entity, field, value).
 * A higher monotonic `record_rev` therefore always wins over a later wall clock, for the same
 * record and across records alike, and a revision-bearing operation outranks a rev-less one
 * (revisions only exist on operations written after the record-revision feature, so a rev-less
 * operation is older by construction).
 *
 * One key, not two: comparing revisions only within a record and timestamps across records is
 * not a total order — it cycles (A rev 3 early > B rev 1 late by revision, B > C by timestamp,
 * C > A by timestamp) — and a cycling comparator makes the merge outcome depend on arrival
 * order, so two devices holding the same operations converge on different winners. Cross-record
 * relative order carries no merge meaning of its own; what matters is that every device derives
 * the same one. Sorting any permutation of the same operation set with this comparator yields
 * the same sequence, so applying the batch is commutative and replaying it is idempotent.
 */
export function compareSameEntityGenericSyncOperations<TEntityType extends string = string>(
  a: GenericSyncOperation<TEntityType>,
  b: GenericSyncOperation<TEntityType>
): number {
  return compareOperationKeys(a, b, true);
}

function compareOperationKeys<TEntityType extends string>(
  a: GenericSyncOperation<TEntityType>,
  b: GenericSyncOperation<TEntityType>,
  revisionFirst: boolean
): number {
  if (revisionFirst) {
    const byRevision = compareNumbers(revisionKey(a.record_rev), revisionKey(b.record_rev));
    if (byRevision !== 0) return byRevision;
  }
  const byTimestamp = compareStrings(String(a.timestamp ?? ''), String(b.timestamp ?? ''));
  if (byTimestamp !== 0) return byTimestamp;
  const byCounter = compareNumbers(counterKey(a.logical_counter), counterKey(b.logical_counter));
  if (byCounter !== 0) return byCounter;
  const byDevice = compareStrings(String(a.device_id ?? ''), String(b.device_id ?? ''));
  if (byDevice !== 0) return byDevice;
  const byOpId = compareStrings(String(a.op_id ?? ''), String(b.op_id ?? ''));
  if (byOpId !== 0) return byOpId;
  if (!revisionFirst) {
    const byRevision = compareNumbers(revisionKey(a.record_rev), revisionKey(b.record_rev));
    if (byRevision !== 0) return byRevision;
  }
  // Final tiebreaks: identical ordering keys must not leave the winner to arrival order. A
  // replayed-but-edited operation (same op_id, different value) is ordered by its content, the
  // same way on every device.
  const byEntityType = compareStrings(String(a.entity_type ?? ''), String(b.entity_type ?? ''));
  if (byEntityType !== 0) return byEntityType;
  const byEntityUuid = compareStrings(String(a.entity_uuid ?? ''), String(b.entity_uuid ?? ''));
  if (byEntityUuid !== 0) return byEntityUuid;
  const byField = compareStrings(String(a.field_name ?? ''), String(b.field_name ?? ''));
  if (byField !== 0) return byField;
  return compareStrings(stableValueKey(a.new_value), stableValueKey(b.new_value));
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function revisionKey(rev: unknown): number {
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : Number.NEGATIVE_INFINITY;
}

function counterKey(counter: unknown): number {
  return typeof counter === 'number' && Number.isFinite(counter)
    ? counter
    : Number.NEGATIVE_INFINITY;
}

/**
 * Deterministic, type-tagged serialization of an operation value for the final tiebreak.
 * Object keys are sorted by code unit (never locale), so the key is identical on every device.
 */
function stableValueKey(value: unknown): string {
  return stableValueKeyInner(value, new Set());
}

function stableValueKeyInner(value: unknown, seen: Set<object>): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'number') return `number:${Object.is(value, -0) ? '-0' : String(value)}`;
  if (typeof value === 'string') return `string:${JSON.stringify(value)}`;
  if (typeof value === 'boolean') return `boolean:${String(value)}`;
  if (typeof value === 'bigint') return `bigint:${String(value)}`;
  if (typeof value !== 'object') return `${typeof value}:${String(value)}`;
  if (value instanceof Date) return `date:${String(value.getTime())}`;
  if (seen.has(value)) return 'circular';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `array:[${value.map((item) => stableValueKeyInner(item, seen)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareStrings);
    return `object:{${keys
      .map((key) => `${JSON.stringify(key)}:${stableValueKeyInner(record[key], seen)}`)
      .join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Returns the next monotonic `_rev` integer for a mutated record.
 */
export function bumpGenericRecordRevision(previous?: { _rev?: number } | null): number {
  const prevRev =
    previous &&
    typeof previous._rev === 'number' &&
    Number.isFinite(previous._rev) &&
    previous._rev >= 0
      ? Math.floor(previous._rev)
      : 0;
  return prevRev + 1;
}

/**
 * Computes field-level operations between two versions of any keyed record.
 */
export function diffGenericEntityFieldsToOperations<
  TEntityType extends string,
  T extends { id: string; _rev?: number },
>(params: {
  entityType: TEntityType;
  previous: T | undefined;
  next: T;
  deviceId: string;
  nextCounter: () => number;
  ignoreFields?: string[];
  timestamp?: string;
  recordRev?: number;
  generateId?: () => string;
}): GenericSyncOperation<TEntityType>[] {
  const ops: GenericSyncOperation<TEntityType>[] = [];
  const ignore = new Set(['updatedAt', 'createdAt', '_rev', ...(params.ignoreFields || [])]);
  const ts = params.timestamp || nowIsoUtcGeneric();
  const explicitRev =
    typeof params.recordRev === 'number' && Number.isFinite(params.recordRev)
      ? Math.floor(params.recordRev)
      : typeof params.next._rev === 'number' && Number.isFinite(params.next._rev)
      ? Math.floor(params.next._rev)
      : bumpGenericRecordRevision(params.previous);

  if (!params.previous) {
    ops.push(
      createGenericOutboxOperation({
        entityType: params.entityType,
        entityUuid: params.next.id,
        deviceId: params.deviceId,
        logicalCounter: params.nextCounter(),
        fieldName: '__create__',
        newValue: params.next,
        timestamp: ts,
        recordRev: explicitRev,
        generateId: params.generateId,
      })
    );
    return ops;
  }

  const keys = new Set([
    ...Object.keys(params.previous as Record<string, unknown>),
    ...Object.keys(params.next as Record<string, unknown>),
  ]);

  for (const key of keys) {
    if (ignore.has(key)) continue;
    const prevVal = (params.previous as Record<string, unknown>)[key];
    const nextVal = (params.next as Record<string, unknown>)[key];
    if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
      ops.push(
        createGenericOutboxOperation({
          entityType: params.entityType,
          entityUuid: params.next.id,
          deviceId: params.deviceId,
          logicalCounter: params.nextCounter(),
          fieldName: key,
          newValue: nextVal,
          timestamp: ts,
          recordRev: explicitRev,
          generateId: params.generateId,
        })
      );
    }
  }
  return ops;
}

/**
 * Validates any incoming sync operation against a caller-supplied entity/field schema.
 */
export function isValidGenericSyncOperation<TEntityType extends string>(
  op: unknown,
  schema: GenericSyncSchema<TEntityType>
): op is GenericSyncOperation<TEntityType> {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
  const candidate = op as Record<string, unknown>;
  if (typeof candidate.op_id !== 'string' || !candidate.op_id.trim()) return false;
  if (
    typeof candidate.entity_type !== 'string' ||
    !schema.validEntityTypes.has(candidate.entity_type as TEntityType)
  ) {
    return false;
  }
  if (typeof candidate.entity_uuid !== 'string' || !candidate.entity_uuid.trim()) return false;
  if (typeof candidate.device_id !== 'string' || !candidate.device_id.trim()) return false;
  if (typeof candidate.timestamp !== 'string' || !candidate.timestamp.trim()) return false;
  if (typeof candidate.logical_counter !== 'number' || !Number.isFinite(candidate.logical_counter)) {
    return false;
  }
  if (
    candidate.record_rev !== undefined &&
    (typeof candidate.record_rev !== 'number' ||
      !Number.isFinite(candidate.record_rev) ||
      candidate.record_rev < 0)
  ) {
    return false;
  }
  const field = candidate.field_name;
  if (typeof field !== 'string' || !isSafeObjectKey(field)) return false;
  if (field === '__create__' || field === '__delete__') {
    if (field === '__create__') {
      if (
        !candidate.new_value ||
        typeof candidate.new_value !== 'object' ||
        Array.isArray(candidate.new_value)
      ) {
        return false;
      }
    }
    return true;
  }
  const allowedFields = schema.allowedFieldsByEntity[candidate.entity_type as TEntityType];
  return Boolean(allowedFields && allowedFields.has(field));
}

export interface GenericP2pSignalEnvelope {
  v: 1;
  type: 'offer' | 'answer';
  deviceId: string;
  sdp: string;
  createdAtIso: string;
}

export interface GenericP2pWireConfig<
  TDeltaKind extends string = string,
  TAckKind extends string = string,
> {
  deltaKind: TDeltaKind;
  ackKind: TAckKind;
  signalPrefix: string;
  maxOperations?: number;
  invalidPayloadMessage?: string;
}

export type GenericP2pDeltaMessage<
  TEntityType extends string = string,
  TDeltaKind extends string = string,
> = {
  kind: TDeltaKind;
  senderDeviceId: string;
  sentAtIso: string;
  operations: GenericSyncOperation<TEntityType>[];
};

export function createGenericP2pDeltaMessage<
  TEntityType extends string,
  TDeltaKind extends string,
>(params: {
  deltaKind: TDeltaKind;
  senderDeviceId: string;
  operations: GenericSyncOperation<TEntityType>[];
  includePeerRelays?: boolean;
  sentAtIso?: string;
  maxOperations?: number;
}): GenericP2pDeltaMessage<TEntityType, TDeltaKind> {
  const maxOps = params.maxOperations ?? 100_000;
  const filtered = params.includePeerRelays
    ? params.operations
    : params.operations.filter((op) => op.device_id === params.senderDeviceId);

  return {
    kind: params.deltaKind,
    senderDeviceId: params.senderDeviceId,
    sentAtIso: params.sentAtIso || nowIsoUtcGeneric(),
    operations: filtered.slice(-maxOps),
  };
}

export function parseGenericP2pWirePayload<
  TOperation,
  TAck extends Record<string, unknown> = Record<string, unknown>,
>(
  rawText: string,
  options: {
    ackKind: string;
    /** Delta kinds this caller speaks; a payload whose `kind` is any other string is refused. */
    deltaKinds?: readonly string[];
    maxOperations?: number;
    validateOperation: (op: unknown) => op is TOperation;
    invalidPayloadMessage?: string;
  }
): {
  messageKind: 'delta' | 'ack';
  senderDeviceId: string;
  operations: TOperation[];
  ack?: TAck;
} {
  const maxOps = options.maxOperations ?? 100_000;
  const parsed = JSON.parse(rawText) as Record<string, unknown> | unknown[];
  if (
    parsed &&
    !Array.isArray(parsed) &&
    typeof parsed.kind === 'string' &&
    parsed.kind !== options.ackKind &&
    options.deltaKinds &&
    options.deltaKinds.length > 0 &&
    !options.deltaKinds.includes(parsed.kind)
  ) {
    throw new Error(
      options.invalidPayloadMessage || 'Payload is not a valid P2P or delta outbox message.'
    );
  }
  if (parsed && !Array.isArray(parsed) && parsed.kind === options.ackKind) {
    return {
      messageKind: 'ack',
      senderDeviceId: String(parsed.senderDeviceId || 'peer'),
      operations: [],
      ack: parsed as TAck,
    };
  }

  let rawOps: unknown[] | null = null;
  let senderDeviceId = 'peer';

  if (Array.isArray(parsed)) {
    rawOps = parsed;
  } else if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.operations)) {
      rawOps = parsed.operations;
    }
    if (typeof parsed.senderDeviceId === 'string' && parsed.senderDeviceId.trim()) {
      senderDeviceId = parsed.senderDeviceId.trim();
    } else if (typeof parsed.device_id === 'string' && parsed.device_id.trim()) {
      senderDeviceId = parsed.device_id.trim();
    }
  }

  if (!rawOps) {
    throw new Error(
      options.invalidPayloadMessage || 'Payload is not a valid P2P or delta outbox message.'
    );
  }
  if (rawOps.length > maxOps) {
    throw new Error(
      `Peer payload contains ${rawOps.length.toLocaleString('en-US')} operations, exceeding the ${maxOps.toLocaleString('en-US')} safety limit.`
    );
  }

  const validOps = rawOps.filter((op): op is TOperation => options.validateOperation(op));
  return {
    messageKind: 'delta',
    senderDeviceId,
    operations: validOps,
  };
}

export function encodeGenericP2pSignalToken(
  envelope: GenericP2pSignalEnvelope,
  signalPrefix = 'LAN-P2P1:'
): string {
  const bytes = utf8StringToBytes(JSON.stringify(envelope));
  return `${signalPrefix}${bytesToBase64(bytes)}`;
}

export function decodeGenericP2pSignalToken(
  rawToken: string,
  signalPrefix = 'LAN-P2P1:'
): GenericP2pSignalEnvelope {
  const clean = rawToken.trim();
  if (!clean) {
    throw new Error('Paste a peer connection code first.');
  }
  const prefixLabel = signalPrefix ? signalPrefix.replace(/:$/, '') : 'P2P';
  const invalidCodeMessage = `Invalid LAN P2P pairing code. Copy the full ${prefixLabel} token from your peer device.`;
  let jsonStr = clean;
  if (signalPrefix && clean.startsWith(signalPrefix)) {
    try {
      const b64 = clean.slice(signalPrefix.length).trim();
      const bytes = base64ToBytes(b64);
      jsonStr = bytesToUtf8String(bytes);
    } catch {
      throw new Error(invalidCodeMessage);
    }
  }
  let parsed: Partial<GenericP2pSignalEnvelope>;
  try {
    parsed = JSON.parse(jsonStr) as Partial<GenericP2pSignalEnvelope>;
  } catch {
    throw new Error(invalidCodeMessage);
  }
  if (
    !parsed ||
    parsed.v !== 1 ||
    (parsed.type !== 'offer' && parsed.type !== 'answer') ||
    typeof parsed.sdp !== 'string' ||
    !parsed.sdp.trim()
  ) {
    throw new Error(invalidCodeMessage);
  }
  return {
    v: 1,
    type: parsed.type,
    deviceId:
      typeof parsed.deviceId === 'string' && parsed.deviceId.trim()
        ? parsed.deviceId.trim()
        : 'peer',
    sdp: parsed.sdp,
    createdAtIso: typeof parsed.createdAtIso === 'string' ? parsed.createdAtIso : nowIsoUtcGeneric(),
  };
}

export interface CollectionSetImpact {
  incomingCount: number;
  currentCount: number;
  netDelta: number;
  currentOnlyCount: number;
  newIncomingCount: number;
  matchedExistingCount: number;
}

/**
 * Pure set-difference helper computing replace vs. merge impact for any keyed collection.
 */
export function computeCollectionSetImpact(
  incomingIds: Iterable<string>,
  currentIds: Iterable<string>
): CollectionSetImpact {
  const incomingSet = new Set(incomingIds);
  const currentSet = new Set(currentIds);

  let currentOnlyCount = 0;
  for (const id of currentSet) {
    if (!incomingSet.has(id)) currentOnlyCount += 1;
  }

  let newIncomingCount = 0;
  let matchedExistingCount = 0;
  for (const id of incomingSet) {
    if (currentSet.has(id)) matchedExistingCount += 1;
    else newIncomingCount += 1;
  }

  return {
    incomingCount: incomingSet.size,
    currentCount: currentSet.size,
    netDelta: incomingSet.size - currentSet.size,
    currentOnlyCount,
    newIncomingCount,
    matchedExistingCount,
  };
}
