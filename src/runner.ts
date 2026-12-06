import { type ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { signedExitCode } from './format';
import type { SavedCommand } from './model';
import { buildInvocation, expandCwd, notFoundMessage, sanitizeEnv, windowsDir } from './shells';
import { writeAtomic } from './store';

export type StopReason = 'user' | 'windowClosed';

export type RunOutcome =
  | { status: 'succeeded' }
  | { status: 'failed'; reason: 'exitCode'; exitCode: number }
  | { status: 'failed'; reason: 'signal'; signal: string }
  | { status: 'failed'; reason: 'timeLimit'; minutes: number }
  | { status: 'failed'; reason: 'startError'; message: string }
  | { status: 'stopped'; reason: StopReason };

export interface RunHandle {
  readonly output: string;
  onOutput(listener: (text: string) => void): void;
  /** Ends the process tree. Resolves when the run has finished. */
  stop(reason: StopReason): Promise<void>;
  readonly done: Promise<RunOutcome>;
}

export interface RunOptions {
  logFile: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  /** Tests only: replaces the command's time limit, in milliseconds. */
  timeLimitMs?: number;
}

const MAX_OUTPUT = 1_000_000;
const KEPT_OUTPUT = 800_000;
const TRUNCATED_NOTE = '[Shellmark] Earlier output was removed to keep the last 1 MB.\n';
const DRAIN_MS = 500;
const FLUSH_MS = 1000;
const HEARTBEAT_MS = 30_000;
const KILL_GRACE_MS = 3000;
const GROUP_POLL_MS = 100;

/** Whether any process of the group `pgid` still exists. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Ends `pid` and everything it started. On macOS and Linux that is its process group, which can outlive the shell. */
export async function killTree(pid: number, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'win32') {
    await new Promise<void>((resolve) => {
      const taskkill = spawn(path.win32.join(windowsDir(), 'System32', 'taskkill.exe'), ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      taskkill.on('error', () => resolve());
      taskkill.on('exit', () => resolve());
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + KILL_GRACE_MS;
  while (groupAlive(pid)) {
    if (Date.now() >= deadline) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // The group ended meanwhile.
      }
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
  }
}

export function startRun(cmd: SavedCommand, options: RunOptions): RunHandle {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const listeners: ((text: string) => void)[] = [];
  let output = '';
  let outputChanged = false;
  let child: ChildProcess | undefined;
  let hasExited = false;
  let stopReason: StopReason | undefined;
  let timedOut = false;

  const append = (text: string) => {
    if (!text) return;
    output += text;
    if (output.length > MAX_OUTPUT) output = TRUNCATED_NOTE + output.slice(-KEPT_OUTPUT);
    outputChanged = true;
    for (const listener of listeners) listener(text);
  };

  // Flushes run one after another, so an older write never lands after a newer one.
  let flushing = Promise.resolve();
  const flush = () => {
    flushing = flushing.then(async () => {
      if (!outputChanged) return;
      outputChanged = false;
      await writeAtomic(options.logFile, output).catch(() => {
        outputChanged = true;
      });
    });
    return flushing;
  };

  const execute = async (): Promise<RunOutcome> => {
    await fs.mkdir(path.dirname(options.logFile), { recursive: true, mode: 0o700 });
    await writeAtomic(options.logFile, '');
    const cwd = expandCwd(cmd.cwd, home, platform);
    const isFolder = await fs.stat(cwd).then(
      (stat) => stat.isDirectory(),
      () => false,
    );
    if (!isFolder) return { status: 'failed', reason: 'startError', message: `The working directory ${cwd} does not exist.` };
    if (stopReason) return { status: 'stopped', reason: stopReason };

    const invocation = buildInvocation(cmd.shell, cmd.lines, sanitizeEnv(env));
    try {
      return await new Promise<RunOutcome>((resolve) => {
        let settled = false;
        let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        let startError: NodeJS.ErrnoException | undefined;
        const stdoutDecoder = new TextDecoder('utf-8');
        const stderrDecoder = new TextDecoder('utf-8');
        const timers: NodeJS.Timeout[] = [];

        const finish = () => {
          if (settled) return;
          settled = true;
          for (const timer of timers) clearTimeout(timer);
          child?.stdout?.destroy();
          child?.stderr?.destroy();
          append(stdoutDecoder.decode() + stderrDecoder.decode());
          resolve(outcome());
        };

        const outcome = (): RunOutcome => {
          if (stopReason) return { status: 'stopped', reason: stopReason };
          if (timedOut) return { status: 'failed', reason: 'timeLimit', minutes: cmd.timeLimitMinutes ?? 0 };
          if (startError) {
            const message = startError.code === 'ENOENT' ? notFoundMessage(cmd.shell) : startError.message;
            return { status: 'failed', reason: 'startError', message };
          }
          if (exit?.code === 0) return { status: 'succeeded' };
          if (exit && exit.code !== null) return { status: 'failed', reason: 'exitCode', exitCode: signedExitCode(exit.code) };
          return { status: 'failed', reason: 'signal', signal: exit?.signal ?? 'an unknown signal' };
        };

        child = spawn(invocation.file, invocation.args, {
          cwd,
          env: invocation.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: platform !== 'win32',
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        });
        child.stdout?.on('data', (chunk: Buffer) => append(stdoutDecoder.decode(chunk, { stream: true })));
        child.stderr?.on('data', (chunk: Buffer) => append(stderrDecoder.decode(chunk, { stream: true })));
        child.on('error', (error: NodeJS.ErrnoException) => {
          startError = error;
          hasExited = true;
          finish();
        });
        child.on('exit', (code, signal) => {
          exit = { code, signal };
          hasExited = true;
          // A background process can keep the output pipes open after the shell exits.
          timers.push(setTimeout(finish, DRAIN_MS));
        });
        child.on('close', finish);

        const limitMs = options.timeLimitMs ?? (cmd.timeLimitMinutes === null ? undefined : cmd.timeLimitMinutes * 60_000);
        if (limitMs !== undefined) {
          timers.push(
            setTimeout(() => {
              if (hasExited || !child?.pid) return;
              timedOut = true;
              void killTree(child.pid, platform);
            }, limitMs),
          );
        }
      });
    } finally {
      invocation.cleanup?.();
    }
  };

  const flushTimer = setInterval(() => void flush(), FLUSH_MS);
  const heartbeatTimer = setInterval(() => {
    const now = new Date();
    void fs.utimes(options.logFile, now, now).catch(() => undefined);
  }, HEARTBEAT_MS);

  const done = execute()
    .catch((error: Error): RunOutcome => ({ status: 'failed', reason: 'startError', message: error.message }))
    .then(async (result) => {
      clearInterval(flushTimer);
      clearInterval(heartbeatTimer);
      outputChanged = true;
      await flush();
      return result;
    });

  return {
    get output() {
      return output;
    },
    onOutput(listener) {
      listeners.push(listener);
    },
    async stop(reason) {
      // A second request while stopping only waits for the first one.
      if (hasExited || stopReason) {
        await done;
        return;
      }
      stopReason = reason;
      if (child?.pid) await killTree(child.pid, platform);
      await done;
    },
    done,
  };
}
