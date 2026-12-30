import { FileSyncState, localChangedSince, remoteChangedSince } from './syncState';

export type SyncAction = 'upload' | 'download' | 'skip' | 'deleteLocal' | 'deleteRemote';
export type SyncStatus = 'localOnly' | 'remoteOnly' | 'localNewer' | 'remoteNewer' | 'conflict' | 'different';

export interface FileSide {
  size: number;
  /** Epoch milliseconds (0 = unknown). */
  mtime: number;
}

export type SyncDecision =
  /** The file differs: show it with its status and the proposed action. */
  | { kind: 'differs'; status: SyncStatus; action: SyncAction }
  /** No change since the last recorded transfer. */
  | { kind: 'same' }
  /** Never transferred but same size: treated as equal, to be recorded for future comparisons. */
  | { kind: 'sameUntracked' };

/**
 * Decides how to handle a file during sync, given the local side, the remote side
 * and the state recorded at the last transfer (if any).
 */
export function decideSync(local: FileSide | undefined, remote: FileSide | undefined, state: FileSyncState | undefined): SyncDecision {
  if (local && !remote) return { kind: 'differs', status: 'localOnly', action: 'upload' };
  if (!local && remote) return { kind: 'differs', status: 'remoteOnly', action: 'download' };
  if (!local || !remote) return { kind: 'same' };
  if (state) {
    const lc = localChangedSince(state, local.size, local.mtime);
    const rc = remoteChangedSince(state, remote.size, remote.mtime);
    if (!lc && !rc) return { kind: 'same' };
    if (lc && !rc) return { kind: 'differs', status: 'localNewer', action: 'upload' };
    if (!lc && rc) return { kind: 'differs', status: 'remoteNewer', action: 'download' };
    return { kind: 'differs', status: 'conflict', action: 'skip' };
  }
  if (local.size === remote.size) return { kind: 'sameUntracked' };
  return { kind: 'differs', status: 'different', action: remote.mtime > local.mtime ? 'download' : 'upload' };
}
