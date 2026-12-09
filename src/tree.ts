import * as vscode from "vscode";
import { type RunState, formatDateTime, outcomeSentence, runState, scheduleSummary } from "./format";
import type { SavedCommand } from "./model";
import type { RunController } from "./runs";
import { nextOccurrence } from "./schedule";
import type { Store } from "./store";

const STATE_WORDS: Record<RunState, string> = {
  running: "running",
  succeeded: "last run succeeded",
  failed: "last run failed",
  stopped: "stopped",
  none: "not run yet",
};

function icon(state: RunState): vscode.ThemeIcon {
  switch (state) {
    case "running":
      return new vscode.ThemeIcon("loading~spin");
    case "failed":
      return new vscode.ThemeIcon("error", new vscode.ThemeColor("errorForeground"));
    case "succeeded":
      return new vscode.ThemeIcon("pass", new vscode.ThemeColor("testing.iconPassed"));
    default:
      return new vscode.ThemeIcon("terminal");
  }
}

/** The data type of this list's own drags, so a drop takes only commands dragged within the list. */
const DRAG_TYPE = "application/vnd.code.tree.shellmark.list";

export class CommandTree implements vscode.TreeDataProvider<SavedCommand>, vscode.TreeDragAndDropController<SavedCommand> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly dragMimeTypes: readonly string[] = [];
  readonly dropMimeTypes: readonly string[] = [DRAG_TYPE];

  constructor(
    private readonly store: Store,
    private readonly controller: RunController,
    private readonly locale: string,
  ) {}

  refresh(): void {
    this.changed.fire();
  }

  getChildren(element?: SavedCommand): SavedCommand[] {
    if (element || this.store.snapshot.status !== "ready") return [];
    return this.store.snapshot.commands;
  }

  handleDrag(source: readonly SavedCommand[], data: vscode.DataTransfer): void {
    data.set(DRAG_TYPE, new vscode.DataTransferItem(source.map((cmd) => cmd.id)));
  }

  /** A command dropped on another takes its place. Dropped below the last one, it goes to the end. */
  async handleDrop(target: SavedCommand | undefined, data: vscode.DataTransfer): Promise<void> {
    const [id] = (data.get(DRAG_TYPE)?.value ?? []) as string[];
    if (id) await this.move(id, target?.id ?? null);
  }

  /** Moves a command one place up (-1) or down (1). */
  async moveBy(id: string, by: -1 | 1): Promise<void> {
    const commands = this.store.snapshot.commands;
    const index = commands.findIndex((c) => c.id === id);
    const target = index === -1 ? undefined : commands[index + by];
    if (target) await this.move(id, target.id);
  }

  private async move(id: string, targetId: string | null): Promise<void> {
    try {
      await this.store.moveCommand(id, targetId);
    } catch (error) {
      void vscode.window.showErrorMessage((error as Error).message);
    }
  }

  getTreeItem(cmd: SavedCommand): vscode.TreeItem {
    const commands = this.store.snapshot.commands;
    const index = commands.findIndex((c) => c.id === cmd.id);
    const now = Date.now();
    const run = this.store.snapshot.state.commands[cmd.id]?.run;
    const live = run ? this.controller.live(run, cmd.id) : undefined;
    const state = runState(run, live);
    const summary = scheduleSummary(cmd.schedule, this.locale);
    const description = state === "running" ? "Running" : summary;
    const next = cmd.schedule.enabled ? nextOccurrence(cmd.schedule, now) : null;

    const item = new vscode.TreeItem(cmd.title, vscode.TreeItemCollapsibleState.None);
    item.id = cmd.id;
    item.contextValue = `command${index > 0 ? " moveUp" : ""}${index !== -1 && index < commands.length - 1 ? " moveDown" : ""}`;
    item.description = description;
    item.iconPath = icon(state);
    item.command = { command: "shellmark.edit", title: "Edit", arguments: [cmd.id] };
    item.tooltip = [cmd.title, `${summary}.${next === null ? "" : ` Next run: ${formatDateTime(next, this.locale)}.`}`, run && live ? `Last run: ${outcomeSentence(run, live)}` : "Not run yet."].join("\n");
    item.accessibilityInformation = { label: `${cmd.title}, ${description}, ${STATE_WORDS[state]}` };
    return item;
  }
}
