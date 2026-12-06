import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as vscode from 'vscode';
import type {
  HostMessage,
  InitMessage,
  PersistedState,
  RunView,
  SaveResultMessage,
  UpdateMessage,
  WebviewMessage,
} from './messages';
import {
  type CommandDraft,
  type PageCopy,
  type SavedCommand,
  type StoreStatus,
  defaultDraft,
  followStored,
  isDraft,
  isObject,
  sameDraft,
  shellsFor,
  toDraft,
} from './model';
import type { RunController } from './runs';
import type { SaveResult, Store } from './store';

const VIEW_TYPE = 'shellmark.editor';
const NEW_TITLE = 'New command';
const OUTPUT_THROTTLE_MS = 250;

type PageState = PersistedState & {
  /** A save was refused to show the conflict, so the next save replaces the other version. */
  conflictShown: boolean;
};

interface Page extends PageState {
  panel: vscode.WebviewPanel;
  /** The webview script is loaded and listening. */
  ready: boolean;
  saving: boolean;
  /** Disposed by a delete, so closing it must not ask to save. */
  closedByDelete: boolean;
  sentStatus?: StoreStatus;
  sentRun: string;
  sentOutput: string;
  logKey: string;
  outputTimer?: NodeJS.Timeout;
  /** The user was shown that the command was deleted, so a save may bring it back. */
  deletionShown: boolean;
  /** Sent right after `init`: why a save failed when the page is reopened, or a request to show the last run. */
  afterInit: HostMessage[];
}

export interface EditorOptions {
  platform: string;
  locale: string;
  loginShell: string;
  /** Resolves true when the command was deleted. */
  confirmDelete(id: string): Promise<boolean>;
}

const isRevision = (value: unknown): value is number | null => value === null || Number.isInteger(value);
const isSince = (value: unknown): value is number | null => value === null || Number.isFinite(value);
const isDirty = (page: PageCopy) => !sameDraft(page.draft, page.savedDraft);

/** A refused save in words, for a prompt that asks again because the page cannot be reopened. */
function refusalText(refused: SaveResultMessage): string {
  if (refused.conflict === 'changed') return 'This command was changed in another window. Save again to replace that version with yours.';
  if (refused.conflict === 'deleted') return 'This command was deleted in another window. Save to keep it.';
  return `Could not save: ${refused.message ?? Object.values(refused.errors ?? {}).join(' ')}`;
}

function parseMessage(raw: unknown): WebviewMessage | undefined {
  if (!isObject(raw)) return undefined;
  switch (raw.type) {
    case 'ready':
    case 'run':
    case 'stop':
    case 'delete':
    case 'browse':
    case 'discard':
    case 'openDataFile':
      return { type: raw.type };
    case 'draft':
      if (!isDraft(raw.draft) || (raw.conflict !== undefined && raw.conflict !== true)) return undefined;
      return raw.conflict ? { type: 'draft', draft: raw.draft, conflict: true } : { type: 'draft', draft: raw.draft };
    case 'save':
      return isDraft(raw.draft) ? { type: 'save', draft: raw.draft } : undefined;
    default:
      return undefined;
  }
}

function parsePersisted(raw: unknown): PersistedState | undefined {
  if (!isObject(raw)) return undefined;
  const { id, isNew, draft, savedDraft, since, revision, deleted, conflict } = raw;
  if (typeof id !== 'string' || !id || typeof isNew !== 'boolean' || !isDraft(draft) || !isDraft(savedDraft)) return undefined;
  if (!isSince(since) || !isRevision(revision) || typeof deleted !== 'boolean' || typeof conflict !== 'boolean') return undefined;
  return { id, isNew, draft, savedDraft, since, revision, deleted, conflict };
}

/** The command pages in the editor area, one per command. */
export class EditorManager implements vscode.WebviewPanelSerializer {
  private readonly pages = new Map<string, Page>();
  deactivating = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly store: Store,
    private readonly controller: RunController,
    private readonly options: EditorOptions,
  ) {}

  open(id?: string): void {
    const existing = id === undefined ? undefined : this.pages.get(id);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    const blank = { deleted: false, conflict: false, conflictShown: false };
    if (id === undefined) {
      const draft = this.newDraft();
      this.attach(this.createPanel(NEW_TITLE), { ...blank, id: randomUUID(), isNew: true, draft, savedDraft: draft, since: null, revision: null });
      return;
    }
    const cmd = this.find(id);
    if (!cmd) return;
    const draft = toDraft(cmd);
    this.attach(this.createPanel(cmd.title), {
      ...blank,
      id,
      isNew: false,
      draft,
      savedDraft: draft,
      since: cmd.schedule.since,
      revision: cmd.revision,
    });
  }

  /** Opens the page of a command with its last run in view. */
  showOutput(id: string): void {
    this.open(id);
    const page = this.pages.get(id);
    if (!page) return;
    // A hidden page is unloaded, so it gets the request once it has loaded again.
    if (page.ready) this.post(page, { type: 'revealOutput' });
    else page.afterInit.push({ type: 'revealOutput' });
  }

  /**
   * Restores a page after a reload, from what its webview saved with `setState`. VS Code restores a tab only when it
   * is first shown, so a page for the same command may have been opened from the list in the meantime.
   */
  async deserializeWebviewPanel(panel: vscode.WebviewPanel, raw: unknown): Promise<void> {
    await this.store.refresh();
    const saved = parsePersisted(raw);
    if (!saved) {
      panel.dispose();
      return;
    }
    const existing = this.pages.get(saved.id);
    // A new command is not stored until it is saved, so only a stored one can be gone.
    const gone = !saved.isNew && this.store.snapshot.status === 'ready' && !this.find(saved.id);
    if (!isDirty(saved) && (existing || gone)) {
      panel.dispose();
      existing?.panel.reveal();
      return;
    }
    // Unsaved changes are never dropped: the restored page takes the place of the other page, which closes as if the
    // user had closed it.
    this.sync(this.attach(panel, { ...saved, conflictShown: false }));
    existing?.panel.dispose();
  }

  /** Sends Ctrl+S or Cmd+S to the active page. */
  requestSave(): void {
    const page = [...this.pages.values()].find((p) => p.panel.active);
    if (page) this.post(page, { type: 'requestSave' });
  }

  /** Closes the page of a command this window just deleted. */
  closeDeleted(id: string): void {
    const page = this.pages.get(id);
    if (!page) return;
    page.closedByDelete = true;
    page.panel.dispose();
  }

  syncAll(): void {
    for (const page of this.pages.values()) this.sync(page);
  }

  /** New output from a run this window owns; the page gets it at most every 250 ms. */
  outputChanged(id: string): void {
    const page = this.pages.get(id);
    if (!page || page.outputTimer) return;
    page.outputTimer = setTimeout(() => {
      page.outputTimer = undefined;
      if (page.ready) this.syncOutput(page);
    }, OUTPUT_THROTTLE_MS);
  }

  private get roots(): vscode.Uri[] {
    return [vscode.Uri.joinPath(this.extensionUri, 'dist'), vscode.Uri.joinPath(this.extensionUri, 'media')];
  }

  private createPanel(title: string): vscode.WebviewPanel {
    return vscode.window.createWebviewPanel(VIEW_TYPE, title, vscode.ViewColumn.Active, {
      enableScripts: true,
      enableFindWidget: true,
      localResourceRoots: this.roots,
    });
  }

  private attach(panel: vscode.WebviewPanel, state: PageState, afterInit?: SaveResultMessage): Page {
    const page: Page = {
      ...state,
      panel,
      ready: false,
      saving: false,
      closedByDelete: false,
      sentRun: '',
      sentOutput: '',
      logKey: '',
      deletionShown: false,
      afterInit: afterInit ? [afterInit] : [],
    };
    this.pages.set(page.id, page);
    panel.webview.options = { enableScripts: true, localResourceRoots: this.roots };
    panel.webview.html = this.html(panel.webview);
    panel.webview.onDidReceiveMessage((raw) => {
      const message = parseMessage(raw);
      if (message) {
        this.handle(page, message).catch((error: Error) => void vscode.window.showErrorMessage(error.message));
      }
    });
    panel.onDidChangeViewState(() => {
      // A hidden webview is unloaded; it sends 'ready' again when it is shown.
      if (!panel.visible) page.ready = false;
    });
    panel.onDidDispose(() => this.disposed(page));
    return page;
  }

  private async handle(page: Page, message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case 'ready':
        page.ready = true;
        this.reconcile(page);
        this.post(page, this.initMessage(page));
        for (const after of page.afterInit.splice(0)) this.post(page, after);
        return;
      case 'draft':
        page.draft = message.draft;
        if (message.conflict) Object.assign(page, { conflict: true, conflictShown: false });
        return;
      case 'save':
        return this.save(page, message.draft);
      case 'run': {
        const result =
          page.isNew || isDirty(page) || page.deleted
            ? 'missing'
            : await this.controller.runManual(page.id).catch((error: Error) => {
                void vscode.window.showErrorMessage(error.message);
                return 'missing' as const;
              });
        // Every answer changes the page's run state, so its Run button is enabled again.
        if (result === 'busy') this.post(page, { type: 'update', runRefused: true });
        else if (result === 'missing') this.post(page, { type: 'update', run: this.runView(page.id) });
        return;
      }
      case 'stop':
        return this.controller.stop(page.id);
      case 'delete':
        if (await this.options.confirmDelete(page.id)) {
          await vscode.commands.executeCommand('shellmark.list.focus');
        } else {
          // Keyboard focus goes back to the page, to its Delete button.
          page.panel.reveal(undefined, false);
          this.post(page, { type: 'deleteCanceled' });
        }
        return;
      case 'browse':
        return this.browse(page);
      case 'discard':
        Object.assign(page, { draft: page.savedDraft, conflict: false, conflictShown: false });
        this.post(page, { type: 'update', draft: page.savedDraft, since: page.since, revision: page.revision });
        return;
      case 'openDataFile':
        await vscode.commands.executeCommand('shellmark.openDataFile');
        return;
    }
  }

  private async save(page: Page, draft: CommandDraft): Promise<void> {
    page.draft = draft;
    const unseen = this.unseenChange(page);
    if (unseen) {
      this.post(page, { type: 'saveResult', ok: false, conflict: unseen });
      return;
    }
    page.saving = true;
    const result = await this.write(page);
    page.saving = false;
    if (result.ok) {
      const { command } = result;
      page.panel.title = command.title;
      this.post(page, { type: 'saved', draft: page.savedDraft, since: command.schedule.since, revision: command.revision });
    }
    this.sync(page);
    // A hidden page drops the message, so the refusal must not count as shown.
    if (!result.ok && page.ready) this.post(page, this.refusal(page, result));
  }

  /** Saves the page's draft. When that works, the stored version becomes the page's saved copy. */
  private async write(page: Page): Promise<SaveResult> {
    // A copy of the version the save was made from: the page can take in a newer one while the save waits for the lock.
    const { draft, savedDraft, since, revision } = page;
    let result: SaveResult;
    try {
      result = await this.store.saveCommand(page.id, draft, { savedDraft, since, revision }, Date.now());
    } catch (error) {
      result = { ok: false, message: (error as Error).message };
    }
    if (result.ok) {
      const { command } = result;
      const saved = toDraft(command);
      Object.assign(page, {
        isNew: false,
        deleted: false,
        conflict: false,
        conflictShown: false,
        savedDraft: saved,
        since: command.schedule.since,
        revision: command.revision,
      });
      // Typing that arrived while saving stays unsaved; the page reports it again after 'saved'.
      if (sameDraft(page.draft, draft)) page.draft = saved;
    }
    return result;
  }

  /**
   * A change elsewhere that the user has not seen: the first save after it is refused to show it, so it is never
   * replaced, or a deletion undone, by a single save.
   */
  private unseenChange(page: Page): 'changed' | 'deleted' | undefined {
    if (page.deleted && !page.deletionShown) {
      page.deletionShown = true;
      return 'deleted';
    }
    if (!page.conflict || page.conflictShown) return undefined;
    page.conflictShown = true;
    return 'changed';
  }

  /** Explains a refused save, once the page has taken in the stored version. */
  private refusal(page: Page, result: Exclude<SaveResult, { ok: true }>): SaveResultMessage {
    const message: SaveResultMessage = { type: 'saveResult', ok: false };
    if ('errors' in result) message.errors = result.errors;
    if ('message' in result) message.message = result.message;
    // When the other version equals the draft, there is nothing left to decide.
    if ('conflict' in result && (result.conflict === 'deleted' || page.conflict)) {
      message.conflict = result.conflict;
      // This refused save showed the change, so the next save replaces it.
      if (result.conflict === 'changed') page.conflictShown = true;
      else page.deletionShown = true;
    }
    return message;
  }

  private async browse(page: Page): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Use Folder',
      title: 'Working directory',
      defaultUri: vscode.Uri.file(os.homedir()),
    });
    const folder = picked?.[0];
    if (!folder) return;
    this.post(
      page,
      folder.scheme === 'file' ? { type: 'folderPicked', path: folder.fsPath } : { type: 'folderPicked', error: 'Choose a folder on this computer.' },
    );
  }

  private disposed(page: Page): void {
    if (this.pages.get(page.id) === page) this.pages.delete(page.id);
    clearTimeout(page.outputTimer);
    if (isDirty(page) && !this.deactivating && !page.closedByDelete) void this.askToSave(page);
  }

  /** `refused` says why the last answer did not save, when the page could not be reopened to show it. */
  private async askToSave(page: Page, refused?: SaveResultMessage): Promise<void> {
    const title = this.find(page.id)?.title ?? page.draft.title;
    const question = page.isNew ? 'Save the new command?' : `Save changes to "${title}"?`;
    const reasons = [
      refused ? refusalText(refused) : '',
      this.pages.has(page.id) ? 'Another page of this command is open, so these changes cannot be reopened.' : '',
    ].filter(Boolean);
    const detail = reasons.length > 0 ? reasons.join(' ') : 'You closed its page with unsaved changes.';
    const choice = await vscode.window.showWarningMessage(question, { modal: true, detail }, 'Save', "Don't Save");
    if (choice === "Don't Save") return;
    if (choice !== 'Save') {
      this.reopen(page, refused);
      return;
    }
    const unseen = this.unseenChange(page);
    if (unseen) {
      this.reopen(page, { type: 'saveResult', ok: false, conflict: unseen });
      return;
    }
    const result = await this.write(page);
    if (result.ok) return;
    this.reconcile(page);
    // The version saved elsewhere can equal the draft, which leaves nothing to save.
    if (isDirty(page)) this.reopen(page, this.refusal(page, result));
  }

  /**
   * Opens a closed page again with its unsaved changes, and shows why a save was refused. While the command has
   * another page, asks again instead, with that reason.
   */
  private reopen(page: Page, refused?: SaveResultMessage): void {
    if (this.deactivating) return;
    if (this.pages.has(page.id)) {
      void this.askToSave(page, refused);
      return;
    }
    const { id, isNew, draft, savedDraft, since, revision, deleted, conflict, conflictShown } = page;
    const title = this.find(id)?.title ?? (isNew ? NEW_TITLE : savedDraft.title);
    this.attach(this.createPanel(title), { id, isNew, draft, savedDraft, since, revision, deleted, conflict, conflictShown }, refused);
  }

  private find(id: string): SavedCommand | undefined {
    return this.store.snapshot.commands.find((c) => c.id === id);
  }

  private newDraft(): CommandDraft {
    return defaultDraft(this.options.platform, this.options.loginShell);
  }

  private runView(id: string): RunView | null {
    const run = this.store.snapshot.state.commands[id]?.run;
    return run ? { ...run, live: this.controller.live(run, id) } : null;
  }

  private post(page: Page, message: HostMessage): void {
    if (page.ready) void page.panel.webview.postMessage(message);
  }

  private initMessage(page: Page): InitMessage {
    const { status } = this.store.snapshot;
    const run = this.runView(page.id);
    page.sentStatus = status;
    page.sentRun = JSON.stringify(run);
    page.logKey = '';
    page.sentOutput = this.controller.output(page.id) ?? this.readLog(page) ?? page.sentOutput;
    page.deletionShown = page.deleted;
    const { id, isNew, draft, savedDraft, since, revision, deleted, conflict } = page;
    return {
      type: 'init',
      platform: this.options.platform,
      locale: this.options.locale,
      shells: shellsFor(this.options.platform),
      id,
      isNew,
      draft,
      savedDraft,
      since,
      revision,
      deleted,
      conflict,
      storeStatus: status,
      run,
      output: page.sentOutput,
    };
  }

  /**
   * Brings the page's state up to date with the store, also while the page is hidden, and returns what changed for
   * the webview. While the data file cannot be read, the page keeps what it had.
   */
  private reconcile(page: Page): UpdateMessage {
    const update: UpdateMessage = { type: 'update' };
    if (this.store.snapshot.status !== 'ready') return update;
    const change = followStored(page, this.find(page.id));
    if (change === 'deleted') {
      Object.assign(update, { deleted: true, revision: null, since: null });
      // A new deletion is shown before a save can bring the command back.
      page.deletionShown = false;
    }
    if (change === 'refreshed' || change === 'conflict') {
      Object.assign(update, { draft: page.savedDraft, since: page.since, revision: page.revision, deleted: false });
    }
    if (change === 'conflict') {
      // A new change elsewhere is shown again before a save can replace it.
      page.conflictShown = false;
      update.conflict = true;
    }
    return update;
  }

  /** Brings a page up to date with the store and the runs; sends only what changed. */
  private sync(page: Page): void {
    if (page.saving) return;
    const update = this.reconcile(page);
    const cmd = this.find(page.id);
    if (cmd && page.panel.title !== cmd.title) page.panel.title = cmd.title;
    // A hidden page gets its whole state in 'init' when it is shown again.
    if (!page.ready) return;
    const { status } = this.store.snapshot;
    if (status !== page.sentStatus) {
      update.storeStatus = status;
      page.sentStatus = status;
    }
    const run = this.runView(page.id);
    const runKey = JSON.stringify(run);
    if (runKey !== page.sentRun) {
      update.run = run;
      page.sentRun = runKey;
    }
    if (update.deleted) page.deletionShown = true;
    if (Object.keys(update).length > 1) this.post(page, update);
    this.syncOutput(page);
  }

  /** Output comes from the run while this window owns it, otherwise from the log, re-read when it changes. */
  private syncOutput(page: Page): void {
    const own = this.controller.output(page.id);
    let output = own;
    if (own === undefined) output = this.readLog(page);
    else page.logKey = '';
    if (output === undefined || output === page.sentOutput) return;
    page.sentOutput = output;
    this.post(page, { type: 'update', output });
  }

  /** The log's text if it changed since the last read, otherwise undefined. */
  private readLog(page: Page): string | undefined {
    const file = this.store.logPath(page.id);
    let key = 'missing';
    try {
      const stat = fs.statSync(file);
      key = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // No log yet.
    }
    if (key === page.logKey) return undefined;
    page.logKey = key;
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'editor.css'));
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'));
    const day = (value: number, name: string) => `<label class="day"><input type="checkbox" value="${value}"><span>${name}</span></label>`;
    const outcome = (group: string, name: string, when: string) =>
      [
        `<th scope="row">${name}</th>`,
        `<td><input type="checkbox" id="${group}-vscodeNotification" aria-label="VS Code notification on ${when}"></td>`,
        `<td><input type="checkbox" id="${group}-systemNotification" aria-label="System notification on ${when}"></td>`,
        `<td><input type="checkbox" id="${group}-sound" aria-label="Sound on ${when}"></td>`,
      ].join('');
    const icon = (shape: string) => `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">${shape}</svg>`;
    /** An info icon whose longer explanation shows on hover or keyboard focus. The text stays in the page for screen readers. */
    const info = (id: string, label: string, text: string) =>
      `<button type="button" class="info" aria-label="${label}" aria-describedby="${id}">${icon('<path fill-rule="evenodd" d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM2.5 8a5.5 5.5 0 1 1 11 0 5.5 5.5 0 0 1-11 0z"/><path d="M7.5 7h1v4h-1zM7.5 4.8h1V6h-1z"/>')}</button>\n          <span id="${id}" role="tooltip" class="tip">${text}</span>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${css}">
  <title>Saved command</title>
</head>
<body>
  <header>
    <div class="bar">
      <h1><input type="text" id="title" placeholder="Title" aria-label="Title" aria-describedby="title-error"></h1>
      <div class="actions">
        <span id="save-state" class="help" aria-live="polite"></span>
        <span id="run-hint" class="help"></span>
        <button type="button" id="run" aria-describedby="run-hint">${icon('<path d="M4.5 2.5v11L13 8z"/>')}Run</button>
        <button type="button" id="stop" class="secondary" hidden>${icon('<rect x="3.5" y="3.5" width="9" height="9" rx="1"/>')}Stop</button>
        <button type="button" id="save" class="secondary">Save</button>
        <button type="button" id="delete" class="secondary" hidden>Delete</button>
      </div>
    </div>
    <p id="title-error" class="error" hidden></p>
    <p id="save-error" class="error" role="alert" hidden></p>
    <div id="banner" class="banner" role="status" tabindex="-1" hidden>
      <span id="banner-text"></span>
      <button type="button" id="banner-action" class="secondary" hidden></button>
    </div>
  </header>
  <main>
    <div id="primary" class="pane">
      <section>
        <h2><label for="commandsText">Commands</label></h2>
        <p id="commandsText-help" class="help">One command per line. The lines run in order in one shell session, and the run stops at the first line that fails.</p>
        <p id="commandsText-cmd-help" class="help" hidden>Command Prompt runs these lines as a batch file, so write %%i instead of %i in for loops.</p>
        <div class="code">
          <div id="gutter" class="gutter" aria-hidden="true"></div>
          <textarea id="commandsText" spellcheck="false" wrap="off" aria-describedby="commandsText-help commandsText-error"></textarea>
        </div>
        <p id="commandsText-error" class="error" hidden></p>
      </section>
      <section id="last-run" aria-labelledby="last-run-heading" hidden>
        <h2 id="last-run-heading">Last run</h2>
        <div class="run-line">
          <p id="run-status" aria-live="polite"></p>
          <p id="run-detail" class="help" hidden></p>
        </div>
        <p id="output-empty" class="help" hidden>The run printed nothing.</p>
        <pre id="output" role="region" tabindex="0" aria-label="Output of the last run" hidden></pre>
      </section>
    </div>
    <div id="settings" class="pane">
      <section aria-labelledby="how-heading">
        <h2 id="how-heading">How it runs</h2>
        <div class="field">
          <label for="shell">Shell</label>
          <select id="shell"></select>
        </div>
        <div class="field">
          <label for="cwd">Working directory</label>
          <p id="cwd-help" class="help">Leave empty to use your home folder.</p>
          <div class="row">
            <input type="text" id="cwd" spellcheck="false" aria-describedby="cwd-help cwd-error">
            <button type="button" id="browse" class="secondary">Browse…</button>
          </div>
          <p id="cwd-error" class="error" hidden></p>
        </div>
        <div class="field">
          <label for="timeLimit">Time limit (minutes)</label>
          <p id="timeLimit-help" class="help">Stop the run if it takes longer. Leave empty for no limit.</p>
          <input type="text" id="timeLimit" inputmode="numeric" aria-describedby="timeLimit-help timeLimit-error">
          <p id="timeLimit-error" class="error" hidden></p>
        </div>
      </section>
      <section aria-labelledby="schedule-heading">
        <div class="head">
          <h2 id="schedule-heading">Schedule</h2>
          <input type="checkbox" role="switch" id="scheduleEnabled" aria-label="Run on a schedule" title="Run on a schedule">
        </div>
        <div id="schedule-details" class="schedule" hidden>
          <div>
            <div class="row">
              <label class="inline"><input type="radio" name="scheduleKind" id="kind-interval" value="interval"> Every</label>
              <input type="text" id="every" inputmode="numeric" aria-label="Interval" aria-describedby="every-error">
              <select id="unit" aria-label="Unit">
                <option value="minutes">minutes</option>
                <option value="hours">hours</option>
              </select>
            </div>
            <p id="every-error" class="error indent" hidden></p>
          </div>
          <div>
            <div class="row">
              <label class="inline"><input type="radio" name="scheduleKind" id="kind-daily" value="daily"> At</label>
              <input type="time" id="time" aria-label="Time" aria-describedby="time-error">
              <span>on</span>
            </div>
            <div id="days" class="days indent" role="group" aria-label="Days" aria-describedby="days-error">
              ${[day(1, 'Mon'), day(2, 'Tue'), day(3, 'Wed'), day(4, 'Thu'), day(5, 'Fri'), day(6, 'Sat'), day(0, 'Sun')].join('\n              ')}
            </div>
            <p id="time-error" class="error indent" hidden></p>
            <p id="days-error" class="error indent" hidden></p>
          </div>
          <div class="tip-row">
            <label class="inline"><input type="checkbox" id="runMissed" aria-describedby="runMissed-help"> Run missed runs when an editor opens</label>
            ${info('runMissed-help', 'About missed runs', 'A run is missed if no VS Code window is open, or the computer is asleep, at the scheduled time. If several runs were missed, the command runs once. When this is off, missed runs are skipped.')}
          </div>
          <p id="schedule-next" class="help"></p>
        </div>
      </section>
      <section aria-labelledby="finish-heading">
        <div class="tip-row">
          <h2 id="finish-heading">When the run finishes</h2>
          ${info('failure-help', 'About failed runs', 'A run fails when a line exits with a non-zero code, the shell cannot start, or the time limit is reached. Stopping a run yourself triggers neither, but Ctrl+C in a PowerShell or Command Prompt terminal can count as a failure.')}
        </div>
        <table class="outcomes" aria-labelledby="finish-heading" aria-describedby="failure-help">
          <thead>
            <tr><td></td><th scope="col">VS Code notification</th><th scope="col">System notification</th><th scope="col">Sound</th></tr>
          </thead>
          <tbody>
            <tr>${outcome('onSuccess', 'Success', 'success')}</tr>
            <tr>${outcome('onFailure', 'Failure', 'failure')}</tr>
          </tbody>
        </table>
      </section>
    </div>
  </main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}
