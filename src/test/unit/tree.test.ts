import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { type SavedCommand, defaultDraft } from "../../model";
import type { RunController } from "../../runs";
import { CANNOT_SAVE, Store } from "../../store";
import { CommandTree } from "../../tree";
import * as vscode from "./vscode";

const PLATFORM = "linux";
let dir = "";
let store: Store;
let tree: CommandTree;

/** Saves commands whose ids are their titles, in this order. */
beforeEach(async () => {
  vscode.reset();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-tree-"));
  store = new Store(dir, PLATFORM);
  for (const title of ["Zeta", "alpha", "Mid"]) {
    const result = await store.saveCommand(title, { ...defaultDraft(PLATFORM, "/bin/sh"), title, commandsText: "echo hi" }, null, 1000);
    assert.ok(result.ok);
  }
  tree = new CommandTree(store, {} as RunController, "en-US");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const titles = () => tree.getChildren().map((cmd) => cmd.title);
const command = (id: string) => store.snapshot.commands.find((cmd) => cmd.id === id) as SavedCommand;

/** Drags a command within the list and drops it on another, or below the last one when `targetId` is null. */
async function drag(id: string, targetId: string | null): Promise<void> {
  const data = new vscode.DataTransfer();
  tree.handleDrag([command(id)], data as never);
  await tree.handleDrop(targetId === null ? undefined : command(targetId), data as never);
}

test("the list shows commands in the order they were saved, not by title", () => {
  assert.deepEqual(titles(), ["Zeta", "alpha", "Mid"]);
});

test("a command dropped on another takes its place, and dropped below the last one goes to the end", async () => {
  await drag("Zeta", "Mid");
  assert.deepEqual(titles(), ["alpha", "Mid", "Zeta"]);
  await drag("Zeta", "alpha");
  assert.deepEqual(titles(), ["Zeta", "alpha", "Mid"]);
  await drag("Zeta", null);
  assert.deepEqual(titles(), ["alpha", "Mid", "Zeta"]);
});

test("Move Up and Move Down show only where the command can move, and move it one place", async () => {
  assert.deepEqual(
    tree.getChildren().map((cmd) => tree.getTreeItem(cmd).contextValue),
    ["command moveDown", "command moveUp moveDown", "command moveUp"],
  );
  await tree.moveBy("Zeta", -1);
  await tree.moveBy("Mid", 1);
  assert.deepEqual(titles(), ["Zeta", "alpha", "Mid"], "the first cannot move up and the last cannot move down");
  await tree.moveBy("Zeta", 1);
  assert.deepEqual(titles(), ["alpha", "Zeta", "Mid"]);
  await tree.moveBy("Mid", -1);
  assert.deepEqual(titles(), ["alpha", "Mid", "Zeta"]);
});

test("a move that cannot be saved says why", async () => {
  fs.writeFileSync(store.commandsFile, "{ not json");
  await tree.moveBy("alpha", 1);
  assert.deepEqual(vscode.errors, [CANNOT_SAVE]);
  assert.equal(fs.readFileSync(store.commandsFile, "utf8"), "{ not json");
});
