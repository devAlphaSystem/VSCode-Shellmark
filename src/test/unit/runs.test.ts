import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Live } from '../../format';
import { type CommandDraft, type RunRecord, type SavedCommand, defaultDraft, toDraft } from '../../model';
import { RunController, commandForActions } from '../../runs';
import { Store } from '../../store';

const isWindows = process.platform === 'win32';
const sleepLine = (seconds: number) => (isWindows ? `Start-Sleep -Seconds ${seconds}` : `sleep ${seconds}`);
let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-runs-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const draft = (lines: string[]): CommandDraft => ({
  ...defaultDraft(process.platform, '/bin/sh'),
  shell: isWindows ? 'powershell' : 'sh',
  title: 'Run test',
  commandsText: lines.join('\n'),
});

async function setup(lines: string[]) {
  const store = new Store(dir);
  await store.refresh();
  const saved = await store.saveCommand('a', draft(lines), null, Date.now());
  assert.ok(saved.ok, JSON.stringify(saved));
  const controller = new RunController(store);
  const finished = new Promise<[SavedCommand, RunRecord]>((resolve) => {
    controller.once('finished', (cmd: SavedCommand, record: RunRecord) => resolve([cmd, record]));
  });
  return { store, controller, finished };
}

test('a run belongs to this window from the moment it is recorded', async () => {
  const { store, controller, finished } = await setup(['echo hi']);
  // Another window sees the same files under another process id.
  const otherWindow = new RunController(store, process.pid + 1);
  const seen: [Live, Live][] = [];
  store.on('change', () => {
    const run = store.snapshot.state.commands.a?.run;
    if (run?.status === 'running') seen.push([controller.live(run, 'a'), otherWindow.live(run, 'a')]);
  });
  const results = await Promise.all([controller.runManual('a'), controller.runManual('a')]);
  assert.deepEqual(results.sort(), ['busy', 'started'], 'a second Run started while the first was being recorded');
  await finished;
  assert.ok(seen.length > 0);
  for (const [mine, other] of seen) {
    assert.equal(mine, 'mine');
    assert.equal(other, 'other');
  }
});

test('Stop on a run of this window records the request, so every window shows that it is stopping', async () => {
  const { store, controller, finished } = await setup([sleepLine(30)]);
  let requested = false;
  store.on('change', () => {
    const run = store.snapshot.state.commands.a?.run;
    if (run?.status === 'running' && run.stopRequested) requested = true;
  });
  assert.equal(await controller.runManual('a'), 'started');
  await controller.stop('a');
  const [, record] = await finished;
  assert.equal(requested, true);
  assert.equal(record.status, 'stopped');
  assert.equal(record.status === 'stopped' && record.reason, 'user');
});

test('a run that ends while the data file cannot be read still reports its outcome', async () => {
  const { store, controller, finished } = await setup([sleepLine(2)]);
  assert.equal(await controller.runManual('a'), 'started');
  fs.writeFileSync(store.commandsFile, 'not json');
  const [cmd, record] = await finished;
  assert.equal(store.snapshot.status, 'unreadable');
  assert.equal(cmd.id, 'a');
  assert.equal(cmd.title, 'Run test');
  assert.equal(record.status, 'succeeded');
});

test('actions after a run follow the saved command, none follow a deleted one, and the started one stands in for an unreadable file', async () => {
  const store = new Store(dir);
  await store.refresh();
  const saved = await store.saveCommand('a', draft(['echo hi']), null, Date.now());
  assert.ok(saved.ok);
  const started = saved.command;
  const base = { savedDraft: toDraft(started), since: started.schedule.since, revision: started.revision };
  const changed = await store.saveCommand('a', { ...draft(['echo hi']), title: 'Changed' }, base, Date.now());
  assert.ok(changed.ok, JSON.stringify(changed));
  assert.equal(commandForActions(store.snapshot, started)?.title, 'Changed');
  await store.deleteCommand('a');
  assert.equal(commandForActions(store.snapshot, started), undefined);
  fs.writeFileSync(store.commandsFile, 'not json');
  await store.refresh();
  assert.equal(store.snapshot.status, 'unreadable');
  assert.equal(commandForActions(store.snapshot, started), started);
});
