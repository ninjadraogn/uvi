// Fork build hygiene: auto-updater network checks are permanently disabled.

export type UpdatesStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error';

export interface UpdatesState {
  status: UpdatesStatus;
  version: string | null;
}

const DISABLED_STATE: UpdatesState = { status: 'idle', version: null };

export function getUpdatesState(): UpdatesState {
  return DISABLED_STATE;
}

export function installUpdateNow(): void {
  // No-op: auto-updater stripped in hardened fork.
}

export function initUpdater(): void {
  // No-op: auto-updater stripped in hardened fork.
}
