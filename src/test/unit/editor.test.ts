import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { EditorManager } from '../../editor';
import type { PersistedState } from '../../messages';
import { type CommandDraft, type SavedCommand, defaultDraft, toDraft } from '../../model';
import type { RunController } from '../../runs';
import { Store } from '../../store';
import * as vscode from './vscode';

const PLATFORM = 'linux';
const OTHER_PAGE = 'Another page of this command is open, so these changes cannot be reopened.';
let dir = '';
let store: Store;
let editors: EditorManager;

const draft = (changes: Partial<CommandDraft> = {}): CommandDraft => ({
  ...defaultDraft(PLATFORM, '/bin/sh'),
  title: 'Build',
  commandsText: 'echo hi',
  ...changes,
});

beforeEach(async () => {
  vscode.reset();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-editor-'));
  store = new Store(dir, PLATFORM);
  await store.refresh();
  const controller = { output: () => undefined, live: () => 'mine', runManual: async () => 'missing', stop: async () => undefined };
  editors = new EditorManager(vscode.Uri.file('/extension') as never, store, controller as unknown as RunController, {
    platform: PLATFORM,
    locale: 'en-US',
    loginShell: '/bin/sh',
    confirmDelete: async () => false,
  });
  // As in the extension, every change of the data files reaches the pages.
  store.on('change', () => editors.syncAll());
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

async function stored(): Promise<SavedCommand> {
  const result = await store.saveCommand('a', draft(), null, 1000);
  assert.ok(result.ok);
  return result.command;
}

/** Another window changes the data file; this window notices on its next poll. */
async function elsewhere(change: (other: Store) => Promise<unknown>): Promise<void> {
  const other = new Store(dir, PLATFORM);
  await other.refresh();
  await change(other);
  await store.refresh();
}

/** Opens the page of a command and lets its webview load. */
function openPage(id: string): vscode.FakePanel {
  editors.open(id);
  const panel = vscode.panels.at(-1) as vscode.FakePanel;
  panel.send({ type: 'ready' });
  return panel;
}

/** What a page of `cmd` saved with `setState` before a reload, with the draft `mine`. */
const persisted = (cmd: SavedCommand, mine: CommandDraft): PersistedState => ({
  id: cmd.id,
  isNew: false,
  draft: mine,
  savedDraft: toDraft(cmd),
  since: cmd.schedule.since,
  revision: cmd.revision,
  deleted: false,
  conflict: false,
});

async function until<T>(what: string, read: () => T | undefined | false): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = read();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

test('Save in the close prompt does not bring back a command deleted elsewhere before the page showed the deletion', async () => {
  const cmd = await stored();
  const page = openPage(cmd.id);
  page.send({ type: 'draft', draft: draft({ title: 'Mine' }) });
  page.hide();
  await elsewhere((other) => other.deleteCommand(cmd.id));
  vscode.answers.push('Save');
  page.dispose();
  const reopened = await until('the page to reopen', () => vscode.panels[1]);
  assert.deepEqual(store.snapshot.commands, [], 'the command stays deleted');
  assert.equal(reopened.title, 'Build');
  reopened.send({ type: 'ready' });
  assert.deepEqual(
    reopened.posted.map((m) => [m.type, m.deleted ?? m.conflict]),
    [
      ['init', true],
      ['saveResult', 'deleted'],
    ],
  );
  // The page showed the deletion, so the next Save keeps the command.
  reopened.send({ type: 'save', draft: draft({ title: 'Mine' }) });
  const back = await until('the command to be saved again', () => store.snapshot.commands[0]);
  assert.equal(back.title, 'Mine');
  assert.equal(vscode.prompts.length, 1);
});

test('when a restored page replaces a page with unsaved changes that cannot be saved, the prompt says why', async () => {
  const cmd = await stored();
  const older = openPage(cmd.id);
  older.send({ type: 'draft', draft: draft({ title: '' }) });
  vscode.answers.push('Save', "Don't Save");
  const restored = vscode.window.createWebviewPanel('shellmark.editor', 'Build');
  await editors.deserializeWebviewPanel(restored as never, persisted(cmd, draft({ title: 'Restored' })));
  await until('the second prompt', () => vscode.prompts.length === 2);
  await pause();
  assert.deepEqual(
    vscode.prompts.map((p) => p.detail),
    [OTHER_PAGE, `Could not save: Enter a title. ${OTHER_PAGE}`],
  );
  assert.equal(store.snapshot.commands[0].title, 'Build');
  assert.equal(restored.disposed, false);
  assert.equal(vscode.panels.length, 2, 'no page opened for the replaced changes');
});

test('a change elsewhere reaches the prompt that asks again, before a second Save replaces it', async () => {
  const cmd = await stored();
  const older = openPage(cmd.id);
  older.send({ type: 'draft', draft: draft({ title: 'Older' }) });
  await elsewhere((other) =>
    other.saveCommand(cmd.id, draft({ title: 'Elsewhere' }), { savedDraft: toDraft(cmd), since: cmd.schedule.since, revision: cmd.revision }, 2000),
  );
  vscode.answers.push('Save', 'Save');
  const restored = vscode.window.createWebviewPanel('shellmark.editor', 'Build');
  await editors.deserializeWebviewPanel(restored as never, persisted(cmd, draft({ title: 'Restored' })));
  await until('the save', () => store.snapshot.commands[0].title === 'Older');
  assert.deepEqual(
    vscode.prompts.map((p) => p.detail),
    [OTHER_PAGE, `This command was changed in another window. Save again to replace that version with yours. ${OTHER_PAGE}`],
  );
});

test('an untouched New command page is restored after a reload', async () => {
  const blank = defaultDraft(PLATFORM, '/bin/sh');
  const panel = vscode.window.createWebviewPanel('shellmark.editor', 'New command');
  const state: PersistedState = { id: 'n1', isNew: true, draft: blank, savedDraft: blank, since: null, revision: null, deleted: false, conflict: false };
  await editors.deserializeWebviewPanel(panel as never, state);
  assert.equal(panel.disposed, false);
  panel.send({ type: 'ready' });
  assert.deepEqual(
    panel.posted.map((m) => [m.type, m.isNew]),
    [['init', true]],
  );
});

test('Show Output reaches the page of a command once it has loaded, also when it was closed or in a background tab', async () => {
  const cmd = await stored();
  // The command has no page, so one opens and gets the request when it has loaded.
  editors.showOutput(cmd.id);
  const page = vscode.panels[0];
  assert.equal(page.posted.length, 0);
  page.send({ type: 'ready' });
  // A page in a background tab is unloaded, so it gets the request when it has loaded again.
  page.hide();
  editors.showOutput(cmd.id);
  page.send({ type: 'ready' });
  // A loaded page gets it at once.
  editors.showOutput(cmd.id);
  assert.deepEqual(
    page.posted.map((m) => m.type),
    ['init', 'revealOutput', 'init', 'revealOutput', 'revealOutput'],
  );
  assert.equal(vscode.panels.length, 1);
});

test('a Save right after a hand edit that kept the revision shows the edit instead of replacing it', async () => {
  const cmd = await stored();
  const page = openPage(cmd.id);
  const file = JSON.parse(fs.readFileSync(store.commandsFile, 'utf8'));
  file.commands[0].lines = ['echo edited'];
  fs.writeFileSync(store.commandsFile, JSON.stringify(file));
  page.send({ type: 'save', draft: draft({ title: 'Mine' }) });
  const refused = await until('the save to be refused', () => page.posted.find((m) => m.type === 'saveResult'));
  assert.equal(refused.conflict, 'changed');
  assert.deepEqual(JSON.parse(fs.readFileSync(store.commandsFile, 'utf8')).commands[0].lines, ['echo edited']);
  // The page took in the edited version and showed the conflict, so the next Save replaces it.
  page.send({ type: 'save', draft: draft({ title: 'Mine' }) });
  await until('the save', () => page.posted.some((m) => m.type === 'saved'));
  assert.equal(store.snapshot.commands[0].title, 'Mine');
});

test('a Save waiting for the lock does not replace a version that the page took in while it reloaded', async () => {
  const cmd = await stored();
  const page = openPage(cmd.id);
  // Another window holds the data lock, so the Save waits.
  const lock = path.join(dir, 'lock');
  fs.mkdirSync(lock);
  page.send({ type: 'save', draft: draft({ title: 'Mine' }) });
  // The other window stores a new version, and this window notices on its next poll.
  const file = JSON.parse(fs.readFileSync(store.commandsFile, 'utf8'));
  Object.assign(file.commands[0], { title: 'Elsewhere', revision: 2 });
  fs.writeFileSync(store.commandsFile, JSON.stringify(file));
  await store.refresh();
  // The user switches tabs away and back, which reloads the page.
  page.hide();
  page.reveal();
  page.send({ type: 'ready' });
  fs.rmSync(lock, { recursive: true });
  const answer = await until('the answer to the save', () => page.posted.find((m) => m.type === 'saveResult' || m.type === 'saved'));
  assert.equal(answer.type, 'saveResult');
  assert.equal(answer.conflict, 'changed');
  assert.equal(store.snapshot.commands[0].title, 'Elsewhere');
});

test('a refused save that a hidden page never received does not count as shown', async (t) => {
  const cmd = await stored();
  const page = openPage(cmd.id);
  const save = t.mock.method(store, 'saveCommand');
  // Another window holds the data lock, so the Save waits.
  const lock = path.join(dir, 'lock');
  fs.mkdirSync(lock);
  page.send({ type: 'save', draft: draft({ title: 'Mine' }) });
  // The other window deletes the command, this window notices, and the tab goes to the background.
  fs.writeFileSync(store.commandsFile, JSON.stringify({ version: 1, commands: [] }));
  await store.refresh();
  page.hide();
  fs.rmSync(lock, { recursive: true });
  await save.mock.calls[0].result;
  await pause();
  // The user closes the tab and chooses Save.
  vscode.answers.push('Save');
  page.dispose();
  await until('the answer to the prompt', () => vscode.panels[1] ?? store.snapshot.commands[0]);
  assert.deepEqual(store.snapshot.commands, [], 'the command stays deleted');
  const reopened = vscode.panels[1];
  reopened.send({ type: 'ready' });
  assert.deepEqual(
    reopened.posted.map((m) => [m.type, m.deleted ?? m.conflict]),
    [
      ['init', true],
      ['saveResult', 'deleted'],
    ],
  );
});
