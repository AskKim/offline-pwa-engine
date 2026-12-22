/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Lets Settings talk to the Windows desktop shell's sandbox commands
 * without adding any bytes to the app's startup boot bundle.
 * PART 2 — FOR AI / DEVELOPERS: Content-agnostic Tauri sandbox client
 * (`@engine/bridge/desktopSandboxClient.ts`), split from `desktopBridgeAdapter.ts` so the
 * boot closure stays under its ceiling.
 */

import { getTauriInvokeFn, type DesktopHostLike } from './desktopBridgeAdapter';

export interface DesktopSandboxEntry {
  id: string;
  name: string;
  createdAt: string;
}

export interface DesktopSandboxState {
  ok: boolean;
  isPortable: boolean;
  isAdminTest: boolean;
  productName: string;
  recordsFolderLabel: string;
  activeId: string;
  askOnLaunch: boolean;
  startMinimized: boolean;
  backupOnExit: boolean;
  backupSchedule: string;
  sandboxes: DesktopSandboxEntry[];
  createdId?: string;
  error?: string;
}

export interface DesktopSandboxBackupResult {
  ok: boolean;
  status: 'saved' | 'canceled' | 'failed';
  error?: string;
}

export interface DesktopOpenFolderResult {
  ok: boolean;
  status?: 'opened' | 'failed';
  folder?: string;
  error?: string;
}

export interface DesktopSandboxClient {
  getState: () => Promise<DesktopSandboxState>;
  create: (name: string, switchTo?: boolean) => Promise<DesktopSandboxState>;
  switchTo: (id: string) => Promise<DesktopSandboxState>;
  rename: (id: string, name: string) => Promise<DesktopSandboxState>;
  remove: (id: string) => Promise<DesktopSandboxState>;
  backup: (id: string) => Promise<DesktopSandboxBackupResult>;
  setAskOnLaunch: (askOnLaunch: boolean) => Promise<DesktopSandboxState>;
  setStartMinimized: (startMinimized: boolean) => Promise<DesktopSandboxState>;
  setBackupOnExit: (backupOnExit: boolean) => Promise<DesktopSandboxState>;
  setBackupSchedule: (backupSchedule: 'off' | 'daily') => Promise<DesktopSandboxState>;
  openFolder: (kind: 'backups' | 'logs') => Promise<DesktopOpenFolderResult>;
}

export function createDesktopSandboxClient(
  host: DesktopHostLike | undefined = typeof window !== 'undefined'
    ? (window as unknown as DesktopHostLike)
    : undefined
): DesktopSandboxClient | null {
  const invokeFn = getTauriInvokeFn(host);
  if (!invokeFn) return null;
  return {
    getState: () => invokeFn<DesktopSandboxState>('bridge_sandbox_state'),
    create: (name, switchTo = false) =>
      invokeFn<DesktopSandboxState>('bridge_sandbox_create', { name, switchTo }),
    switchTo: (id) => invokeFn<DesktopSandboxState>('bridge_sandbox_switch', { id }),
    rename: (id, name) => invokeFn<DesktopSandboxState>('bridge_sandbox_rename', { id, name }),
    remove: (id) => invokeFn<DesktopSandboxState>('bridge_sandbox_delete', { id }),
    backup: (id) => invokeFn<DesktopSandboxBackupResult>('bridge_sandbox_backup', { id }),
    setAskOnLaunch: (askOnLaunch) =>
      invokeFn<DesktopSandboxState>('bridge_sandbox_set_ask_on_launch', { askOnLaunch }),
    setStartMinimized: (startMinimized) =>
      invokeFn<DesktopSandboxState>('bridge_sandbox_set_start_minimized', { startMinimized }),
    setBackupOnExit: (backupOnExit) =>
      invokeFn<DesktopSandboxState>('bridge_sandbox_set_backup_on_exit', { backupOnExit }),
    setBackupSchedule: (backupSchedule) =>
      invokeFn<DesktopSandboxState>('bridge_sandbox_set_backup_schedule', { backupSchedule }),
    openFolder: (kind) => invokeFn<DesktopOpenFolderResult>('bridge_shell_open_folder', { kind }),
  };
}
