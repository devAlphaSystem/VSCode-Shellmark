import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, renameSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type CommandDraft, type CommandsFile, type FieldErrors, type SavedCommand, type StateEntry, type StateFile, type StoreStatus, type StoredVersion, isObject, parseCommandsFile, sameVersion, scheduleChanged, validateDraft } from "./model";

export interface Snapshot {
  status: StoreStatus;
  reason?: string;
  commands: SavedCommand[];
  state: StateFile;
}

export type SaveResult = { ok: true; command: SavedCommand } | { ok: false; errors: FieldErrors } | { ok: false; conflict: "changed"; revision: number } | { ok: false; conflict: "deleted" } | { ok: false; message: string };

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 15_000;
const RENAME_RETRIES = 20;
const RUN_STATUSES = ["running", "succeeded", "failed", "stopped"];
export const CANNOT_SAVE = "The data file cannot be read, so changes cannot be saved.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

const DATA_DIR_NAME = ".shellmark";
/** The folder the extension used before it was named Shellmark. */
const OLD_DATA_DIR_NAME = ".vscode-saved-commands";

/**
 * The folder with the commands: `SHELLMARK_DATA_DIR`, or `.shellmark` in the home folder. A folder from before the
 * rename moves to its new name once. If it cannot move, it keeps being used, so no command is lost.
 */
export function dataDirFromEnv(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  if (env.SHELLMARK_DATA_DIR) return env.SHELLMARK_DATA_DIR;
  const dir = path.join(home, DATA_DIR_NAME);
  const old = path.join(home, OLD_DATA_DIR_NAME);
  if (existsSync(dir) || !existsSync(old)) return dir;
  try {
    renameSync(old, dir);
    return dir;
  } catch {
    return existsSync(dir) ? dir : old;
  }
}

/** Replaces `file` with `text` in one step: other readers see the old or the new content, never a mix. */
export async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, text, { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(temp, file);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (attempt < RENAME_RETRIES && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
        await sleep(10 + attempt * 5);
        continue;
      }
      await fs.rm(temp, { force: true });
      throw error;
    }
  }
}

/**
 * Whether the lock directory is held by someone else. On Windows, a lock directory that another process is still
 * removing can be neither created nor opened for a moment, which shows as EPERM.
 */
const lockBusy = (error: unknown) => errorCode(error) === "EEXIST" || (process.platform === "win32" && errorCode(error) === "EPERM");

/**
 * Removes a lock left by a process that died. Two waiters can both see the old lock, and by the time the second one
 * acts, the first may have taken a new lock at the same path. So the lock is first moved to a name only this waiter
 * knows, and removed only if what was moved is still old; a new lock is moved back.
 */
export async function breakStaleLock(lockDir: string): Promise<void> {
  const claimed = `${lockDir}.${randomUUID()}.stale`;
  try {
    await fs.rename(lockDir, claimed);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || lockBusy(error)) return;
    throw error;
  }
  const stat = await fs.stat(claimed);
  if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
    await fs.rm(claimed, { recursive: true, force: true });
    return;
  }
  await fs.rename(claimed, lockDir).catch(() => fs.rm(claimed, { recursive: true, force: true }));
}

const emptyState = (): StateFile => ({ version: 1, commands: {} });
const serialize = (value: CommandsFile | StateFile) => `${JSON.stringify(value, null, 2)}\n`;

function isStateEntry(value: unknown): value is StateEntry {
  if (!isObject(value)) return false;
  if (value.lastOccurrence !== undefined && !Number.isFinite(value.lastOccurrence)) return false;
  if (value.run === undefined) return true;
  const run = value.run;
  return isObject(run) && RUN_STATUSES.includes(run.status as string) && (run.trigger === "manual" || run.trigger === "schedule") && Number.isFinite(run.startedAt) && Number.isInteger(run.ownerPid);
}

/** Runtime state only: anything that does not parse is treated as empty and rewritten on the next locked write. */
export function parseStateFile(text: string): StateFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return emptyState();
  }
  if (!isObject(data) || data.version !== 1 || !isObject(data.commands)) return emptyState();
  const state = emptyState();
  for (const [id, entry] of Object.entries(data.commands)) {
    if (isStateEntry(entry)) state.commands[id] = entry;
  }
  return state;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** Changes whenever the file changes. A file that cannot be checked gets a key too, so the read reports why. */
async function statKey(file: string): Promise<string> {
  try {
    const stat = await fs.stat(file);
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "missing" : `error:${errorCode(error)}`;
  }
}

export class Store extends EventEmitter {
  readonly commandsFile: string;
  readonly stateFile: string;
  private readonly lockDir: string;
  private readonly runsDir: string;
  snapshot: Snapshot = { status: "ready", commands: [], state: emptyState() };
  private fileKeys = "";
  private lockQueue: Promise<unknown> = Promise.resolve();
  private refreshQueue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly dataDir: string,
    private readonly platform: string = process.platform,
  ) {
    super();
    this.commandsFile = path.join(dataDir, "commands.json");
    this.stateFile = path.join(dataDir, "state.json");
    this.lockDir = path.join(dataDir, "lock");
    this.runsDir = path.join(dataDir, "runs");
  }

  logPath(id: string): string {
    return path.join(this.runsDir, `${id}.log`);
  }

  /** Re-reads both files when their stat changed. Emits 'change' and resolves true when it did. */
  refresh(): Promise<boolean> {
    const next = this.refreshQueue.then(() => this.load());
    this.refreshQueue = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<boolean> {
    const keys = (await Promise.all([statKey(this.commandsFile), statKey(this.stateFile)])).join("|");
    if (keys === this.fileKeys) return false;
    this.snapshot = await this.readAll();
    this.fileKeys = keys;
    this.emit("change");
    return true;
  }

  private async readAll(): Promise<Snapshot> {
    const [commandsRead, stateText] = await Promise.all([
      readText(this.commandsFile).then(
        (text) => ({ text }),
        (error: Error) => ({ error }),
      ),
      readText(this.stateFile),
    ]);
    const state = stateText === undefined ? emptyState() : parseStateFile(stateText);
    if ("error" in commandsRead) return { status: "unreadable", reason: commandsRead.error.message, commands: [], state };
    const commandsText = commandsRead.text;
    if (commandsText === undefined) return { status: "ready", commands: [], state };
    const parsed = parseCommandsFile(commandsText, this.platform);
    if (parsed.status === "ready") return { status: "ready", commands: parsed.file.commands, state };
    if (parsed.status === "newer") {
      return { status: "newer", reason: "it was saved by a newer version of Shellmark.", commands: [], state };
    }
    return { status: "unreadable", reason: parsed.reason, commands: [], state };
  }

  /**
   * Saves `draft` over `base`, the stored version it was made from. A new command, or one deleted elsewhere, has no
   * stored version: `base` is null or has a null revision. Any other stored version is a conflict, also a hand edit
   * that kept the revision, and it is checked under the lock so no change can slip in between.
   */
  async saveCommand(id: string, draft: CommandDraft, base: StoredVersion | null, now: number): Promise<SaveResult> {
    const checked = validateDraft(draft, this.platform);
    if (!checked.ok) return { ok: false, errors: checked.errors };
    try {
      return await this.withLock(async (): Promise<SaveResult> => {
        const current = await this.readAll();
        if (current.status !== "ready") return { ok: false, message: CANNOT_SAVE };
        const index = current.commands.findIndex((c) => c.id === id);
        const old = index === -1 ? undefined : current.commands[index];
        if (base && base.revision !== null && !old) return { ok: false, conflict: "deleted" };
        if (old && !(base && sameVersion(base, old))) return { ok: false, conflict: "changed", revision: old.revision };
        const since = old && !scheduleChanged(old.schedule, checked.fields.schedule) ? old.schedule.since : now;
        const command: SavedCommand = {
          id,
          ...checked.fields,
          schedule: { ...checked.fields.schedule, since },
          revision: (old?.revision ?? 0) + 1,
        };
        const commands = [...current.commands];
        if (old) commands[index] = command;
        else commands.push(command);
        await writeAtomic(this.commandsFile, serialize({ version: 1, commands }));
        return { ok: true, command };
      });
    } finally {
      await this.refresh();
    }
  }

  async deleteCommand(id: string): Promise<void> {
    try {
      await this.withLock(async () => {
        const current = await this.readAll();
        if (current.status !== "ready") throw new Error(CANNOT_SAVE);
        const commands = current.commands.filter((c) => c.id !== id);
        if (commands.length !== current.commands.length) {
          await writeAtomic(this.commandsFile, serialize({ version: 1, commands }));
        }
        if (current.state.commands[id]) {
          delete current.state.commands[id];
          await writeAtomic(this.stateFile, serialize(current.state));
        }
      });
      await fs.rm(this.logPath(id), { force: true });
    } finally {
      await this.refresh();
    }
  }

  /**
   * Moves a command to the place of `targetId`, which moves the commands in between one place toward where it was.
   * A null `targetId` moves it to the end. The list is saved in this order, and a new command goes to its end. Nothing
   * changes when either command no longer exists.
   */
  async moveCommand(id: string, targetId: string | null): Promise<void> {
    try {
      await this.withLock(async () => {
        const current = await this.readAll();
        if (current.status !== "ready") throw new Error(CANNOT_SAVE);
        const from = current.commands.findIndex((c) => c.id === id);
        const to = targetId === null ? current.commands.length - 1 : current.commands.findIndex((c) => c.id === targetId);
        if (from === -1 || to === -1 || from === to) return;
        const commands = [...current.commands];
        commands.splice(to, 0, ...commands.splice(from, 1));
        await writeAtomic(this.commandsFile, serialize({ version: 1, commands }));
      });
    } finally {
      await this.refresh();
    }
  }

  /**
   * Runs `fn` on freshly read state under the lock and writes the state back when it changed.
   * `commands` is empty while the commands file cannot be read; entries are then kept as they are.
   */
  async updateState<T>(fn: (state: StateFile, commands: SavedCommand[]) => T): Promise<T> {
    try {
      return await this.withLock(async () => {
        const current = await this.readAll();
        const before = JSON.stringify(current.state);
        const result = fn(current.state, current.commands);
        if (current.status === "ready") {
          for (const id of Object.keys(current.state.commands)) {
            if (!current.commands.some((c) => c.id === id)) delete current.state.commands[id];
          }
        }
        if (JSON.stringify(current.state) !== before) await writeAtomic(this.stateFile, serialize(current.state));
        return result;
      });
    } finally {
      await this.refresh();
    }
  }

  /** Creates an empty commands file when there is none, so it can be opened in an editor. */
  async ensureCommandsFile(): Promise<void> {
    await this.withLock(async () => {
      if ((await readText(this.commandsFile)) === undefined) {
        await writeAtomic(this.commandsFile, serialize({ version: 1, commands: [] }));
      }
    });
    await this.refresh();
  }

  /** Serializes `fn` with this process's other calls and with other processes through a lock directory. */
  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lockQueue.then(() => this.lockAndRun(fn));
    this.lockQueue = next.catch(() => undefined);
    return next;
  }

  private async lockAndRun<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      let refused: unknown;
      try {
        await fs.mkdir(this.lockDir);
        break;
      } catch (error) {
        if (!lockBusy(error)) throw error;
        refused = error;
      }
      try {
        const stat = await fs.stat(this.lockDir);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) await breakStaleLock(this.lockDir);
      } catch (error) {
        if (errorCode(error) !== "ENOENT" && !lockBusy(error)) throw error;
      }
      if (Date.now() > deadline) {
        if (errorCode(refused) !== "EEXIST") throw refused;
        throw new Error("Another window is holding the data lock. Try again.");
      }
      await sleep(10 + Math.random() * 30);
    }
    try {
      return await fn();
    } finally {
      await fs.rm(this.lockDir, { recursive: true, force: true });
    }
  }
}
