import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { escapeIcons, plural, signedExitCode } from './format';
import { type RunRecord, type SavedCommand, type ShellId, byTitle, shellLabel } from './model';
import type { RunOutcome } from './runner';
import { endedRecord } from './runs';
import { type Invocation, buildInvocation, interruptedExitCode } from './shells';

const TASK_TYPE = 'shellmark';
const TASK_SOURCE = 'Shellmark';

export type CommandItem = vscode.QuickPickItem & { command: SavedCommand };

/**
 * Where a run from the Explorer happens, as for Open in Integrated Terminal: a folder itself, or the folder of a file.
 * VS Code writes a Windows drive letter in lower case, and the terminal shows it in upper case.
 */
export async function folderFor(fsPath: string): Promise<string> {
  const stat = await fs.stat(fsPath);
  const folder = stat.isDirectory() ? fsPath : path.dirname(fsPath);
  return folder.replace(/^[a-z](?=:\\)/, (drive) => drive.toUpperCase());
}

/**
 * How a run in a terminal ended. VS Code reports no exit code when the terminal was closed or the task terminated, and
 * when the shell could not start, which is the case when it also reported no process.
 */
export function terminalOutcome(shell: ShellId, platform: string, exitCode: number | undefined, started: boolean): RunOutcome {
  if (exitCode === undefined) {
    if (started) return { status: 'stopped', reason: 'user' };
    return { status: 'failed', reason: 'startError', message: `${shellLabel(shell)} could not start. The terminal shows why.` };
  }
  const code = signedExitCode(exitCode);
  if (code === 0) return { status: 'succeeded' };
  if (code === interruptedExitCode(platform)) return { status: 'stopped', reason: 'user' };
  return { status: 'failed', reason: 'exitCode', exitCode: code };
}

/**
 * The task that runs an invocation in `cwd`. Command Prompt needs its arguments exactly as built, and on Windows only a
 * shell execution passes them on unchanged; a process execution quotes them again.
 */
export function taskExecution(invocation: Invocation, cwd: string): vscode.ProcessExecution | vscode.ShellExecution {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(invocation.env)) if (value !== undefined) env[name] = value;
  if (invocation.windowsVerbatimArguments) {
    const shellArgs = invocation.args.slice(0, -1);
    return new vscode.ShellExecution(invocation.args.at(-1) ?? '', { executable: invocation.file, shellArgs, cwd, env });
  }
  return new vscode.ProcessExecution(invocation.file, invocation.args, { cwd, env });
}

/** The saved commands as Quick Pick items, sorted by title as in the list. */
export function commandItems(commands: SavedCommand[]): CommandItem[] {
  return byTitle(commands).map((command) => {
    const [first, ...rest] = command.lines;
    return {
      label: escapeIcons(command.title),
      description: shellLabel(command.shell),
      detail: escapeIcons(rest.length > 0 ? `${first}  (${plural(rest.length, 'more line')})` : first),
      command,
    };
  });
}

interface TerminalRun {
  command: SavedCommand;
  startedAt: number;
  started: boolean;
  cleanup?: () => void;
}

/**
 * Runs saved commands as VS Code tasks, each in a new terminal that stays open after it finishes. These runs leave the
 * command's run state, its last output and its schedule alone.
 */
export class TerminalRuns implements vscode.Disposable {
  private readonly runs = new Map<vscode.TaskExecution, TerminalRun>();
  private readonly listeners: vscode.Disposable[];

  /** `finished` gets the command as it was when its run started. */
  constructor(
    private readonly finished: (command: SavedCommand, record: RunRecord) => void,
    private readonly platform: string = process.platform,
  ) {
    this.listeners = [
      vscode.tasks.onDidStartTaskProcess((event) => {
        const run = this.runs.get(event.execution);
        if (run) run.started = event.processId !== undefined;
      }),
      vscode.tasks.onDidEndTaskProcess((event) => this.processEnded(event.execution, event.exitCode)),
      vscode.tasks.onDidEndTask((event) => this.taskEnded(event.execution)),
    ];
  }

  /**
   * Runs `command` in `folder`, with the command's shell. Resolves once the run has started, or false when the same
   * command already runs in that folder: VS Code runs one instance of a task at a time.
   */
  async start(command: SavedCommand, folder: string): Promise<boolean> {
    const definition = { type: TASK_TYPE, command: command.id, folder };
    const running = vscode.tasks.taskExecutions.some(
      ({ task }) => task.definition.type === TASK_TYPE && task.definition.command === command.id && task.definition.folder === folder,
    );
    if (running) return false;
    // VS Code refuses this, and then reports neither a start nor an end of the task.
    if (command.shell === 'cmd' && folder.startsWith('\\\\')) {
      throw new Error(`Command Prompt cannot run in a network folder such as ${folder}.`);
    }
    const invocation = buildInvocation(command.shell, command.lines, {}, { terminal: true });
    try {
      // VS Code replaces `${...}` in the arguments, folder and environment of a task. For some names, such as
      // `${file}` without an open file, the task fails before it starts and VS Code reports no end of it.
      const values = [invocation.file, ...invocation.args, folder, ...Object.values(invocation.env)];
      const replaced = values.find((value) => value?.includes('${'));
      if (replaced !== undefined) throw new Error(`Cannot run in a terminal, because VS Code would replace the \${...} in ${replaced}.`);
      const task = new vscode.Task(definition, vscode.TaskScope.Workspace, command.title, TASK_SOURCE, taskExecution(invocation, folder));
      task.presentationOptions = {
        reveal: vscode.TaskRevealKind.Always,
        focus: true,
        panel: vscode.TaskPanelKind.New,
        echo: false,
        clear: false,
        showReuseMessage: false,
      };
      const execution = await vscode.tasks.executeTask(task);
      this.runs.set(execution, { command, startedAt: Date.now(), started: false, cleanup: invocation.cleanup });
      return true;
    } catch (error) {
      invocation.cleanup?.();
      throw error;
    }
  }

  /**
   * Leaves the scripts of runs that have not ended. Their terminals can outlive this extension host, when the extension
   * is disabled or updated, and Command Prompt reads each line's script only when it gets there.
   */
  dispose(): void {
    for (const listener of this.listeners) listener.dispose();
    this.runs.clear();
  }

  private processEnded(execution: vscode.TaskExecution, exitCode: number | undefined): void {
    const run = this.runs.get(execution);
    if (!run) return;
    const outcome = terminalOutcome(run.command.shell, this.platform, exitCode, run.started);
    this.finished(run.command, endedRecord('manual', run.startedAt, process.pid, outcome));
  }

  /** The task ends after its process, and also when the process never started. */
  private taskEnded(execution: vscode.TaskExecution): void {
    const run = this.runs.get(execution);
    if (!run) return;
    this.runs.delete(execution);
    run.cleanup?.();
  }
}
