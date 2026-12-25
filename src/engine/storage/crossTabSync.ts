/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Stops two open tabs from writing over each other, and tells them when one of them has saved.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Cross-Tab Mutex & Commit Event Bus
 * (`@engine/storage/crossTabSync.ts`).
 *
 * Provides FIFO in-tab queueing + `navigator.locks` mutual exclusion that fails closed: a lock
 * timeout, a tab-hide abort of the pending request, or a lock-request error rejects with a typed
 * `CrossTabLockError` instead of running the task unlocked while another tab may still hold the
 * lock. Running unlocked is available only as an explicit per-call opt-in for tasks where overlap
 * is harmless (reads, idempotent work) — never for database writes. Also provides a parameterized
 * `BroadcastChannel` + `localStorage` commit notification bus with self-tab filtering and epoch
 * deduplication.
 */

import {
  getSafeBroadcastChannelCtor,
  getSafeLocalStorage,
  getSafeWebLocks,
  registerPendingWebLockAbort,
  trackBroadcastChannel,
} from './browserProbes';
import { randomHexToken } from '../primitives/randomToken';
import type { IDiagnosticSink } from '../primitives/diagnosticSink';

/**
 * How long a cross-tab lock request queues by default before failing closed. Long enough for a
 * slow save in another tab to finish; after it, the caller is told the save did not happen
 * (typed rejection) rather than the write proceeding with no lock at all.
 */
export const DEFAULT_CROSS_TAB_LOCK_TIMEOUT_MS = 30_000;

const inTabLockQueues = new Map<string, Promise<void>>();

export type CrossTabLockFailureReason = 'timeout' | 'aborted' | 'request-failed' | 'unavailable';

/**
 * The cross-tab lock could not be acquired, so the task was NOT run. This is the fail-closed
 * answer: the caller keeps its unsaved work and can tell the user to retry, instead of writing
 * while another tab holds the lock.
 */
export class CrossTabLockError extends Error {
  readonly lockName: string;
  readonly reason: CrossTabLockFailureReason;
  readonly cause?: unknown;

  constructor(lockName: string, reason: CrossTabLockFailureReason, cause?: unknown) {
    super(
      reason === 'timeout'
        ? `Cross-tab lock "${lockName}" was not granted in time; the task was not run. Another tab may still be saving — retry instead of writing unlocked.`
        : reason === 'aborted'
          ? `Cross-tab lock "${lockName}" request was aborted (tab hidden or closing); the task was not run.`
          : reason === 'unavailable'
            ? `Cross-tab lock "${lockName}" is unavailable (no Web Locks API) and the caller required it; the task was not run.`
            : `Cross-tab lock "${lockName}" request failed; the task was not run rather than writing unlocked.`
    );
    this.name = 'CrossTabLockError';
    this.lockName = lockName;
    this.reason = reason;
    this.cause = cause;
  }
}

export interface WithCrossTabLockOptions {
  /** Ms to queue for the lock before failing closed. Defaults to DEFAULT_CROSS_TAB_LOCK_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * Explicit opt-in: run the task with no lock if the lock times out, is aborted, or the request
   * fails. Only safe for work where two tabs overlapping is harmless (reads, idempotent tasks).
   * Never set this for a database write. Default false (fail closed).
   */
  allowUnlockedFallback?: boolean;
  /**
   * Fail closed when the browser has no Web Locks API at all, instead of the documented
   * single-tab path (task runs, in-tab FIFO still applies). Set for writes that must never
   * overlap another tab even on restricted browsers. Default false.
   */
  requireWebLocks?: boolean;
  /** Receives a warning whenever the lock fails closed or an unlocked path is taken. */
  diagnosticSink?: IDiagnosticSink;
}

function logLockEvent(
  options: WithCrossTabLockOptions | undefined,
  message: string,
  context: Record<string, unknown>
): void {
  if (options?.diagnosticSink) {
    try {
      options.diagnosticSink.log({ level: 'warn', category: 'cross-tab-lock', message, context });
      return;
    } catch {
      // A broken sink must not change lock behaviour; fall through to the console.
    }
  }
  try {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[cross-tab-lock] ${message}`, context);
    }
  } catch {
    // Logging is best-effort.
  }
}

export function generateTabId(prefix = 'tab'): string {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  const uuid = c && typeof c.randomUUID === 'function' ? c.randomUUID() : randomHexToken(10);
  return `${prefix}-${uuid}`;
}

export function withCrossTabLock<T>(
  lockName: string,
  task: () => Promise<T>,
  options?: WithCrossTabLockOptions
): Promise<T> {
  const prev = inTabLockQueues.get(lockName) ?? Promise.resolve();
  const lockTimeoutMs = Math.max(10, options?.timeoutMs ?? DEFAULT_CROSS_TAB_LOCK_TIMEOUT_MS);
  const allowUnlockedFallback = options?.allowUnlockedFallback === true;

  const executeWithWebLock = async (): Promise<T> => {
    const locks = getSafeWebLocks();
    if (!locks) {
      if (options?.requireWebLocks) {
        const error = new CrossTabLockError(lockName, 'unavailable');
        logLockEvent(options, error.message, { lockName, reason: 'unavailable' });
        throw error;
      }
      // No Web Locks API: the documented single-tab path. In-tab FIFO queueing still applies,
      // but nothing excludes another tab, so say so where a developer will see it.
      logLockEvent(
        options,
        `Web Locks unavailable; running "${lockName}" on the single-tab path with no cross-tab exclusion.`,
        { lockName, reason: 'unavailable' }
      );
      return task();
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let callbackEntered = false;
      let failureDecided = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let untrackPending: () => void = () => undefined;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        untrackPending();
      };
      const finishResolve = (val: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const abortRequest = () => {
        if (controller && !controller.signal.aborted) {
          try {
            controller.abort();
          } catch {
            // Ignore abort failure; the settled flag still keeps the task from running.
          }
        }
      };

      // The one place a lock failure is decided. Fail closed by default: reject with a typed
      // error and never run the task. The unlocked run exists only behind the explicit opt-in.
      const failClosed = (reason: CrossTabLockFailureReason, cause?: unknown) => {
        if (settled || callbackEntered || failureDecided) return;
        failureDecided = true;
        abortRequest();
        if (allowUnlockedFallback) {
          logLockEvent(
            options,
            `Cross-tab lock "${lockName}" ${reason}; running unlocked because the caller opted in (allowUnlockedFallback).`,
            { lockName, reason }
          );
          task().then(finishResolve, finishReject);
          return;
        }
        const error = new CrossTabLockError(lockName, reason, cause);
        logLockEvent(options, error.message, { lockName, reason });
        finishReject(error);
      };

      untrackPending = registerPendingWebLockAbort(() => {
        // Tab hidden/closing: the pending request is cancelled and the task is refused, not
        // run unlocked while the other tab may still be inside its critical section.
        failClosed('aborted');
      });

      timer = setTimeout(() => failClosed('timeout'), lockTimeoutMs);

      const runWithRequest = (useSignal: boolean): void => {
        const reqOpts: { mode: 'exclusive'; signal?: AbortSignal } =
          useSignal && controller
            ? { mode: 'exclusive', signal: controller.signal }
            : { mode: 'exclusive' };
        const onRequestError = (err: unknown) => {
          if (settled) return;
          if (callbackEntered) {
            // The task itself failed inside the lock; that error is the caller's answer.
            finishReject(err);
            return;
          }
          if (useSignal && controller && err instanceof TypeError) {
            // Restricted browser rejects the signal option itself: retry once without it. The
            // retry still has to win the lock; the timeout/abort guards above still apply
            // because a late grant checks `settled` before running the task.
            runWithRequest(false);
            return;
          }
          failClosed('request-failed', err);
        };
        try {
          const reqPromise = locks.request(lockName, reqOpts, async () => {
            if (settled) {
              // Timed out / aborted / already fell back: release the late grant without
              // running the task (a second run, or an unlocked-timing run, would corrupt).
              return undefined as unknown as T;
            }
            callbackEntered = true;
            cleanup();
            return await task();
          });
          Promise.resolve(reqPromise).then(
            (val) => {
              if (callbackEntered) finishResolve(val);
              // A resolution without the callback entering means the request was dropped
              // after we settled (timeout/abort/fallback already decided the outcome).
            },
            onRequestError
          );
        } catch (syncErr) {
          onRequestError(syncErr);
        }
      };

      runWithRequest(Boolean(controller));
    });
  };

  const run = prev.catch(() => undefined).then(executeWithWebLock);
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  inTabLockQueues.set(lockName, settled);
  return run.finally(() => {
    if (inTabLockQueues.get(lockName) === settled) {
      inTabLockQueues.delete(lockName);
    }
  });
}

export type WriterLeaseRole = 'writer' | 'follower';

/** One quiet line a follower tab shows when a save is refused (the save also rejects). */
export const FOLLOWER_SAVING_LINE = 'Another tab is saving. This tab is read-only for now.';

export interface WriterLeaseOptions {
  /** Shared lock name, scoped by the caller so unrelated stores never contend. */
  lockName: string;
  /** Called once when a follower tab is promoted after the leader's tab closes. */
  onPromoted?: () => void | Promise<void>;
}

export interface WriterLease {
  readonly lockName: string;
  readonly webLocksAvailable: boolean;
  role(): WriterLeaseRole;
  isWriter(): boolean;
  isFollower(): boolean;
  subscribe(listener: (role: WriterLeaseRole) => void): () => void;
  /** Releases a held lock (a tab unload also releases it). */
  release(): void;
}

/**
 * Acquires the lifetime writer lease for one storage origin.
 *
 * `navigator.locks.request(..., { ifAvailable: true })` decides the role at once: the winner holds
 * the lock until unload and opens the pool; a loser returns `null` immediately and becomes a
 * follower, with a queued request that promotes it when the leader tab closes. Without Web Locks
 * the current tab is the writer on the documented single-tab path. But if the Web Locks API is
 * present and the request itself fails, the tab fails closed as a follower: another tab may hold
 * the lease, and declaring this tab a second writer would let both write at once.
 */
export async function acquireWriterLease(options: WriterLeaseOptions): Promise<WriterLease> {
  const lockName = options.lockName;
  const listeners = new Set<(role: WriterLeaseRole) => void>();
  let role: WriterLeaseRole = 'writer';
  let webLocksAvailable = false;
  let released = false;
  let releaseHold: (() => void) | null = null;
  let promotionController: AbortController | null = null;

  const setRole = (next: WriterLeaseRole): void => {
    if (role === next) return;
    role = next;
    for (const listener of Array.from(listeners)) {
      try {
        listener(next);
      } catch {
        // A listener failure never changes the lease role.
      }
    }
  };

  const lease: WriterLease = {
    lockName,
    get webLocksAvailable() {
      return webLocksAvailable;
    },
    role: () => role,
    isWriter: () => role === 'writer',
    isFollower: () => role === 'follower',
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    release: () => {
      if (released) return;
      released = true;
      try {
        promotionController?.abort();
      } catch {
        // Ignore abort failure.
      }
      const finish = releaseHold;
      releaseHold = null;
      finish?.();
    },
  };

  const locks = getSafeWebLocks();
  if (!locks) {
    // No Web Locks: today's single-tab path, current tab is the writer.
    return lease;
  }
  webLocksAvailable = true;

  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let outcome: 'writer' | 'follower' | null = null;
  let settleOutcome: ((value: 'writer' | 'follower') => void) | null = null;
  const outcomePromise = new Promise<'writer' | 'follower'>((resolve) => {
    settleOutcome = resolve;
  });
  const decide = (value: 'writer' | 'follower'): void => {
    if (outcome !== null) return;
    outcome = value;
    settleOutcome?.(value);
  };

  try {
    const request = locks.request(
      lockName,
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => {
        if (!lock) {
          decide('follower');
          return null;
        }
        setRole('writer');
        decide('writer');
        await hold;
        return undefined;
      }
    );
    Promise.resolve(request).catch((err) => {
      if (outcome === null) {
        // Fail closed: the API exists but refused, so another tab may hold the lease. This tab
        // stays a read-only follower (its saves reject loudly) instead of becoming a second
        // writer. `webLocksAvailable` stays true — the API is there, it just said no.
        logLockEvent(
          undefined,
          `Writer lease "${lockName}" request failed; this tab is a read-only follower rather than a second writer.`,
          { lockName, reason: 'request-failed', error: err instanceof Error ? err.message : String(err) }
        );
        setRole('follower');
        decide('follower');
      }
    });
  } catch (err) {
    // Same fail-closed answer for a synchronous refusal.
    logLockEvent(
      undefined,
      `Writer lease "${lockName}" request failed; this tab is a read-only follower rather than a second writer.`,
      { lockName, reason: 'request-failed', error: err instanceof Error ? err.message : String(err) }
    );
    setRole('follower');
    decide('follower');
  }

  const first = await outcomePromise;
  if (first === 'writer') {
    return lease;
  }

  // Follower: return immediately, then wait in the lock queue for the leader to close.
  setRole('follower');
  try {
    promotionController = typeof AbortController === 'function' ? new AbortController() : null;
  } catch {
    // Without AbortController the queued promotion request has no cancel signal.
    promotionController = null;
  }
  const promotionHold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  try {
    const promotionOptions: { mode: 'exclusive'; signal?: AbortSignal } = { mode: 'exclusive' };
    if (promotionController) promotionOptions.signal = promotionController.signal;
    const promotion = locks.request(lockName, promotionOptions, async (lock) => {
      if (released || !lock) return undefined;
      setRole('writer');
      try {
        await options.onPromoted?.();
      } catch {
        // Promotion is still a writer role even if the pool opener fails.
      }
      await promotionHold;
      return undefined;
    });
    Promise.resolve(promotion).catch(() => {
      // Aborted release or restricted browser: stay follower.
    });
  } catch {
    // A synchronous refusal leaves the tab a follower.
  }
  return lease;
}

export interface CrossTabCommitEvent {
  epoch: number;
  writerTabId: string;
  committedAtIso: string;
  reason?: string;
}

export interface CrossTabCommitBusOptions {
  channelName: string;
  storageKey: string;
  defaultTabId?: string;
  getNowIso?: () => string;
  registerVisibilityReconnect?: (onVisible: () => void) => () => void;
}

export interface CrossTabCommitBus {
  readonly tabId: string;
  publish(params: { epoch: number; writerTabId?: string; reason?: string }): CrossTabCommitEvent;
  subscribe(
    onRemoteCommit: (event: CrossTabCommitEvent) => void,
    options?: { selfTabId?: string }
  ): () => void;
  resetForTests(): void;
}

export function createCrossTabCommitBus(options: CrossTabCommitBusOptions): CrossTabCommitBus {
  const tabId = options.defaultTabId || generateTabId('tab');
  let sharedChannel: BroadcastChannel | null = null;
  let untrackSharedChannel: (() => void) | null = null;

  const getSharedChannel = (): BroadcastChannel | null => {
    const Ctor = getSafeBroadcastChannelCtor();
    if (!Ctor) return null;
    if (!sharedChannel) {
      try {
        const ch = new Ctor(options.channelName);
        sharedChannel = ch;
        untrackSharedChannel = trackBroadcastChannel(ch, () => {
          if (sharedChannel === ch) {
            sharedChannel = null;
            untrackSharedChannel = null;
          }
        });
      } catch {
        // Capability probe: BroadcastChannel unavailable or blocked.
        return null;
      }
    }
    return sharedChannel;
  };

  const publish = (params: {
    epoch: number;
    writerTabId?: string;
    reason?: string;
  }): CrossTabCommitEvent => {
    const payload: CrossTabCommitEvent = {
      epoch: params.epoch,
      writerTabId: params.writerTabId || tabId,
      committedAtIso: options.getNowIso ? options.getNowIso() : new Date().toISOString(),
      reason: params.reason,
    };
    const ls = getSafeLocalStorage();
    if (ls) {
      try {
        ls.setItem(options.storageKey, JSON.stringify(payload));
      } catch {
        // Non-fatal
      }
    }
    const ch = getSharedChannel();
    if (ch) {
      try {
        ch.postMessage(payload);
      } catch {
        // Best-effort cleanup: untrack closed BroadcastChannel.
        untrackSharedChannel?.();
        untrackSharedChannel = null;
        sharedChannel = null;
      }
    }
    return payload;
  };

  const subscribe = (
    onRemoteCommit: (event: CrossTabCommitEvent) => void,
    subOptions?: { selfTabId?: string }
  ): (() => void) => {
    const selfId = subOptions?.selfTabId || tabId;
    let lastDeliveredEpoch = 0;
    let disposed = false;

    const handleCandidate = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const candidate = raw as Partial<CrossTabCommitEvent>;
      const epoch = Number(candidate.epoch);
      const writerTabId = typeof candidate.writerTabId === 'string' ? candidate.writerTabId : '';
      if (!Number.isFinite(epoch) || epoch <= 0 || !writerTabId || writerTabId === selfId) {
        return;
      }
      if (epoch <= lastDeliveredEpoch) return;
      lastDeliveredEpoch = epoch;
      onRemoteCommit({
        epoch,
        writerTabId,
        committedAtIso: String(candidate.committedAtIso || ''),
        reason: typeof candidate.reason === 'string' ? candidate.reason : undefined,
      });
    };

    let bc: BroadcastChannel | null = null;
    let untrackBc: (() => void) | null = null;
    const onBcMessage = (ev: MessageEvent) => {
      handleCandidate(ev.data);
    };

    const openBcChannel = () => {
      if (disposed || bc) return;
      const Ctor = getSafeBroadcastChannelCtor();
      if (!Ctor) return;
      try {
        const channel = new Ctor(options.channelName);
        channel.addEventListener('message', onBcMessage);
        bc = channel;
        untrackBc = trackBroadcastChannel(channel, () => {
          try {
            channel.removeEventListener('message', onBcMessage);
          } catch {
            // Ignore
          }
          if (bc === channel) {
            bc = null;
            untrackBc = null;
          }
        });
      } catch {
        // Capability probe: BroadcastChannel unavailable in this environment.
        bc = null;
      }
    };

    openBcChannel();

    const unregisterVisibility = options.registerVisibilityReconnect
      ? options.registerVisibilityReconnect(() => {
          openBcChannel();
        })
      : () => {};

    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== options.storageKey || !ev.newValue) return;
      try {
        handleCandidate(JSON.parse(ev.newValue));
      } catch {
        // Ignore malformed storage payload
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('storage', onStorage);
    }

    return () => {
      disposed = true;
      unregisterVisibility();
      untrackBc?.();
      untrackBc = null;
      if (bc) {
        try {
          bc.removeEventListener('message', onBcMessage);
          bc.close();
        } catch {
          // Ignore
        }
        bc = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('storage', onStorage);
      }
    };
  };

  const resetForTests = () => {
    untrackSharedChannel?.();
    untrackSharedChannel = null;
    if (sharedChannel) {
      try {
        sharedChannel.close();
      } catch {
        // Ignore
      }
      sharedChannel = null;
    }
  };

  return {
    tabId,
    publish,
    subscribe,
    resetForTests,
  };
}
