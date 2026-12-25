/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * @vitest-environment jsdom
 * Batch 12: dialog inert contract — portal layout (dialog direct child of
 * body) must inert the app root; nested dialogs keep background inert until
 * the last one closes.
 */
import { describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const state = {
    refs: [] as Array<{ current: unknown }>,
    effects: [] as Array<{ create: () => void | (() => void); cleanup?: () => void }>,
    refCursor: 0,
    effectCursor: 0,
  };
  return state;
});

vi.mock('react', () => ({
  useRef: (init: unknown) => {
    const i = harness.refCursor++;
    if (!harness.refs[i]) harness.refs[i] = { current: init };
    return harness.refs[i];
  },
  useEffect: (create: () => void | (() => void)) => {
    const i = harness.effectCursor++;
    harness.effects[i] = { create };
  },
}));

import { useAccessibleDialog } from '../useAccessibleDialog';

function renderDialog(el: HTMLElement) {
  harness.refCursor = 0;
  harness.effectCursor = 0;
  harness.refs = [];
  harness.effects = [];
  const ref = useAccessibleDialog({ isOpen: true, onClose: () => {} });
  (ref as { current: HTMLElement }).current = el;
  const cleanup = harness.effects[0].create();
  return cleanup as () => void;
}

describe('useAccessibleDialog inert contract', () => {
  it('portal layout: app root sibling of dialog is inerted and restored', () => {
    document.body.innerHTML =
      '<div id="app"><button>behind</button></div><div id="dlg" role="dialog" aria-modal="true" tabindex="-1"><button>ok</button></div>';
    const dlg = document.getElementById('dlg') as HTMLElement;
    const cleanup = renderDialog(dlg);
    expect(document.getElementById('app')?.hasAttribute('inert')).toBe(true);
    expect(dlg.hasAttribute('inert')).toBe(false);
    cleanup();
    expect(document.getElementById('app')?.hasAttribute('inert')).toBe(false);
  });
  it('nested dialogs: background stays inert until the last closes', () => {
    document.body.innerHTML =
      '<div id="app"><button>behind</button></div>' +
      '<div id="d1" role="dialog" aria-modal="true" tabindex="-1"><button>one</button></div>' +
      '<div id="d2" role="dialog" aria-modal="true" tabindex="-1"><button>two</button></div>';
    const c1 = renderDialog(document.getElementById('d1') as HTMLElement);
    const c2 = renderDialog(document.getElementById('d2') as HTMLElement);
    expect(document.getElementById('app')?.hasAttribute('inert')).toBe(true);
    c2();
    expect(document.getElementById('app')?.hasAttribute('inert')).toBe(true);
    c1();
    expect(document.getElementById('app')?.hasAttribute('inert')).toBe(false);
  });
});
