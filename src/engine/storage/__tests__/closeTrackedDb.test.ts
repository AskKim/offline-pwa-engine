/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Focused test for `closeTrackedDb`: the one-step untrack-then-close epilogue that the captured-ideas
 * and SQLite image stores now share. It must close the connection once, and must not leave the
 * connection in the active set that `releaseOpenIdbResources()` walks.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  closeTrackedDb,
  releaseOpenIdbResources,
  trackActiveIdbConnection,
} from '@engine/storage/browserProbes';

function makeConnection(): { db: IDBDatabase; close: ReturnType<typeof vi.fn> } {
  const close = vi.fn();
  const db = { close, onversionchange: null } as unknown as IDBDatabase;
  return { db, close };
}

describe('closeTrackedDb', () => {
  it('closes the connection and drops it from the tracked set', () => {
    const { db, close } = makeConnection();
    trackActiveIdbConnection(db);

    closeTrackedDb(db);

    expect(close).toHaveBeenCalledTimes(1);
    expect(releaseOpenIdbResources().connectionsClosed).toBe(0);
  });

  it('closes a connection that was never tracked', () => {
    const { db, close } = makeConnection();

    closeTrackedDb(db);

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('swallows a close error and still untracks the connection', () => {
    const db = {
      onversionchange: null,
      close: () => {
        throw new Error('InvalidStateError');
      },
    } as unknown as IDBDatabase;
    trackActiveIdbConnection(db);

    expect(() => closeTrackedDb(db)).not.toThrow();
    expect(releaseOpenIdbResources().connectionsClosed).toBe(0);
  });

  it('ignores a missing connection', () => {
    expect(() => closeTrackedDb(null)).not.toThrow();
    expect(releaseOpenIdbResources().connectionsClosed).toBe(0);
  });
});
