import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import type { SavedCommand, ShellId } from '../../model';
import { startRun } from '../../runner';

const isWindows = process.platform === 'win32';
const shell: ShellId = isWindows ? 'powershell' : 'sh';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-runner-'));
const logFile = path.join(dir, 'runs', 'r.log');
const leftovers: number[] = [];

after(() => {
  for (const pid of leftovers) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const command = (lines: string[], changes: Partial<SavedCommand> = {}): SavedCommand => ({
  id: 'r',
  title: 'Runner test',
  lines,
  shell,
  cwd: '',
  timeLimitMinutes: null,
  schedule: { enabled: false, kind: 'interval', every: 1, unit: 'hours', time: '09:00', days: [], since: 0 },
  runMissed: false,
  onSuccess: { vscodeNotification: false, systemNotification: false, sound: false },
  onFailure: { vscodeNotification: false, systemNotification: false, sound: false },
  revision: 1,
  ...changes,
});

const script = (name: string, source: string) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
};

async function waitFor<T>(read: () => T | undefined, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const readPid = (file: string) => {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text ? Number(text) : undefined;
  } catch {
    return undefined;
  }
};

const isGone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? true : undefined;
  }
};

test('captures output and writes the log', async () => {
  const handle = startRun(command(['echo hello', 'echo world']), { logFile });
  const chunks: string[] = [];
  handle.onOutput((text) => chunks.push(text));
  assert.deepEqual(await handle.done, { status: 'succeeded' });
  assert.match(handle.output, /hello\r?\nworld/);
  assert.equal(chunks.join(''), handle.output);
  assert.equal(fs.readFileSync(logFile, 'utf8'), handle.output);
});

test('a failing line gives its exit code', async () => {
  const handle = startRun(command(['node -e "process.exit(4)"', 'echo never']), { logFile });
  assert.deepEqual(await handle.done, { status: 'failed', reason: 'exitCode', exitCode: 4 });
  assert.doesNotMatch(handle.output, /never/);
});

test('stop ends the whole process tree', async () => {
  const pidFile = path.join(dir, 'grandchild.pid');
  const child = script('grandchild.js', "require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);");
  const handle = startRun(command([`node '${child}' '${pidFile}'`]), { logFile });
  const pid = await waitFor(() => readPid(pidFile));
  leftovers.push(pid);
  await handle.stop('user');
  assert.deepEqual(await handle.done, { status: 'stopped', reason: 'user' });
  assert.equal(await waitFor(() => isGone(pid), 5000), true);
});

test('stop also ends a process that ignores SIGTERM after the shell has exited', async () => {
  const pidFile = path.join(dir, 'stubborn.pid');
  const child = script(
    'stubborn.js',
    "process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);",
  );
  const handle = startRun(command([`node '${child}' '${pidFile}'`]), { logFile });
  const pid = await waitFor(() => readPid(pidFile));
  leftovers.push(pid);
  await handle.stop('user');
  assert.deepEqual(await handle.done, { status: 'stopped', reason: 'user' });
  assert.equal(await waitFor(() => isGone(pid), 5000), true);
});

test('the time limit stops the run and counts as a failure', async () => {
  const handle = startRun(command(['node -e "setTimeout(() => {}, 60000)"'], { timeLimitMinutes: 1 }), {
    logFile,
    timeLimitMs: 1500,
  });
  assert.deepEqual(await handle.done, { status: 'failed', reason: 'timeLimit', minutes: 1 });
});

test('a missing shell fails to start', async () => {
  const emptyDir = fs.mkdtempSync(path.join(dir, 'empty-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  const missing: ShellId = isWindows ? 'pwsh' : 'bash';
  const handle = startRun(command(['echo hi'], { shell: missing }), { logFile, env: { ...env, PATH: emptyDir } });
  const label = isWindows ? 'PowerShell 7 (pwsh)' : 'bash';
  assert.deepEqual(await handle.done, {
    status: 'failed',
    reason: 'startError',
    message: `${label} was not found. Check that it is installed and on your PATH.`,
  });
});

const pwshMissing = isWindows && spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { windowsHide: true }).error !== undefined;

test('a program in the working folder never replaces the shell', { skip: pwshMissing && 'pwsh is not installed' }, async () => {
  const folder = fs.mkdtempSync(path.join(dir, 'planted-'));
  const planted = isWindows ? 'pwsh' : 'bash';
  if (isWindows) fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), path.join(folder, 'pwsh.exe'));
  else fs.writeFileSync(path.join(folder, 'bash'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  const pathKey = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const env = { ...process.env, [pathKey]: `.${path.delimiter}${process.env[pathKey]}` };
  // Node on Windows looks in the working folder unless its own environment has this variable.
  const saved = process.env.NoDefaultCurrentDirectoryInExePath;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  try {
    const line = isWindows ? "Write-Output ('sc-' + 6 * 7)" : 'echo "sc-$((6 * 7))"';
    const handle = startRun(command([line], { shell: planted, cwd: folder }), { logFile, env });
    assert.deepEqual(await handle.done, { status: 'succeeded' });
    assert.match(handle.output, /sc-42/);
  } finally {
    if (saved !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = saved;
  }
});

test('a missing working directory fails to start', async () => {
  const cwd = path.join(dir, 'missing-folder');
  const handle = startRun(command(['echo hi'], { cwd }), { logFile });
  assert.deepEqual(await handle.done, {
    status: 'failed',
    reason: 'startError',
    message: `The working directory ${cwd} does not exist.`,
  });
});

test('a background process that keeps the output open does not keep the run going', async () => {
  const pidFile = path.join(dir, 'background.pid');
  const starter = script(
    'background.js',
    "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true });" +
      " require('fs').writeFileSync(process.argv[2], String(c.pid)); c.unref();",
  );
  const started = Date.now();
  const handle = startRun(command([`node '${starter}' '${pidFile}'`, 'echo after']), { logFile });
  const outcome = await handle.done;
  const pid = readPid(pidFile);
  if (pid) leftovers.push(pid);
  assert.deepEqual(outcome, { status: 'succeeded' });
  assert.match(handle.output, /after/);
  assert.ok(Date.now() - started < 10_000);
});

test('keeps only the tail of very large output', async () => {
  const handle = startRun(command([`node -e "process.stdout.write('x'.repeat(1200000))"`]), { logFile });
  assert.deepEqual(await handle.done, { status: 'succeeded' });
  const note = '[Shellmark] Earlier output was removed to keep the last 1 MB.\n';
  assert.ok(handle.output.startsWith(note));
  assert.ok(handle.output.length <= 1_000_000);
  assert.ok(handle.output.length >= 800_000);
  assert.equal(fs.readFileSync(logFile, 'utf8'), handle.output);
});
