import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Live } from './format';
import type { RunRecord, SavedCommand, StateFile } from './model';
import { type RunHandle, type RunOutcome, type StopReason, startRun } from './runner';
import { latestOccurrence } from './schedule';
import type { Snapshot, Store } from './store';

/** An occurrence handled more than this late counts as missed. */
export const GRACE_MS = 60_000;
/** An unfocused window waits this long, so a focused window claims the occurrence first. */
const UNFOCUSED_DELAY_MS = 3000;
/** A run whose log has not been written for this long belongs to a window that is gone. */
const STALE_LOG_MS = 600_000;

export type ClaimResult = 'none' | 'skipped' | 'overlap' | 'run';

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether another process that owns a run is still working on it. */
export function ownerAlive(run: RunRecord, logFile: string, now = Date.now()): boolean {
  if (!pidAlive(run.ownerPid)) return false;
  try {
    return now - fs.statSync(logFile).mtimeMs < STALE_LOG_MS;
  } catch {
    return false;
  }
}

export function endedRecord(trigger: RunRecord['trigger'], startedAt: number, ownerPid: number, outcome: RunOutcome): RunRecord {
  return { trigger, startedAt, ownerPid, finishedAt: Date.now(), ...outcome } as RunRecord;
}

/**
 * The command whose actions follow a finished run: the saved one, so changes made during the run apply, or the one
 * that started while the data file cannot be read. None when the command was deleted during the run.
 */
export function commandForActions(snapshot: Snapshot, started: SavedCommand): SavedCommand | undefined {
  if (snapshot.status !== 'ready') return started;
  return snapshot.commands.find((c) => c.id === started.id);
}

/**
 * Decides, under the store lock, what to do with the command's latest due occurrence, and records it.
 * `isRunning` tells whether a run of the command is still going, given its stored record.
 */
export function claimOccurrence(
  state: StateFile,
  cmd: SavedCommand,
  now: number,
  ownerPid: number,
  isRunning: (run: RunRecord | undefined) => boolean,
): ClaimResult {
  if (!cmd.schedule.enabled) return 'none';
  const due = latestOccurrence(cmd.schedule, now);
  const entry = state.commands[cmd.id] ?? {};
  if (due === null || (entry.lastOccurrence !== undefined && due <= entry.lastOccurrence)) return 'none';
  state.commands[cmd.id] = { ...entry, lastOccurrence: due };
  if (now - due > GRACE_MS && !cmd.runMissed) return 'skipped';
  if (isRunning(entry.run)) return 'overlap';
  state.commands[cmd.id].run = { status: 'running', trigger: 'schedule', startedAt: now, ownerPid };
  return 'run';
}

interface OwnedRun {
  startedAt: number;
  /** Set once the process has started. The run is registered earlier, in the locked step that records it. */
  handle?: RunHandle;
  finished?: Promise<void>;
}

/**
 * Starts, stops and schedules runs for one window. Events: 'output'(id, text), 'finished'(cmd, record), 'changed'().
 */
export class RunController extends EventEmitter {
  private readonly owned = new Map<string, OwnedRun>();
  private ticking = false;

  constructor(
    private readonly store: Store,
    readonly pid = process.pid,
  ) {
    super();
  }

  isAlive(run: RunRecord, id: string): boolean {
    if (run.ownerPid === this.pid) return this.owned.get(id)?.startedAt === run.startedAt;
    return ownerAlive(run, this.store.logPath(id));
  }

  live(run: RunRecord, id: string): Live {
    if (run.ownerPid === this.pid && this.owned.get(id)?.startedAt === run.startedAt) return 'mine';
    return this.isAlive(run, id) ? 'other' : 'dead';
  }

  /** The output of a run this window owns, or undefined. */
  output(id: string): string | undefined {
    return this.owned.get(id)?.handle?.output;
  }

  isRunning(id: string): boolean {
    return this.busy(id, this.store.snapshot.state.commands[id]?.run);
  }

  async runManual(id: string): Promise<'started' | 'busy' | 'missing'> {
    const now = Date.now();
    const result = await this.store
      .updateState((state, commands) => {
        const cmd = commands.find((c) => c.id === id);
        if (!cmd) return 'missing' as const;
        if (this.busy(id, state.commands[id]?.run)) return 'busy' as const;
        this.register(cmd, now);
        state.commands[id] = { ...state.commands[id], run: { status: 'running', trigger: 'manual', startedAt: now, ownerPid: this.pid } };
        return cmd;
      })
      .catch((error: Error) => {
        this.unregister(id, now);
        throw error;
      });
    if (typeof result === 'string') return result;
    this.start(result, now, 'manual');
    return 'started';
  }

  async tick(now: number, focused: boolean): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const snapshot = this.store.snapshot;
      for (const [id, own] of this.owned) {
        const run = snapshot.state.commands[id]?.run;
        const deleted = snapshot.status === 'ready' && !snapshot.commands.some((c) => c.id === id);
        const stopRequested = run?.status === 'running' && run.stopRequested && run.startedAt === own.startedAt;
        if (deleted || stopRequested) void own.handle?.stop('user');
      }
      if (snapshot.status !== 'ready') return;
      for (const cmd of snapshot.commands) {
        if (!cmd.schedule.enabled) continue;
        const due = latestOccurrence(cmd.schedule, now);
        const last = snapshot.state.commands[cmd.id]?.lastOccurrence;
        if (due === null || (last !== undefined && due <= last)) continue;
        if (!focused && now - due < UNFOCUSED_DELAY_MS) continue;
        const claimed = await this.store
          .updateState((state, commands) => {
            const fresh = commands.find((c) => c.id === cmd.id);
            if (!fresh) return undefined;
            if (claimOccurrence(state, fresh, now, this.pid, (run) => this.busy(cmd.id, run)) !== 'run') return undefined;
            this.register(fresh, now);
            return fresh;
          })
          .catch((error: Error) => {
            this.unregister(cmd.id, now);
            throw error;
          });
        if (claimed) this.start(claimed, now, 'schedule');
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Stops a run of this window, or asks the window that owns it to stop it. */
  async stop(id: string): Promise<void> {
    const handle = this.owned.get(id)?.handle;
    // The stored request also makes every window, this one included, show that the run is stopping.
    const request = this.store.updateState((state) => {
      const run = state.commands[id]?.run;
      if (run?.status === 'running') run.stopRequested = true;
    });
    if (!handle) return request;
    await Promise.all([
      request.catch((error: Error) => console.error(`Shellmark could not record a stop request: ${error.message}`)),
      handle.stop('user'),
    ]);
  }

  /** Stops every run this window owns and waits until their records are written. */
  async stopAll(reason: StopReason): Promise<void> {
    await Promise.all(
      [...this.owned.values()].map(async (own) => {
        await own.handle?.stop(reason);
        await own.finished;
      }),
    );
  }

  /** Whether a run of the command is going, given its stored record. */
  private busy(id: string, run: RunRecord | undefined): boolean {
    return this.owned.has(id) || (run?.status === 'running' && this.isAlive(run, id));
  }

  /**
   * Called inside the locked step that records a new run, so this window counts as its live owner from the moment
   * any window can read the record. A fresh, empty log tells other windows the same.
   */
  private register(cmd: SavedCommand, startedAt: number): void {
    const logFile = this.store.logPath(cmd.id);
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(logFile, '', { mode: 0o600 });
    this.owned.set(cmd.id, { startedAt });
  }

  /** Undoes `register` when the record could not be written. */
  private unregister(id: string, startedAt: number): void {
    const own = this.owned.get(id);
    if (own && !own.handle && own.startedAt === startedAt) this.owned.delete(id);
  }

  private start(cmd: SavedCommand, startedAt: number, trigger: RunRecord['trigger']): void {
    const handle = startRun(cmd, { logFile: this.store.logPath(cmd.id) });
    handle.onOutput((text) => this.emit('output', cmd.id, text));
    const finished = handle.done.then((outcome) => this.finish(cmd, startedAt, trigger, outcome));
    this.owned.set(cmd.id, { startedAt, handle, finished });
    this.emit('changed');
  }

  /** `started` is the command as it was when the run started. */
  private async finish(started: SavedCommand, startedAt: number, trigger: RunRecord['trigger'], outcome: RunOutcome): Promise<void> {
    const { id } = started;
    const record = endedRecord(trigger, startedAt, this.pid, outcome);
    try {
      await this.store.updateState((state) => {
        const entry = state.commands[id];
        if (entry?.run && entry.run.ownerPid === this.pid && entry.run.startedAt === startedAt) entry.run = record;
      });
    } catch (error) {
      console.error(`Shellmark could not record the end of a run: ${(error as Error).message}`);
    } finally {
      this.owned.delete(id);
      this.emit('changed');
    }
    const current = commandForActions(this.store.snapshot, started);
    if (current) {
      this.emit('finished', current, record);
      return;
    }
    // The command was deleted while it ran: the last flush wrote its log again.
    fs.rmSync(this.store.logPath(id), { force: true });
  }
}
