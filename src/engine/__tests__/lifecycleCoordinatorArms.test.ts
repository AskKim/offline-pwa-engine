/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: These cases drive the background-freeze coordinator: pause checks before
 * and after a yield, listeners that fail, resource release with and without a foreground transfer
 * lease, paused-job subscribers and auto-resume on foreground return.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Row M5 E4 of `workorder-coverage-repo-sweep-3` for `@engine/storage/lifecycleCoordinator.ts`.
 * The file has no start/stop functions, so the row's wording does not match it; this suite covers
 * the real dark arms. The module under test is never mocked. Stand-ins sit at its two edges:
 * `./browserProbes` (lease flag and release calls that throw) and `./opfsStream`
 * (flush/release calls that return, reject or throw synchronously).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const edge = vi.hoisted(() => ({
  lease: false,
  abortThrows: false,
  releaseIdbThrows: false,
  releaseBcThrows: false,
  flushImpl: null as null | (() => Promise<number>),
  releaseImpl: null as null | (() => Promise<number>),
  calls: { abort: 0, idb: 0, bc: 0, flush: 0, release: 0, resetLeases: 0 },
}));

vi.mock('../storage/browserProbes', () => ({
  abortPendingWebLocks: vi.fn(() => {
    edge.calls.abort += 1;
    if (edge.abortThrows) throw new Error('abort failed');
    return 0;
  }),
  hasActiveForegroundTransferLease: vi.fn(() => edge.lease),
  releaseOpenIdbResources: vi.fn(() => {
    edge.calls.idb += 1;
    if (edge.releaseIdbThrows) throw new Error('idb release failed');
    return { transactionsAborted: 0, connectionsClosed: 0 };
  }),
  releaseOpenBroadcastChannels: vi.fn(() => {
    edge.calls.bc += 1;
    if (edge.releaseBcThrows) throw new Error('broadcast release failed');
    return 0;
  }),
  resetForegroundTransferLeasesForTests: vi.fn(() => {
    edge.calls.resetLeases += 1;
    edge.lease = false;
  }),
}));

vi.mock('../storage/opfsStream', () => ({
  flushActiveOpfsHandles: vi.fn(() => {
    edge.calls.flush += 1;
    return edge.flushImpl ? edge.flushImpl() : Promise.resolve(0);
  }),
  releaseActiveOpfsHandles: vi.fn(() => {
    edge.calls.release += 1;
    return edge.releaseImpl ? edge.releaseImpl() : Promise.resolve(0);
  }),
}));

import {
  BackgroundPausedError,
  assertForegroundOrPause,
  checkpointAwareStep,
  clearPausedBackgroundJob,
  getPausedBackgroundJobs,
  isDocumentHidden,
  notifyBackgroundTransition,
  notifyPageHide,
  registerFreezeLifecycleListener,
  registerPausedBackgroundJob,
  resetBackgroundFreezeCoordinatorForTests,
  resumePausedBackgroundJob,
  subscribePausedBackgroundJobs,
  yieldToEventLoop,
  type PausedBackgroundJob,
  type PausedJobsSubscriber,
} from '../storage/lifecycleCoordinator';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const resetEdge = (): void => {
  edge.lease = false;
  edge.abortThrows = false;
  edge.releaseIdbThrows = false;
  edge.releaseBcThrows = false;
  edge.flushImpl = null;
  edge.releaseImpl = null;
  edge.calls = { abort: 0, idb: 0, bc: 0, flush: 0, release: 0, resetLeases: 0 };
};

afterEach(() => {
  resetBackgroundFreezeCoordinatorForTests();
  resetEdge();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('lifecycleCoordinator arms', () => {
  it('builds BackgroundPausedError variants and probes document visibility', () => {
    const plain = new BackgroundPausedError('Photo save');
    expect(plain.message).toBe('Photo save paused safely when app moved to background.');
    expect(plain.severityIssue).toBeNull();
    expect(plain.checkpointSummary).toBeNull();

    const detailed = new BackgroundPausedError('Folder sync', {
      severityIssue: 'Folder permission lost',
      checkpointSummary: 'batch 2/5',
    });
    expect(detailed.message).toBe('Folder sync paused: Folder permission lost');
    expect(detailed.severityIssue).toBe('Folder permission lost');
    expect(detailed.checkpointSummary).toBe('batch 2/5');

    expect(isDocumentHidden()).toBe(false);
    expect(isDocumentHidden({ visibilityState: 'hidden' })).toBe(true);
    expect(isDocumentHidden({ visibilityState: 'visible' })).toBe(false);
    expect(isDocumentHidden({})).toBe(false);
    expect(
      isDocumentHidden({
        get visibilityState(): string {
          throw new Error('restricted document');
        },
      })
    ).toBe(false);

    vi.stubGlobal('document', { visibilityState: 'hidden' });
    expect(isDocumentHidden()).toBe(true);
    vi.stubGlobal('document', { visibilityState: 'visible' });
    expect(isDocumentHidden()).toBe(false);
    vi.stubGlobal('document', undefined);
    expect(isDocumentHidden()).toBe(false);
  });

  it('pauses a checkpoint step before or after its yield and passes the checkpoint summary', async () => {
    expect(() => assertForegroundOrPause('Visible task', 'batch 1/3')).not.toThrow();

    expect(() => assertForegroundOrPause('Hidden task', 'batch 1/3', { visibilityState: 'hidden' }))
      .toThrow(BackgroundPausedError);
    try {
      assertForegroundOrPause('Hidden task', 'batch 1/3', { visibilityState: 'hidden' });
    } catch (err) {
      expect(err).toBeInstanceOf(BackgroundPausedError);
      expect((err as BackgroundPausedError).checkpointSummary).toBe('batch 1/3');
    }

    try {
      assertForegroundOrPause('Hidden task', undefined, { visibilityState: 'hidden' });
    } catch (err) {
      expect((err as BackgroundPausedError).checkpointSummary).toBeNull();
    }

    await expect(
      checkpointAwareStep('Visible task', 'batch 1/3', { visibilityState: 'visible' })
    ).resolves.toBeUndefined();
    await expect(
      checkpointAwareStep('Hidden task', null, { visibilityState: 'hidden' })
    ).rejects.toBeInstanceOf(BackgroundPausedError);

    const docState = { visibilityState: 'visible' };
    const pending = checkpointAwareStep('Mid-step hide', 'batch 2/5', docState);
    docState.visibilityState = 'hidden';
    await expect(pending).rejects.toMatchObject({
      name: 'BackgroundPausedError',
      taskName: 'Mid-step hide',
      checkpointSummary: 'batch 2/5',
    });

    await expect(yieldToEventLoop()).resolves.toBeUndefined();
  });

  it('reads the initial visibility at module load for hidden and throwing documents', async () => {
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    vi.resetModules();
    const hiddenModule = await import('../storage/lifecycleCoordinator');
    expect(hiddenModule.isDocumentHidden()).toBe(true);
    hiddenModule.resetBackgroundFreezeCoordinatorForTests();

    vi.stubGlobal('document', {
      get visibilityState(): string {
        throw new Error('restricted document');
      },
    });
    vi.resetModules();
    const restrictedModule = await import('../storage/lifecycleCoordinator');
    expect(restrictedModule.isDocumentHidden()).toBe(false);
    restrictedModule.resetBackgroundFreezeCoordinatorForTests();
  });

  it('subscribes, ignores subscriber failures and clears jobs only when present', () => {
    const initialFailure = vi.fn(() => {
      throw new Error('initial emit failure');
    });
    const unsubscribeInitialFailure = subscribePausedBackgroundJobs(initialFailure);
    expect(initialFailure).toHaveBeenCalledTimes(1);
    unsubscribeInitialFailure();

    const snapshots: PausedBackgroundJob[][] = [];
    const subscriber: PausedJobsSubscriber = (jobs) => {
      snapshots.push(jobs);
      if (snapshots.length === 2) throw new Error('later emit failure');
    };
    const unsubscribe = subscribePausedBackgroundJobs(subscriber);
    expect(snapshots).toHaveLength(1);

    const job: PausedBackgroundJob = {
      taskId: 'job-1',
      label: 'Background delta sweep',
      pausedAtMs: 1000,
      severity: 'minor',
    };
    registerPausedBackgroundJob(job);
    expect(snapshots).toHaveLength(2);
    expect(getPausedBackgroundJobs()).toEqual([job]);

    clearPausedBackgroundJob('missing-job');
    expect(snapshots).toHaveLength(2);

    clearPausedBackgroundJob('job-1');
    expect(snapshots).toHaveLength(3);
    expect(getPausedBackgroundJobs()).toEqual([]);

    unsubscribe();
    clearPausedBackgroundJob('job-1');
  });

  it('resumes a paused job with or without a handler and returns false when it is gone', async () => {
    await expect(resumePausedBackgroundJob('missing')).resolves.toBe(false);

    const plain: PausedBackgroundJob = {
      taskId: 'plain',
      label: 'No handler',
      pausedAtMs: 1,
      severity: 'minor',
    };
    registerPausedBackgroundJob(plain);
    await expect(resumePausedBackgroundJob('plain')).resolves.toBe(true);
    expect(getPausedBackgroundJobs()).toEqual([]);

    const handler = vi.fn();
    registerPausedBackgroundJob({
      taskId: 'with-handler',
      label: 'Has handler',
      pausedAtMs: 2,
      severity: 'severity',
      resumeHandler: handler,
    });
    await expect(resumePausedBackgroundJob('with-handler')).resolves.toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('unregisters a lifecycle listener through the returned disposer', () => {
    const onVisible = vi.fn();
    const unregister = registerFreezeLifecycleListener({ id: 'temporary', onVisible });
    unregister();
    notifyBackgroundTransition('visible');
    expect(onVisible).not.toHaveBeenCalled();
  });

  it('releases resources on hidden and pagehide, swallowing edge failures and listener errors', async () => {
    edge.abortThrows = true;
    edge.releaseIdbThrows = true;
    edge.releaseBcThrows = true;

    const releaseReasons: string[] = [];
    registerFreezeLifecycleListener({ id: 'plain' });
    registerFreezeLifecycleListener({
      id: 'release-ok',
      onReleaseResources: (reason) => {
        releaseReasons.push(reason);
      },
    });
    registerFreezeLifecycleListener({
      id: 'release-reject',
      onReleaseResources: async () => {
        throw new Error('async release failure');
      },
    });
    registerFreezeLifecycleListener({
      id: 'release-throw',
      onReleaseResources: () => {
        throw new Error('sync release failure');
      },
    });

    notifyBackgroundTransition('hidden');
    await settle();

    expect(edge.calls).toMatchObject({ abort: 1, idb: 1, bc: 1, release: 1, flush: 0 });
    expect(releaseReasons).toEqual(['hidden']);

    notifyPageHide();
    await settle();
    expect(edge.calls).toMatchObject({ abort: 2, idb: 2, bc: 2, release: 2, flush: 0 });
    expect(releaseReasons).toEqual(['hidden', 'pagehide']);
  });

  it('defers release while a foreground transfer lease is active and catches OPFS failures', async () => {
    edge.lease = true;
    edge.flushImpl = () => Promise.reject(new Error('flush rejection'));
    notifyBackgroundTransition('hidden');
    await settle();

    expect(edge.calls).toMatchObject({ abort: 0, idb: 0, bc: 0, flush: 1, release: 0 });

    edge.flushImpl = () => {
      throw new Error('flush sync throw');
    };
    notifyBackgroundTransition('hidden');
    expect(edge.calls.flush).toBe(2);

    notifyBackgroundTransition('visible');
    edge.lease = false;
    edge.releaseImpl = () => Promise.reject(new Error('release rejection'));
    notifyPageHide();
    await settle();
    expect(edge.calls.release).toBe(1);

    edge.releaseImpl = () => {
      throw new Error('release sync throw');
    };
    notifyPageHide();
    expect(edge.calls.release).toBe(2);
  });

  it('runs hidden and visible listeners once per state change and ignores their failures', async () => {
    const events: string[] = [];
    registerFreezeLifecycleListener({
      id: 'good',
      onHidden: () => {
        events.push('hidden-ok');
      },
      onVisible: () => {
        events.push('visible-ok');
      },
    });
    registerFreezeLifecycleListener({
      id: 'rejecting',
      onHidden: async () => {
        throw new Error('hidden rejection');
      },
      onVisible: async () => {
        throw new Error('visible rejection');
      },
    });
    registerFreezeLifecycleListener({
      id: 'throwing',
      onHidden: () => {
        throw new Error('hidden sync throw');
      },
      onVisible: () => {
        throw new Error('visible sync throw');
      },
    });
    registerFreezeLifecycleListener({ id: 'no-callbacks' });

    notifyBackgroundTransition('hidden');
    await settle();
    expect(events).toEqual(['hidden-ok']);

    notifyBackgroundTransition('visible');
    await settle();
    expect(events).toEqual(['hidden-ok', 'visible-ok']);

    notifyBackgroundTransition('visible');
    await settle();
    expect(events).toEqual(['hidden-ok', 'visible-ok', 'visible-ok']);
  });

  it('auto-resumes minor jobs with handlers on visible and keeps the rest paused', async () => {
    const resumed: string[] = [];
    registerPausedBackgroundJob({
      taskId: 'no-handler',
      label: 'Minor without handler',
      pausedAtMs: 1,
      severity: 'minor',
    });
    registerPausedBackgroundJob({
      taskId: 'severity',
      label: 'Severity job',
      pausedAtMs: 2,
      severity: 'severity',
      resumeHandler: () => {
        resumed.push('severity');
      },
    });
    registerPausedBackgroundJob({
      taskId: 'minor-ok',
      label: 'Minor ok',
      pausedAtMs: 3,
      severity: 'minor',
      resumeHandler: () => {
        resumed.push('minor-ok');
      },
    });
    registerPausedBackgroundJob({
      taskId: 'minor-reject',
      label: 'Minor rejection',
      pausedAtMs: 4,
      severity: 'minor',
      resumeHandler: async () => {
        resumed.push('minor-reject');
        throw new Error('resume rejection');
      },
    });
    registerPausedBackgroundJob({
      taskId: 'minor-throw',
      label: 'Minor sync throw',
      pausedAtMs: 5,
      severity: 'minor',
      resumeHandler: () => {
        resumed.push('minor-throw');
        throw new Error('resume sync throw');
      },
    });

    const subscriberCalls: number[] = [];
    const unsubscribe = subscribePausedBackgroundJobs((jobs) => {
      subscriberCalls.push(jobs.length);
    });

    notifyBackgroundTransition('visible');
    await settle();

    expect(resumed).toEqual(['minor-ok', 'minor-reject', 'minor-throw']);
    expect(getPausedBackgroundJobs().map((job) => job.taskId)).toEqual(['no-handler', 'severity']);
    expect(subscriberCalls).toEqual([5, 2]);
    unsubscribe();
  });

  it('does not emit paused jobs when a foreground return removes none', () => {
    registerPausedBackgroundJob({
      taskId: 'severity-only',
      label: 'Severity job',
      pausedAtMs: 1,
      severity: 'severity',
      resumeHandler: () => {},
    });
    const subscriber = vi.fn();
    const unsubscribe = subscribePausedBackgroundJobs(subscriber);
    expect(subscriber).toHaveBeenCalledTimes(1);

    notifyBackgroundTransition('visible');
    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(getPausedBackgroundJobs().map((job) => job.taskId)).toEqual(['severity-only']);
    unsubscribe();
  });
});
