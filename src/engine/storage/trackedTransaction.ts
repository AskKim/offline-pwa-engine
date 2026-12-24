/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: One runner for IndexedDB transactions, so each storage module states what it writes and what a failure means instead of wiring the transaction's three arms again.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Moved verbatim out of the app's local sync channels module (IMP-501's runner) into `@engine/storage`
 * so domain storage and the engine adapters can share it without a storage→storage edge. The
 * additions are the optional `valueAtComplete`, which produces the result once the transaction
 * commits, and the optional `errorMessage`: some sites reject a failed transaction with their own
 * message when the transaction carries no `error` of its own, and those messages are per site.
 * `abortMessage` keeps covering the abort arm, and `settleOnFailure` keeps turning a failed
 * transaction into a resolved value.
 */
import { trackActiveIdbTransaction } from './browserProbes';

/**
 * Runs one IndexedDB transaction in a promise that settles on the transaction's own arms, with the
 * active-transaction tracking every call site used to repeat by hand. `body` performs the reads or
 * writes and may settle early through the given `resolve` / `reject`; the transaction still untracks
 * itself on complete, error and abort either way. The abort message is what a bare abort rejects with
 * when the transaction carries no error of its own.
 *
 * `options` carries the two settlements a body cannot express through `resolve`/`reject`:
 * `valueAtComplete` produces the result once the transaction commits (a write whose value is only
 * final at commit), and `settleOnFailure` turns a failed transaction into a resolved value instead of
 * a rejection (a read that treats a failed transaction as "no row"). `errorMessage` names the
 * rejection a failed transaction gets when it carries no error of its own. Every call site leaves the
 * transaction's own arms to the runner; a body that reassigns `oncomplete`/`onerror`/`onabort`
 * replaces the untracking arms this function installs.
 */
export interface RunTrackedTxOptions<T> {
  valueAtComplete?: () => T;
  settleOnFailure?: (error: unknown, phase: 'error' | 'abort') => T;
  errorMessage?: string;
}

export function runTrackedTx<T>(
  db: IDBDatabase,
  storeNames: string | string[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction, resolve: (value: T) => void, reject: (reason?: unknown) => void) => void,
  abortMessage = 'Transaction aborted',
  options?: RunTrackedTxOptions<T>
): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const tx = db.transaction(storeNames, mode);
    const untrackTx = trackActiveIdbTransaction(tx);
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      untrackTx();
      finish();
    };
    const resolve = (value: T) => settle(() => resolvePromise(value));
    const reject = (reason?: unknown) => settle(() => rejectPromise(reason));
    tx.oncomplete = () =>
      resolve(options?.valueAtComplete ? options.valueAtComplete() : (undefined as T));
    tx.onerror = () => {
      const error = tx.error;
      if (options?.settleOnFailure) resolve(options.settleOnFailure(error, 'error'));
      else reject(error || (options?.errorMessage ? new Error(options.errorMessage) : error));
    };
    tx.onabort = () => {
      const error = tx.error;
      if (options?.settleOnFailure) resolve(options.settleOnFailure(error, 'abort'));
      else reject(error || new Error(abortMessage));
    };
    body(tx, resolve, reject);
  });
}
