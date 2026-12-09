import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { type CommandDraft, type RunRecord, type SavedCommand, type StateFile, type StoredVersion, defaultDraft, toDraft } from "../../model";
import { claimOccurrence, ownerAlive } from "../../runs";
import { CANNOT_SAVE, Store, breakStaleLock, dataDirFromEnv, writeAtomic } from "../../store";

const MINUTE = 60_000;
let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-store-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const draft = (changes: Partial<CommandDraft> = {}): CommandDraft => ({
  ...defaultDraft(process.platform, "/bin/sh"),
  title: "Build",
  commandsText: "echo hi",
  ...changes,
});

const scheduled = (changes: Partial<CommandDraft> = {}) => draft({ scheduleEnabled: true, scheduleKind: "interval", every: "1", unit: "minutes", ...changes });

/** The stored version as a page that took in `cmd` holds it. */
const versionOf = (cmd: SavedCommand): StoredVersion => ({ savedDraft: toDraft(cmd), since: cmd.schedule.since, revision: cmd.revision });

/** Saves `d` over `base`, or as a new command when `base` is null. */
async function saved(store: Store, id: string, d: CommandDraft, base: SavedCommand | null, now = 1000): Promise<SavedCommand> {
  const result = await store.saveCommand(id, d, base && versionOf(base), now);
  assert.ok(result.ok, JSON.stringify(result));
  return result.command;
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

test("the data folder is SHELLMARK_DATA_DIR, or .shellmark in the home folder", () => {
  assert.equal(dataDirFromEnv({ SHELLMARK_DATA_DIR: "/data" }, dir), "/data");
  assert.equal(dataDirFromEnv({}, dir), path.join(dir, ".shellmark"));
  assert.equal(fs.existsSync(path.join(dir, ".shellmark")), false, "looking the folder up creates nothing");
});

test("a folder from before the rename moves to .shellmark once, with its files", () => {
  const old = path.join(dir, ".vscode-saved-commands");
  fs.mkdirSync(path.join(old, "runs"), { recursive: true });
  fs.writeFileSync(path.join(old, "commands.json"), '{"version":1,"commands":[]}');
  fs.writeFileSync(path.join(old, "runs", "a.log"), "output");
  const moved = path.join(dir, ".shellmark");

  assert.equal(dataDirFromEnv({}, dir), moved);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.readFileSync(path.join(moved, "commands.json"), "utf8"), '{"version":1,"commands":[]}');
  assert.equal(fs.readFileSync(path.join(moved, "runs", "a.log"), "utf8"), "output");
  assert.equal(dataDirFromEnv({}, dir), moved, "a second look changes nothing");
});

test("an existing .shellmark folder is used and the old folder is left alone", () => {
  const old = path.join(dir, ".vscode-saved-commands");
  fs.mkdirSync(old);
  fs.mkdirSync(path.join(dir, ".shellmark"));
  assert.equal(dataDirFromEnv({}, dir), path.join(dir, ".shellmark"));
  assert.equal(fs.existsSync(old), true);
});

test("saves commands with an atomic replace", async () => {
  const store = new Store(dir);
  await store.refresh();
  const command = await saved(store, "a", draft(), null, 5000);
  assert.equal(command.revision, 1);
  assert.equal(command.schedule.since, 5000);
  const text = fs.readFileSync(store.commandsFile, "utf8");
  assert.ok(text.endsWith("}\n"));
  assert.deepEqual(readJson(store.commandsFile), { version: 1, commands: [command] });
  assert.deepEqual(store.snapshot.commands, [command]);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
    [],
  );
  await writeAtomic(path.join(dir, "x.txt"), "one");
  await writeAtomic(path.join(dir, "x.txt"), "two");
  assert.equal(fs.readFileSync(path.join(dir, "x.txt"), "utf8"), "two");
});

test("refresh reports changes only once", async () => {
  const store = new Store(dir);
  let changes = 0;
  store.on("change", () => changes++);
  assert.equal(await store.refresh(), true, "the first refresh loads the files");
  assert.equal(await store.refresh(), false);
  await saved(store, "a", draft(), null);
  assert.equal(changes, 2);
  assert.equal(await store.refresh(), false);
  fs.writeFileSync(store.commandsFile, `${JSON.stringify({ version: 1, commands: [] })}\n`);
  assert.equal(await store.refresh(), true);
  assert.deepEqual(store.snapshot.commands, []);
});

test("conflicts: changed and deleted", async () => {
  const store = new Store(dir);
  const first = await saved(store, "a", draft(), null);
  const second = await saved(store, "a", draft({ title: "Build 2" }), first);
  assert.equal(second.revision, 2);
  assert.deepEqual(await store.saveCommand("a", draft({ title: "Stale" }), versionOf(first), 2000), { ok: false, conflict: "changed", revision: 2 });
  assert.deepEqual(await store.saveCommand("a", draft({ title: "Twin" }), null, 2000), { ok: false, conflict: "changed", revision: 2 });
  assert.deepEqual(await store.saveCommand("gone", draft(), versionOf(second), 2000), { ok: false, conflict: "deleted" });
  const back = await store.saveCommand("gone", draft(), { ...versionOf(second), since: null, revision: null }, 2000);
  assert.equal(back.ok && back.command.revision, 1);
  const overwrite = await saved(store, "a", draft({ title: "Mine" }), second);
  assert.equal(overwrite.title, "Mine");
  assert.deepEqual(await store.saveCommand("a", draft({ title: "" }), versionOf(overwrite), 2000), { ok: false, errors: { title: "Enter a title." } });
});

test("a hand edit that kept the revision is not replaced by a save made before a refresh saw it", async () => {
  const store = new Store(dir);
  const cmd = await saved(store, "a", draft(), null);
  const file = readJson(store.commandsFile);
  file.commands[0].lines = ["echo edited"];
  fs.writeFileSync(store.commandsFile, JSON.stringify(file));
  assert.deepEqual(await store.saveCommand("a", draft({ title: "Mine" }), versionOf(cmd), 2000), { ok: false, conflict: "changed", revision: 1 });
  assert.deepEqual(readJson(store.commandsFile).commands[0].lines, ["echo edited"]);
  const edited = store.snapshot.commands[0];
  assert.deepEqual(edited.lines, ["echo edited"]);
  assert.equal((await saved(store, "a", draft({ title: "Mine" }), edited)).revision, 2);
});

test("since resets only when the schedule changes", async () => {
  const store = new Store(dir);
  const first = await saved(store, "a", scheduled(), null, 1000);
  assert.equal(first.schedule.since, 1000);
  const renamed = await saved(store, "a", scheduled({ title: "Renamed" }), first, 2000);
  assert.equal(renamed.schedule.since, 1000);
  const changed = await saved(store, "a", scheduled({ title: "Renamed", every: "2" }), renamed, 3000);
  assert.equal(changed.schedule.since, 3000);
  const paused = await saved(store, "a", scheduled({ title: "Renamed", every: "2", scheduleEnabled: false }), changed, 4000);
  assert.equal(paused.schedule.since, 4000);
});

test("a corrupt or newer commands file is never overwritten", async () => {
  for (const [text, status] of [
    ['{ "version": 1, "commands": [', "unreadable"],
    ['{ "version": 2, "commands": [] }', "newer"],
  ] as const) {
    fs.mkdirSync(dir, { recursive: true });
    const store = new Store(dir);
    fs.writeFileSync(store.commandsFile, text);
    fs.writeFileSync(store.stateFile, JSON.stringify({ version: 1, commands: { x: { lastOccurrence: 5 } } }));
    await store.refresh();
    assert.equal(store.snapshot.status, status);
    assert.ok(store.snapshot.reason);
    assert.deepEqual(await store.saveCommand("a", draft(), null, 1000), { ok: false, message: CANNOT_SAVE });
    await assert.rejects(store.deleteCommand("x"), new Error(CANNOT_SAVE));
    await assert.rejects(store.moveCommand("x", null), new Error(CANNOT_SAVE));
    await store.updateState((state) => {
      state.commands.y = { lastOccurrence: 6 };
    });
    assert.equal(fs.readFileSync(store.commandsFile, "utf8"), text);
    assert.deepEqual(readJson(store.stateFile).commands, { x: { lastOccurrence: 5 }, y: { lastOccurrence: 6 } });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the list recovers when the file is fixed", async () => {
  const store = new Store(dir);
  fs.writeFileSync(store.commandsFile, "not json");
  await store.refresh();
  assert.equal(store.snapshot.status, "unreadable");
  assert.match(store.snapshot.reason ?? "", /^Invalid JSON: /);
  fs.writeFileSync(store.commandsFile, '{"version": 1, "commands": []}');
  await store.refresh();
  assert.equal(store.snapshot.status, "ready");
});

test("a commands file that cannot be read at all makes the store unreadable instead of failing", async () => {
  const store = new Store(dir);
  fs.mkdirSync(store.commandsFile);
  assert.equal(await store.refresh(), true);
  assert.equal(store.snapshot.status, "unreadable");
  assert.match(store.snapshot.reason ?? "", /EISDIR/);
  assert.deepEqual(await store.saveCommand("a", draft(), null, 1000), { ok: false, message: CANNOT_SAVE });
  fs.rmdirSync(store.commandsFile);
  fs.writeFileSync(store.commandsFile, '{"version": 1, "commands": []}');
  await store.refresh();
  assert.equal(store.snapshot.status, "ready");
});

test("a corrupt state file is treated as empty and rewritten", async () => {
  const store = new Store(dir);
  await saved(store, "a", draft(), null);
  fs.writeFileSync(store.stateFile, "{oops");
  await store.refresh();
  assert.deepEqual(store.snapshot.state, { version: 1, commands: {} });
  await store.updateState((state) => {
    state.commands.a = { lastOccurrence: 7 };
  });
  assert.deepEqual(readJson(store.stateFile), { version: 1, commands: { a: { lastOccurrence: 7 } } });
});

test("updateState drops entries of commands that no longer exist and skips unchanged writes", async () => {
  const store = new Store(dir);
  await saved(store, "a", draft(), null);
  await store.updateState((state) => {
    state.commands.a = { lastOccurrence: 1 };
    state.commands.ghost = { lastOccurrence: 2 };
  });
  assert.deepEqual(Object.keys(readJson(store.stateFile).commands), ["a"]);
  const before = fs.statSync(store.stateFile).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await store.updateState(() => "unchanged"), "unchanged");
  assert.equal(fs.statSync(store.stateFile).mtimeMs, before);
});

test("deleteCommand removes the command, its state and its log", async () => {
  const store = new Store(dir);
  await saved(store, "a", draft(), null);
  await saved(store, "b", draft({ title: "Other" }), null);
  await store.updateState((state) => {
    state.commands.a = { lastOccurrence: 1 };
  });
  fs.mkdirSync(path.dirname(store.logPath("a")), { recursive: true });
  fs.writeFileSync(store.logPath("a"), "output");
  await store.deleteCommand("a");
  assert.deepEqual(
    store.snapshot.commands.map((c) => c.id),
    ["b"],
  );
  assert.equal(store.snapshot.state.commands.a, undefined);
  assert.equal(fs.existsSync(store.logPath("a")), false);
});

test("moveCommand puts a command in the place of another, or at the end, and keeps its revision", async () => {
  const store = new Store(dir);
  for (const id of ["a", "b", "c", "d"]) await saved(store, id, draft({ title: id }), null);
  const order = () => readJson(store.commandsFile).commands.map((c: SavedCommand) => c.id);
  assert.deepEqual(order(), ["a", "b", "c", "d"], "new commands go to the end");

  await store.moveCommand("a", "c");
  assert.deepEqual(order(), ["b", "c", "a", "d"], "moved down, it goes after the target");
  await store.moveCommand("d", "c");
  assert.deepEqual(order(), ["b", "d", "c", "a"], "moved up, it goes before the target");
  await store.moveCommand("b", null);
  assert.deepEqual(order(), ["d", "c", "a", "b"]);
  assert.deepEqual(
    store.snapshot.commands.map((c) => c.id),
    ["d", "c", "a", "b"],
  );
  assert.ok(store.snapshot.commands.every((c) => c.revision === 1));

  const before = fs.statSync(store.commandsFile).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await store.moveCommand("b", null);
  await store.moveCommand("c", "c");
  await store.moveCommand("gone", "a");
  await store.moveCommand("a", "gone");
  assert.equal(fs.statSync(store.commandsFile).mtimeMs, before, "a move that changes nothing writes nothing");
});

test("a stale lock is broken", async () => {
  const store = new Store(dir);
  const lock = path.join(dir, "lock");
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 20_000);
  fs.utimesSync(lock, old, old);
  const started = Date.now();
  await saved(store, "a", draft(), null);
  assert.ok(Date.now() - started < 2000);
  assert.equal(fs.existsSync(lock), false);
});

test("breaking a stale lock leaves a lock that another waiter took in the meantime", async () => {
  const lock = path.join(dir, "lock");
  fs.mkdirSync(lock);
  await breakStaleLock(lock);
  assert.deepEqual(fs.readdirSync(dir), ["lock"]);
  const old = new Date(Date.now() - 20_000);
  fs.utimesSync(lock, old, old);
  await breakStaleLock(lock);
  assert.deepEqual(fs.readdirSync(dir), []);
  await breakStaleLock(lock);
});

test("a fresh lock makes the save wait", async () => {
  const store = new Store(dir);
  const lock = path.join(dir, "lock");
  fs.mkdirSync(lock);
  setTimeout(() => fs.rmSync(lock, { recursive: true, force: true }), 400);
  const started = Date.now();
  await saved(store, "a", draft(), null);
  assert.ok(Date.now() - started >= 350);
});

test("a lock folder that can never be created is reported as itself, after waiting without spinning", { timeout: 30_000 }, async (t) => {
  const store = new Store(dir);
  const lock = path.join(dir, "lock");
  const mkdir = fs.promises.mkdir;
  let attempts = 0;
  t.mock.method(fs.promises, "mkdir", (async (target: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (target !== lock) return mkdir(target, options);
    attempts++;
    throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${lock}'`), { code: "EPERM" });
  }) as typeof mkdir);
  const started = Date.now();
  await assert.rejects(
    store.withLock(async () => "taken"),
    (error: NodeJS.ErrnoException) => error.code === "EPERM",
  );
  assert.ok(attempts <= (Date.now() - started) / 5 + 1, `${attempts} attempts`);
});

test("8 processes claim each due occurrence exactly once", { timeout: 180_000 }, async () => {
  const store = new Store(dir);
  for (let i = 0; i < 50; i++) await saved(store, `c${String(i).padStart(2, "0")}`, scheduled({ title: `C${i}` }), null, 0);
  const now = MINUTE + 1000;
  const worker = path.join(__dirname, "claim-worker.js");
  const outputs = await Promise.all(
    Array.from(
      { length: 8 },
      () =>
        new Promise<string[]>((resolve, reject) => {
          const child = spawn(process.execPath, [worker, dir, String(now)], { stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          let err = "";
          child.stdout.on("data", (chunk) => (out += chunk));
          child.stderr.on("data", (chunk) => (err += chunk));
          child.on("error", reject);
          child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
        }),
    ),
  );
  const claims = outputs.flat();
  assert.equal(claims.length, 50);
  assert.equal(new Set(claims).size, 50);
  assert.equal(fs.readFileSync(path.join(dir, "counter.txt"), "utf8"), "400");
  const state: StateFile = readJson(store.stateFile);
  for (const id of claims) {
    assert.equal(state.commands[id].lastOccurrence, MINUTE);
    assert.equal(state.commands[id].run?.trigger, "schedule");
  }
});

test("claimOccurrence: missed runs, overlap and dead owners", () => {
  const store = new Store(dir);
  const command = (changes: Partial<SavedCommand> = {}): SavedCommand => ({
    id: "a",
    title: "A",
    lines: ["echo"],
    shell: "sh",
    cwd: "",
    timeLimitMinutes: null,
    schedule: { enabled: true, kind: "interval", every: 1, unit: "minutes", time: "09:00", days: [], since: 0 },
    runMissed: false,
    onSuccess: { vscodeNotification: false, systemNotification: false, sound: false },
    onFailure: { vscodeNotification: false, systemNotification: false, sound: false },
    revision: 1,
    ...changes,
  });
  const fresh = (): StateFile => ({ version: 1, commands: {} });
  const nobody = () => false;

  const everyFive = { ...command().schedule, every: 5 };
  const late = fresh();
  assert.equal(claimOccurrence(late, command({ schedule: everyFive }), 5 * MINUTE + 61_000, 1, nobody), "skipped");
  assert.deepEqual(late.commands.a, { lastOccurrence: 5 * MINUTE });
  assert.equal(claimOccurrence(late, command({ schedule: everyFive }), 5 * MINUTE + 62_000, 1, nobody), "none");

  const caughtUp = fresh();
  assert.equal(claimOccurrence(caughtUp, command({ schedule: everyFive, runMissed: true }), 20 * MINUTE + 61_000, 1, nobody), "run");
  assert.equal(caughtUp.commands.a.lastOccurrence, 20 * MINUTE);
  assert.equal(claimOccurrence(fresh(), command({ schedule: { ...command().schedule, enabled: false } }), 2 * MINUTE, 1, nobody), "none");

  fs.mkdirSync(path.dirname(store.logPath("a")), { recursive: true });
  fs.writeFileSync(store.logPath("a"), "");
  const alive = (run: RunRecord | undefined) => run?.status === "running" && ownerAlive(run, store.logPath("a"));
  const running = (ownerPid: number): StateFile => ({
    version: 1,
    commands: { a: { lastOccurrence: 0, run: { status: "running", trigger: "manual", startedAt: 1, ownerPid } } },
  });

  const busy = running(process.pid);
  assert.equal(claimOccurrence(busy, command(), MINUTE + 1000, 99, alive), "overlap");
  assert.equal(busy.commands.a.lastOccurrence, MINUTE);
  assert.equal(busy.commands.a.run?.ownerPid, process.pid);

  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid as number;
  const orphan = running(deadPid);
  assert.equal(claimOccurrence(orphan, command(), MINUTE + 1000, 99, alive), "run");
  assert.deepEqual(orphan.commands.a.run, { status: "running", trigger: "schedule", startedAt: MINUTE + 1000, ownerPid: 99 });

  const old = new Date(Date.now() - 11 * MINUTE);
  fs.utimesSync(store.logPath("a"), old, old);
  assert.equal(claimOccurrence(running(process.pid), command(), MINUTE + 1000, 99, alive), "run");
});
