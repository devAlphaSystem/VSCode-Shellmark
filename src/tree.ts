import * as vscode from 'vscode';
import { type RunState, formatDateTime, outcomeSentence, runState, scheduleSummary } from './format';
import { type SavedCommand, byTitle } from './model';
import type { RunController } from './runs';
import { nextOccurrence } from './schedule';
import type { Store } from './store';

const STATE_WORDS: Record<RunState, string> = {
  running: 'running',
  succeeded: 'last run succeeded',
  failed: 'last run failed',
  stopped: 'stopped',
  none: 'not run yet',
};

function icon(state: RunState): vscode.ThemeIcon {
  switch (state) {
    case 'running':
      return new vscode.ThemeIcon('loading~spin');
    case 'failed':
      return new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'));
    case 'succeeded':
      return new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'));
    default:
      return new vscode.ThemeIcon('terminal');
  }
}

export class CommandTree implements vscode.TreeDataProvider<SavedCommand> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(
    private readonly store: Store,
    private readonly controller: RunController,
    private readonly locale: string,
  ) {}

  refresh(): void {
    this.changed.fire();
  }

  getChildren(element?: SavedCommand): SavedCommand[] {
    if (element || this.store.snapshot.status !== 'ready') return [];
    return byTitle(this.store.snapshot.commands);
  }

  getTreeItem(cmd: SavedCommand): vscode.TreeItem {
    const now = Date.now();
    const run = this.store.snapshot.state.commands[cmd.id]?.run;
    const live = run ? this.controller.live(run, cmd.id) : undefined;
    const state = runState(run, live);
    const summary = scheduleSummary(cmd.schedule, this.locale);
    const description = state === 'running' ? 'Running' : summary;
    const next = cmd.schedule.enabled ? nextOccurrence(cmd.schedule, now) : null;

    const item = new vscode.TreeItem(cmd.title, vscode.TreeItemCollapsibleState.None);
    item.id = cmd.id;
    item.contextValue = 'command';
    item.description = description;
    item.iconPath = icon(state);
    item.command = { command: 'shellmark.edit', title: 'Edit', arguments: [cmd.id] };
    item.tooltip = [
      cmd.title,
      `${summary}.${next === null ? '' : ` Next run: ${formatDateTime(next, this.locale)}.`}`,
      // The tooltip is not refreshed while it is open, so it leaves out how long a run has been going.
      run && live ? `Last run: ${outcomeSentence(run, live)}` : 'Not run yet.',
    ].join('\n');
    item.accessibilityInformation = { label: `${cmd.title}, ${description}, ${STATE_WORDS[state]}` };
    return item;
  }
}
