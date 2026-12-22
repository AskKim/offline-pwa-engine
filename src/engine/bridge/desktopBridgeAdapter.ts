/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Lets the app talk to a desktop window (Electron or Tauri) using the same calls it already uses on a phone.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Desktop Shell Bridge Adapter (Electron / Tauri)
 * (`@engine/bridge/desktopBridgeAdapter.ts`).
 *
 * Detects injected `window.electronAPI` or `window.__TAURI_INTERNALS__` / `window.__TAURI__`
 * at runtime without adding any `electron` or `@tauri-apps/*` package dependencies.
 */

import { bytesToBase64Pure, toUint8Array } from '../binaryEncoding';
import type {
  NativeStorageBridgeOperation,
  NativeStorageBridgeResult,
  PlatformExportOptions,
  PlatformExportResult,
  PlatformPrintOptions,
  PlatformShellType,
} from './platformBridge.interface';

export interface ElectronApiLike {
  exportBinary?: (payload: {
    filename: string;
    mimeType: string;
    mode: 'save' | 'share';
    base64Data: string;
    byteLength: number;
  }) => Promise<boolean | PlatformExportResult>;
  printDocument?: (options: PlatformPrintOptions) => Promise<boolean>;
  invokeStorageBridge?: (
    operation: NativeStorageBridgeOperation
  ) => Promise<NativeStorageBridgeResult>;
  openExternal?: (url: string) => Promise<boolean> | boolean;
  onBackPressed?: (handler: () => void) => () => void;
}

export interface TauriInvokeContainer {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

export interface DesktopHostLike {
  electronAPI?: ElectronApiLike;
  __TAURI_INTERNALS__?: TauriInvokeContainer;
  __TAURI__?: {
    core?: TauriInvokeContainer;
    invoke?: TauriInvokeContainer['invoke'];
    event?: {
      listen?: (event: string, handler: () => void) => unknown;
    };
  };
}

export interface DesktopBridgeDelegates {
  shell: Extract<PlatformShellType, 'desktop-electron' | 'desktop-tauri'>;
  hasBinaryExport: boolean;
  hasPrintDocument: boolean;
  hasStorageBridge: boolean;
  exportBinary?: (options: PlatformExportOptions) => Promise<PlatformExportResult>;
  printDocument?: (options: PlatformPrintOptions) => Promise<boolean>;
  invokeStorageBridge?: (
    operation: NativeStorageBridgeOperation
  ) => Promise<NativeStorageBridgeResult>;
  openExternalUrl?: (url: string) => Promise<boolean>;
  subscribeBackPressed?: (handler: () => void) => () => void;
}

export function getTauriInvokeFn(
  host: DesktopHostLike | undefined
): TauriInvokeContainer['invoke'] | null {
  if (!host) return null;
  if (typeof host.__TAURI_INTERNALS__?.invoke === 'function') {
    return host.__TAURI_INTERNALS__.invoke.bind(host.__TAURI_INTERNALS__);
  }
  if (typeof host.__TAURI__?.core?.invoke === 'function') {
    return host.__TAURI__.core.invoke.bind(host.__TAURI__.core);
  }
  if (typeof host.__TAURI__?.invoke === 'function') {
    return host.__TAURI__.invoke.bind(host.__TAURI__);
  }
  return null;
}

export function detectDesktopShellType(
  host: DesktopHostLike | undefined
): Extract<PlatformShellType, 'desktop-electron' | 'desktop-tauri'> | null {
  if (!host) return null;
  if (host.__TAURI_INTERNALS__ || host.__TAURI__) {
    return 'desktop-tauri';
  }
  if (host.electronAPI) {
    return 'desktop-electron';
  }
  return null;
}

/** True when the app is running inside the Tauri desktop shell. */
export function isDesktopTauriShell(
  host: DesktopHostLike | undefined = typeof window !== 'undefined'
    ? (window as unknown as DesktopHostLike)
    : undefined
): boolean {
  return detectDesktopShellType(host) === 'desktop-tauri';
}

/**
 * Subscribes to the host's back-press event when the Tauri event API is exposed
 * (`withGlobalTauri: true`). Returns undefined in a browser or Electron.
 *
 * `withGlobalTauri` stays on for this one hook: the tray Back item reaches the app only through
 * `window.__TAURI__.event.listen`. Moving it to `__TAURI_INTERNALS__` would add about 650 B to
 * the boot chunk, and the boot closure is at its fixed ceiling; the CSP now limits which scripts
 * can run in the window.
 */
function subscribeTauriBackPress(
  host: DesktopHostLike,
  handler: () => void
): (() => void) | undefined {
  const listen = host.__TAURI__?.event?.listen;
  if (typeof listen !== 'function') return undefined;
  let disposed = false;
  let unlisten: (() => void) | null = null;
  try {
    const result = listen('app://back-press', () => {
      if (!disposed) handler();
    });
    const disarm = () => {
      disposed = true;
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // Teardown failure must not throw during bridge destroy().
        }
      }
    };
    if (typeof result === 'function') {
      unlisten = result as () => void;
      return disarm;
    }
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      void (result as Promise<unknown>)
        .then((fn) => {
          if (typeof fn === 'function') {
            if (disposed) fn();
            else unlisten = fn as () => void;
          }
        })
        .catch(() => {
          // A host that cannot register the listener simply has no back-press hook.
        });
    }
    return disarm;
  } catch {
    // Capability probe: a host without a usable back-press listener simply has no hook.
    return undefined;
  }
}

export function createDesktopBridgeDelegates(
  host: DesktopHostLike | undefined
): DesktopBridgeDelegates | null {
  const shell = detectDesktopShellType(host);
  if (!shell || !host) {
    return null;
  }

  if (shell === 'desktop-electron' && host.electronAPI) {
    const api = host.electronAPI;
    return {
      shell: 'desktop-electron',
      hasBinaryExport: typeof api.exportBinary === 'function',
      hasPrintDocument: typeof api.printDocument === 'function',
      hasStorageBridge: typeof api.invokeStorageBridge === 'function',
      exportBinary:
        typeof api.exportBinary === 'function'
          ? async (options) => {
              const bytes = toUint8Array(options.bytes);
              const res = await api.exportBinary!({
                filename: options.filename,
                mimeType: options.mimeType,
                mode: options.mode,
                base64Data: bytesToBase64Pure(bytes),
                byteLength: bytes.byteLength,
              });
              if (typeof res === 'boolean') {
                return res
                  ? { ok: true, handledBy: 'native-desktop' }
                  : { ok: false, handledBy: 'error', error: 'Electron export returned false' };
              }
              return {
                ok: Boolean(res?.ok),
                handledBy: res?.ok ? 'native-desktop' : 'error',
                ...(res?.error ? { error: res.error } : {}),
              };
            }
          : undefined,
      printDocument:
        typeof api.printDocument === 'function'
          ? async (options) => Boolean(await api.printDocument!(options))
          : undefined,
      invokeStorageBridge:
        typeof api.invokeStorageBridge === 'function'
          ? async (operation) => {
              const payloadOp: NativeStorageBridgeOperation =
                operation.data instanceof Uint8Array
                  ? {
                      ...operation,
                      data: bytesToBase64Pure(operation.data),
                      options: { ...(operation.options || {}), dataEncoding: 'base64' },
                    }
                  : operation;
              return api.invokeStorageBridge!(payloadOp);
            }
          : undefined,
      openExternalUrl:
        typeof api.openExternal === 'function'
          ? async (url) => Boolean(await api.openExternal!(url))
          : undefined,
      subscribeBackPressed:
        typeof api.onBackPressed === 'function'
          ? (handler) => api.onBackPressed!(handler)
          : undefined,
    };
  }

  const invokeFn = getTauriInvokeFn(host);
  return {
    shell: 'desktop-tauri',
    hasBinaryExport: Boolean(invokeFn),
    hasPrintDocument: Boolean(invokeFn),
    hasStorageBridge: Boolean(invokeFn),
    exportBinary: invokeFn
      ? async (options) => {
          const bytes = toUint8Array(options.bytes);
          const result = await invokeFn<
            boolean | { ok?: boolean; status?: string; error?: string }
          >('bridge_export_binary', {
            filename: options.filename,
            mimeType: options.mimeType,
            mode: options.mode,
            base64Data: bytesToBase64Pure(bytes),
            byteLength: bytes.byteLength,
          });
          if (typeof result === 'boolean') {
            return result
              ? { ok: true, handledBy: 'native-desktop' }
              : { ok: false, handledBy: 'error', error: 'Tauri export returned false' };
          }
          // Cancel is a quiet no-op: the keeper closed the Save dialog, so there is no error and
          // no failed-save message. The browser shows nothing on cancel either.
          if (result?.status === 'canceled') {
            return { ok: true, handledBy: 'native-desktop', canceled: true };
          }
          const ok = result?.ok !== false;
          return {
            ok,
            handledBy: ok ? 'native-desktop' : 'error',
            ...(result?.error ? { error: result.error } : {}),
          };
        }
      : undefined,
    printDocument: invokeFn
      ? async (options) => {
          const result = await invokeFn<boolean | { ok?: boolean; status?: string; error?: string }>(
            'bridge_print_document',
            {
              title: options.title,
              htmlContent: options.htmlContent,
              orientation: options.orientation,
            }
          );
          // The shell returns `{ ok, status }`: true means the print window opened and asked
          // WebView2 to print, not that the keeper pressed Print. An older boolean still maps.
          if (typeof result === 'boolean') return result;
          return Boolean(result?.ok);
        }
      : undefined,
    invokeStorageBridge: invokeFn
      ? async (operation) => {
          const serializedData =
            operation.data instanceof Uint8Array
              ? bytesToBase64Pure(operation.data)
              : operation.data;
          return invokeFn<NativeStorageBridgeResult>('bridge_storage_op', {
            action: operation.action,
            key: operation.key,
            data: serializedData,
            options: operation.options,
          });
        }
      : undefined,
    openExternalUrl: invokeFn
      ? async (url) => Boolean(await invokeFn<boolean>('bridge_open_external', { url }))
      : undefined,
    subscribeBackPressed:
      typeof host.__TAURI__?.event?.listen === 'function'
        ? (handler) => subscribeTauriBackPress(host, handler) ?? (() => {})
        : undefined,
  };
}
