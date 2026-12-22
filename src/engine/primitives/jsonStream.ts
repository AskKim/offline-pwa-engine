/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Turns a big object into JSON text a piece at a time, so a large backup can be written to disk without holding the whole text in memory.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Chunked JSON Text Serializer (`@engine/primitives/jsonStream.ts`).
 *
 * Emits exactly the text `JSON.stringify(value)` would produce, as a sequence of small chunks.
 * Object key order, array order, escaping, `undefined`-key dropping and array `null`
 * substitution all match the native serializer, so a streamed document parses back into the
 * same bytes a one-shot stringify would have produced (which is what checksums depend on).
 *
 * Zero DOM, zero Node built-ins, zero domain terminology.
 */

export interface JsonTextChunkOptions {
  /**
   * Approximate maximum characters per yielded chunk. One atomic JSON piece (a single long
   * string) may exceed it; nothing below that is ever held twice.
   */
  maxChunkChars?: number;
}

const DEFAULT_MAX_CHUNK_CHARS = 64 * 1024;

function isPlainJsonObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function* emitJsonValue(value: unknown, ancestors: Set<object>): Generator<string> {
  if (value === null) {
    yield 'null';
    return;
  }
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    yield JSON.stringify(value);
    return;
  }
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol') {
    yield 'null';
    return;
  }

  const container = value as object;
  if (Array.isArray(container)) {
    if (ancestors.has(container)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    ancestors.add(container);
    yield '[';
    for (let i = 0; i < container.length; i += 1) {
      if (i > 0) yield ',';
      yield* emitJsonValue(container[i], ancestors);
    }
    yield ']';
    ancestors.delete(container);
    return;
  }

  if (isPlainJsonObject(container)) {
    if (ancestors.has(container)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    ancestors.add(container);
    yield '{';
    let first = true;
    for (const key of Object.keys(container)) {
      const entry = container[key];
      // `JSON.stringify` omits object members whose value cannot be represented.
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
      if (!first) yield ',';
      first = false;
      yield JSON.stringify(key);
      yield ':';
      yield* emitJsonValue(entry, ancestors);
    }
    yield '}';
    ancestors.delete(container);
    return;
  }

  // Dates, typed arrays, and anything else with its own `toJSON` representation.
  const serialized = JSON.stringify(value);
  yield serialized === undefined ? 'null' : serialized;
}

/**
 * Yields the JSON text for `value` chunk by chunk. Concatenating the chunks gives
 * `JSON.stringify(value)` exactly, so the caller can hash and write the same bytes without
 * materialising the whole payload.
 */
export function* iterateJsonTextChunks(
  value: unknown,
  options: JsonTextChunkOptions = {}
): Generator<string> {
  const maxChunkChars = Math.max(
    1024,
    Math.floor(options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS)
  );
  let buffer = '';
  for (const piece of emitJsonValue(value, new Set<object>())) {
    buffer += piece;
    if (buffer.length >= maxChunkChars) {
      yield buffer;
      buffer = '';
    }
  }
  if (buffer.length > 0) yield buffer;
}
