import type { Live } from './format';
import type { CommandDraft, FieldErrors, PageCopy, RunRecord, ShellId, StoreStatus } from './model';

export type RunView = RunRecord & { live: Live };

export interface InitMessage extends PageCopy {
  type: 'init';
  platform: string;
  locale: string;
  shells: { id: ShellId; label: string }[];
  id: string;
  storeStatus: StoreStatus;
  run: RunView | null;
  output: string;
}

export interface UpdateMessage {
  type: 'update';
  /** The stored version. Without `conflict` it replaces the draft too; with it, only the saved copy. */
  draft?: CommandDraft;
  since?: number | null;
  revision?: number | null;
  deleted?: boolean;
  storeStatus?: StoreStatus;
  run?: RunView | null;
  output?: string;
  conflict?: true;
  runRefused?: true;
}

export interface SavedMessage {
  type: 'saved';
  draft: CommandDraft;
  since: number;
  revision: number;
}

/** A save that did not happen. A conflict means the first save after a change elsewhere was refused to show it. */
export interface SaveResultMessage {
  type: 'saveResult';
  ok: false;
  errors?: FieldErrors;
  conflict?: 'changed' | 'deleted';
  message?: string;
}

export interface FolderPickedMessage {
  type: 'folderPicked';
  path?: string;
  error?: string;
}

export type HostMessage =
  | InitMessage
  | UpdateMessage
  | SavedMessage
  | SaveResultMessage
  | FolderPickedMessage
  | { type: 'requestSave' }
  /** "Show Output" was chosen in a notification. */
  | { type: 'revealOutput' }
  /** The delete confirmation was closed without deleting. */
  | { type: 'deleteCanceled' };

export type WebviewMessage =
  | { type: 'ready' }
  /** Sent on every change. `conflict` is set when a stored version arrived while the host had not yet heard of the typing. */
  | { type: 'draft'; draft: CommandDraft; conflict?: true }
  | { type: 'save'; draft: CommandDraft }
  | { type: 'run' }
  | { type: 'stop' }
  | { type: 'delete' }
  | { type: 'browse' }
  | { type: 'discard' }
  | { type: 'openDataFile' };

/** What the page keeps with `setState`, so the host can restore it after a reload. */
export type PersistedState = PageCopy & { id: string };
