import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { RunRecord, SavedCommand, ShellId } from '../../model';
import { PS_LAUNCHER, buildInvocation, powershellBody } from '../../shells';
import { TerminalRuns, commandItems, folderFor, taskExecution, terminalOutcome } from '../../terminal';
import * as vscode from './vscode';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-terminal-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => vscode.reset());

const command = (shell: ShellId, lines: string[], changes: Partial<SavedCommand> = {}): SavedCommand => ({
  id: 'id-1',
  title: 'Build',
  lines,
  shell,
  cwd: '/elsewhere',
  timeLimitMinutes: 1,
  schedule: { enabled: false, kind: 'interval', every: 1, unit: 'hours', time: '09:00', days: [], since: 0 },
  runMissed: false,
  onSuccess: { vscodeNotification: false, systemNotification: false, sound: false },
  onFailure: { vscodeNotification: true, systemNotification: false, sound: false },
  revision: 1,
  ...changes,
});

/** A TerminalRuns whose finished runs are collected. */
function terminalRuns(platform = 'win32') {
  const finished: { command: SavedCommand; record: RunRecord }[] = [];
  const runs = new TerminalRuns((cmd, record) => finished.push({ command: cmd, record }), platform);
  return { runs, finished };
}

const lastExecution = () => vscode.tasks.taskExecutions.at(-1) as vscode.FakeExecution;

test('a folder runs in itself and a file in its folder', async () => {
  const folder = path.join(dir, 'a b (c) ação');
  fs.mkdirSync(folder);
  const file = path.join(folder, 'package.json');
  fs.writeFileSync(file, '{}');
  assert.equal(await folderFor(folder), folder);
  assert.equal(await folderFor(file), folder);
  await assert.rejects(folderFor(path.join(folder, 'missing')));
  if (process.platform === 'win32') {
    // VS Code passes the drive letter in lower case.
    const lowerDrive = (fsPath: string) => fsPath.charAt(0).toLowerCase() + fsPath.slice(1);
    assert.equal(await folderFor(lowerDrive(file)), folder);
    assert.equal(await folderFor(lowerDrive(folder)), folder);
  }
});

test('outcome of a run in a terminal', () => {
  assert.deepEqual(terminalOutcome('powershell', 'win32', 0, true), { status: 'succeeded' });
  assert.deepEqual(terminalOutcome('cmd', 'win32', 3, true), { status: 'failed', reason: 'exitCode', exitCode: 3 });
  assert.deepEqual(terminalOutcome('cmd', 'win32', 4294967295, true), { status: 'failed', reason: 'exitCode', exitCode: -1 });
  // A closed terminal or a terminated task.
  assert.deepEqual(terminalOutcome('bash', 'linux', undefined, true), { status: 'stopped', reason: 'user' });
  assert.deepEqual(terminalOutcome('pwsh', 'win32', undefined, false), {
    status: 'failed',
    reason: 'startError',
    message: 'PowerShell 7 (pwsh) could not start. The terminal shows why.',
  });
  // Ctrl+C.
  assert.deepEqual(terminalOutcome('cmd', 'win32', 0xc000013a, true), { status: 'stopped', reason: 'user' });
  assert.deepEqual(terminalOutcome('sh', 'darwin', 130, true), { status: 'stopped', reason: 'user' });
  assert.deepEqual(terminalOutcome('cmd', 'win32', 130, true), { status: 'failed', reason: 'exitCode', exitCode: 130 });
});

test('Command Prompt gets its arguments unchanged through a shell execution', () => {
  const invocation = buildInvocation('cmd', ['echo hi'], {}, { terminal: true });
  try {
    const execution = taskExecution(invocation, 'C:\\a b') as unknown as vscode.ShellExecution;
    assert.ok(execution instanceof vscode.ShellExecution);
    assert.equal(execution.commandLine, invocation.args[3]);
    assert.deepEqual(execution.options, { executable: invocation.file, shellArgs: ['/d', '/s', '/c'], cwd: 'C:\\a b', env: {} });
  } finally {
    invocation.cleanup?.();
  }
  const invocationPs = buildInvocation('powershell', ['a'], { GONE: undefined }, { terminal: true });
  const ps = taskExecution(invocationPs, 'C:\\a') as unknown as vscode.ProcessExecution;
  assert.ok(ps instanceof vscode.ProcessExecution);
  assert.deepEqual(ps.args, ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', PS_LAUNCHER]);
  assert.deepEqual(ps.options, { cwd: 'C:\\a', env: { SHELLMARK_SCRIPT: Buffer.from(powershellBody(['a'])).toString('base64') } });
});

test('Quick Pick items show the title, the shell and the first line', () => {
  const items = commandItems([
    command('bash', ['npm test'], { id: 'b', title: 'test' }),
    command('cmd', ['npm ci', 'npm run build', 'npm pack'], { id: 'a', title: 'Build' }),
  ]);
  assert.deepEqual(
    items.map(({ label, description, detail }) => ({ label, description, detail })),
    [
      { label: 'Build', description: 'Command Prompt (cmd)', detail: 'npm ci  (2 more lines)' },
      { label: 'test', description: 'bash', detail: 'npm test' },
    ],
  );
  assert.equal(items[0].command.id, 'a');
  // VS Code would show $(name) as an icon.
  const [item] = commandItems([command('bash', ['echo $(date) $(pwd)', 'cd $(x~spin)'], { title: 'Deploy $(rocket)' })]);
  assert.equal(item.label, 'Deploy \\$(rocket)');
  assert.equal(item.detail, 'echo \\$(date) \\$(pwd)  (1 more line)');
});

test('a run is a task in a new terminal in the folder, and its end runs the actions', async () => {
  const { runs, finished } = terminalRuns();
  const folder = path.join(dir, 'project');
  const cmd = command('powershell', ['node -e "process.exit(3)"']);
  assert.equal(await runs.start(cmd, folder), true);
  const execution = lastExecution();
  const { task } = execution;
  assert.deepEqual(task.definition, { type: 'shellmark', command: 'id-1', folder });
  assert.equal(task.scope, vscode.TaskScope.Workspace);
  assert.equal(task.name, 'Build');
  assert.equal(task.source, 'Shellmark');
  assert.deepEqual(task.presentationOptions, {
    reveal: vscode.TaskRevealKind.Always,
    focus: true,
    panel: vscode.TaskPanelKind.New,
    echo: false,
    clear: false,
    showReuseMessage: false,
  });
  assert.equal((task.execution as vscode.ProcessExecution).options?.cwd, folder, "the folder, not the command's working directory");
  vscode.endTask(execution, 42, 3);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].command, cmd);
  const { record } = finished[0];
  assert.equal(record.status === 'failed' && record.reason === 'exitCode' && record.exitCode, 3);
  assert.equal(record.trigger, 'manual');
  runs.dispose();
});

test('a closed terminal counts as stopped, and a shell that did not start as failed', async () => {
  const { runs, finished } = terminalRuns();
  await runs.start(command('powershell', ['a']), dir);
  vscode.endTask(lastExecution(), 42, undefined);
  await runs.start(command('powershell', ['a']), dir);
  vscode.endTask(lastExecution(), undefined, undefined);
  assert.deepEqual(
    finished.map(({ record }) => record.status),
    ['stopped', 'failed'],
  );
  runs.dispose();
});

test('a command runs once at a time in the same folder', async () => {
  const { runs } = terminalRuns();
  const cmd = command('powershell', ['a']);
  assert.equal(await runs.start(cmd, path.join(dir, 'one')), true);
  assert.equal(await runs.start(cmd, path.join(dir, 'one')), false);
  assert.equal(await runs.start(cmd, path.join(dir, 'two')), true);
  assert.equal(await runs.start(command('powershell', ['a'], { id: 'id-2' }), path.join(dir, 'one')), true);
  vscode.endTask(vscode.tasks.taskExecutions[0], 42, 0);
  assert.equal(await runs.start(cmd, path.join(dir, 'one')), true);
  runs.dispose();
});

for (const shell of ['cmd', 'sh'] as const) {
  test(`${shell}: the temporary folder goes when the task ends, and stays for a run that outlives the extension`, async () => {
    const { runs } = terminalRuns(shell === 'cmd' ? 'win32' : 'linux');
    const scriptFolder = (execution: vscode.FakeExecution) => {
      const run = execution.task.execution;
      const script = run instanceof vscode.ShellExecution ? run.commandLine.slice(2, -2) : run.args[0];
      return path.dirname(script);
    };
    await runs.start(command(shell, ['echo ${HOME}']), dir);
    const ended = scriptFolder(lastExecution());
    assert.equal(fs.existsSync(ended), true);
    vscode.endTask(lastExecution(), 42, 0);
    assert.equal(fs.existsSync(ended), false);
    await runs.start(command(shell, ['echo hi']), dir);
    const running = scriptFolder(lastExecution());
    runs.dispose();
    assert.equal(fs.existsSync(running), true, 'its terminal still reads the scripts');
    fs.rmSync(running, { recursive: true, force: true });
  });
}

test('a folder that VS Code would change, a network folder for Command Prompt, or a shell missing from PATH is refused', async () => {
  const { runs } = terminalRuns();
  // The scripts go to a temporary folder of this test only, and PATH has no shells.
  const temp = path.join(dir, 'temp');
  fs.mkdirSync(temp);
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH };
  Object.assign(process.env, { TEMP: temp, TMP: temp, TMPDIR: temp, PATH: temp });
  try {
    await assert.rejects(runs.start(command('sh', ['echo hi']), path.join(dir, '${userHome}')), /would replace the \$\{\.\.\.\}/);
    await assert.rejects(runs.start(command('cmd', ['echo hi']), '\\\\server\\share\\app'), /network folder/);
    await assert.rejects(runs.start(command('bash', ['echo hi']), dir), {
      message: 'bash was not found. Check that it is installed and on your PATH.',
    });
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.equal(vscode.tasks.taskExecutions.length, 0);
  assert.deepEqual(fs.readdirSync(temp), [], 'no temporary folder is left behind');
  runs.dispose();
});
