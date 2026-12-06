import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type CommandDraft, type RunRecord, type SavedCommand, type ShellId, defaultDraft } from '../../model';
import { interruptedExitCode } from '../../shells';
import { Store, dataDirFromEnv } from '../../store';

const isWindows = process.platform === 'win32';
const MINUTE = 60_000;
const noActions = { vscodeNotification: false, systemNotification: false, sound: false };
const echo = (text: string) => (isWindows ? `Write-Output "${text}"` : `echo "${text}"`);
const electronVariable = isWindows ? '$env:ELECTRON_RUN_AS_NODE' : '$ELECTRON_RUN_AS_NODE';
const longSleep = isWindows ? 'Start-Sleep -Seconds 120' : 'sleep 120';
const pad = (n: number) => String(n).padStart(2, '0');

const draft = (title: string, lines: string[], changes: Partial<CommandDraft> = {}): CommandDraft => ({
  ...defaultDraft(process.platform, '/bin/sh'),
  shell: isWindows ? 'powershell' : 'sh',
  title,
  commandsText: lines.join('\n'),
  onSuccess: noActions,
  onFailure: noActions,
  ...changes,
});

async function waitFor<T>(what: string, read: () => T | undefined | Promise<T | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const activeWebviewTab = () => {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  return tab?.input instanceof vscode.TabInputWebview ? tab : undefined;
};

suite('Shellmark', () => {
  const store = new Store(dataDirFromEnv());
  const created: string[] = [];

  const save = async (d: CommandDraft, now: number): Promise<SavedCommand> => {
    const id = randomUUID();
    const result = await store.saveCommand(id, d, null, now);
    assert.ok(result.ok, JSON.stringify(result));
    created.push(id);
    return result.command;
  };

  const entry = async (id: string) => {
    await store.refresh();
    return store.snapshot.state.commands[id];
  };

  const finishedRun = (id: string, ms = 30_000) =>
    waitFor<RunRecord>(
      'the run to finish',
      async () => {
        const run = (await entry(id))?.run;
        return run && run.status !== 'running' ? run : undefined;
      },
      ms,
    );

  teardown(async () => {
    for (const id of created.splice(0)) await store.deleteCommand(id);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('activates on startup', async () => {
    const extension = vscode.extensions.getExtension('local.shellmark');
    assert.ok(extension);
    await waitFor('activation', () => extension.isActive || undefined);
  });

  test('registers its commands and opens its view', async () => {
    const commands = await vscode.commands.getCommands(true);
    const ids = ['new', 'edit', 'delete', 'openDataFile', 'saveEditor', 'runHere'].map((name) => `shellmark.${name}`);
    for (const id of ids) assert.ok(commands.includes(id), id);
    await vscode.commands.executeCommand('workbench.view.extension.shellmark');
  });

  test('New Command opens the editor page', async () => {
    await vscode.commands.executeCommand('shellmark.new');
    const tab = await waitFor('the page', activeWebviewTab, 10_000);
    assert.equal(tab.label, 'New command');
    assert.equal((tab.input as vscode.TabInputWebview).viewType, 'mainThreadWebview-shellmark.editor');
  });

  test('a scheduled run succeeds with a clean environment', async () => {
    const lines = [echo('scheduled-ok'), echo(`ERAN=[${electronVariable}]`)];
    const cmd = await save(draft('Scheduled', lines, { scheduleEnabled: true, every: '1', unit: 'minutes' }), Date.now() - 57_000);
    const run = await finishedRun(cmd.id);
    const log = fs.readFileSync(store.logPath(cmd.id), 'utf8');
    assert.equal(run.status, 'succeeded', log);
    assert.equal(run.trigger, 'schedule');
    assert.match(log, /scheduled-ok/);
    assert.match(log, /ERAN=\[\]/);
  });

  for (const runMissed of [false, true]) {
    test(`a missed daily run is ${runMissed ? 'run once' : 'skipped'}`, async () => {
      const due = new Date(Date.now() - 5 * MINUTE);
      const expected = new Date(due.getFullYear(), due.getMonth(), due.getDate(), due.getHours(), due.getMinutes()).getTime();
      const schedule = { scheduleEnabled: true, scheduleKind: 'daily' as const, time: `${pad(due.getHours())}:${pad(due.getMinutes())}` };
      const cmd = await save(draft(`Missed ${runMissed}`, [echo('missed')], { ...schedule, runMissed }), Date.now() - 24 * 60 * MINUTE);
      const handled = await waitFor('the occurrence to be handled', async () => (await entry(cmd.id))?.lastOccurrence);
      assert.equal(handled, expected);
      if (!runMissed) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        assert.equal((await entry(cmd.id))?.run, undefined);
        return;
      }
      const run = await finishedRun(cmd.id);
      assert.equal(run.status, 'succeeded');
      assert.equal(run.trigger, 'schedule');
      await new Promise((resolve) => setTimeout(resolve, 5000));
      assert.equal((await entry(cmd.id))?.run?.startedAt, run.startedAt, 'it ran only once');
    });
  }

  test('a stop requested from another window stops the run', async () => {
    const cmd = await save(draft('Long', [longSleep], { scheduleEnabled: true, every: '1', unit: 'minutes' }), Date.now() - 58_000);
    await waitFor('the run to start', async () => ((await entry(cmd.id))?.run?.status === 'running' ? true : undefined));
    await store.updateState((state) => {
      const run = state.commands[cmd.id]?.run;
      if (run?.status === 'running') run.stopRequested = true;
    });
    const run = await finishedRun(cmd.id, 15_000);
    assert.equal(run.status, 'stopped');
    assert.equal(run.status === 'stopped' && run.reason, 'user');
  });

  test('Edit opens a page titled with the command', async () => {
    const cmd = await save(draft('Edit me', [echo('hi')]), Date.now());
    const tab = await waitFor(
      'the page',
      async () => {
        await vscode.commands.executeCommand('shellmark.edit', cmd.id);
        const active = activeWebviewTab();
        return active?.label === 'Edit me' ? active : undefined;
      },
      10_000,
    );
    assert.equal((tab.input as vscode.TabInputWebview).viewType, 'mainThreadWebview-shellmark.editor');
  });

  suite('Run Saved Command Here', () => {
    const shells: ShellId[] = isWindows ? ['powershell', 'cmd', 'pwsh'] : ['sh', 'bash'];
    const available = (shell: ShellId) =>
      shell !== 'pwsh' || spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { windowsHide: true }).status === 0;
    const node = (script: string) => `node -e "${script}"`;
    const writeFile = (name: string, text = "''") => node(`require('fs').writeFileSync('${name}', ${text})`);
    // VS Code writes Windows drive letters in lower case.
    const comparable = (folder: string) => (isWindows ? folder.toLowerCase() : folder);
    const workspace = () => vscode.workspace.workspaceFolders?.[0].uri.fsPath ?? assert.fail('no folder is open');
    const folderNamed = (name: string) => {
      const folder = path.join(workspace(), `${name} a b %PATH% & ^ ( ) ação ' ! x`);
      fs.mkdirSync(folder, { recursive: true });
      return folder;
    };

    /**
     * Chooses Run Saved Command Here on `target` and accepts the first command in the Quick Pick. Resolves with the
     * exit code that VS Code reports. `during` runs once the terminal is there.
     */
    const runHere = async (target: vscode.Uri, during?: (terminal: vscode.Terminal) => Promise<void>) => {
      let execution: vscode.TaskExecution | undefined;
      let processId: number | undefined;
      const exitCode = new Promise<number | undefined>((resolve) => {
        const listeners = [
          vscode.tasks.onDidStartTaskProcess((event) => {
            if (event.execution.task.source !== 'Shellmark') return;
            execution = event.execution;
            processId = event.processId;
          }),
          vscode.tasks.onDidEndTaskProcess((event) => {
            if (event.execution !== execution) return;
            for (const listener of listeners) listener.dispose();
            resolve(event.exitCode);
          }),
        ];
      });
      const chosen = vscode.commands.executeCommand('shellmark.runHere', target);
      await waitFor('the run to start', async () => {
        if (processId !== undefined) return true;
        await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
        return undefined;
      });
      await chosen;
      const terminal = await waitFor('its terminal', async () => {
        for (const candidate of vscode.window.terminals) if ((await candidate.processId) === processId) return candidate;
        return undefined;
      });
      await during?.(terminal);
      return { exitCode: await exitCode, terminal };
    };

    /** The text of a terminal, copied through the clipboard, whose text is put back afterwards. */
    const terminalText = async (terminal: vscode.Terminal) => {
      const saved = await vscode.env.clipboard.readText();
      try {
        terminal.show();
        await new Promise((resolve) => setTimeout(resolve, 500));
        await vscode.commands.executeCommand('workbench.action.terminal.selectAll');
        await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
        return await vscode.env.clipboard.readText();
      } finally {
        await vscode.env.clipboard.writeText(saved);
      }
    };

    teardown(async () => {
      for (const terminal of vscode.window.terminals) terminal.dispose();
      await new Promise((resolve) => setTimeout(resolve, 1000));
    });

    for (const shell of shells) {
      test(`${shell}: runs in the folder of the item, stops at the first failing line and leaves the output`, async function () {
        if (!available(shell)) this.skip();
        const folder = folderNamed(shell);
        fs.writeFileSync(path.join(folder, 'file.txt'), '');
        // Command Prompt looks for programs in the current folder first, unless NoDefaultCurrentDirectoryInExePath is set.
        fs.writeFileSync(path.join(folder, 'chcp.bat'), '@echo planted> "%~dp0planted.txt"\r\n');
        // PowerShell holds back the start of a table, which the exit after a failing line must not drop.
        const isPowerShell = shell === 'powershell' || shell === 'pwsh';
        const output = isPowerShell ? ['Get-Location', 'Write-Output "text after the table"'] : ['echo text-line'];
        const lines = [
          writeFile('cwd.txt', 'process.cwd()'),
          ...output,
          writeFile('tty.txt', 'String(process.stdout.isTTY)'),
          node('process.exit(3)'),
          writeFile('never.txt'),
        ];
        const failing = await save(draft(`${shell} failing`, lines, { shell }), Date.now());
        const { exitCode, terminal } = await runHere(vscode.Uri.file(path.join(folder, 'file.txt')));
        assert.equal(exitCode, 3);
        assert.equal(comparable(fs.readFileSync(path.join(folder, 'cwd.txt'), 'utf8')), comparable(folder));
        assert.equal(fs.readFileSync(path.join(folder, 'tty.txt'), 'utf8'), 'true', 'a program writes to the terminal itself');
        assert.equal(fs.existsSync(path.join(folder, 'never.txt')), false);
        assert.equal(fs.existsSync(path.join(folder, 'planted.txt')), false, 'the chcp in the folder did not run');
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.ok(vscode.window.terminals.includes(terminal), 'the terminal stays open');
        const text = await terminalText(terminal);
        assert.match(text, isPowerShell ? /Path\s+-+\s+\S[^\n]*\n[\s\S]*text after the table/ : /text-line/);
        // VS Code shows the command line of a run that failed. It must stay short, so the run's output stays in view.
        const shown = /The terminal process[\s\S]*?terminated with exit code: 3/.exec(text);
        assert.ok(shown, text);
        assert.ok(shown[0].length < 400, shown[0]);
        assert.equal((await entry(failing.id))?.run, undefined, 'the command has no run state');
        await store.deleteCommand(failing.id);

        fs.rmSync(path.join(folder, 'cwd.txt'));
        await save(draft(`${shell} succeeding`, [writeFile('cwd.txt', 'process.cwd()'), node('process.exit(0)')], { shell }), Date.now());
        assert.equal((await runHere(vscode.Uri.file(folder))).exitCode, 0);
        assert.equal(comparable(fs.readFileSync(path.join(folder, 'cwd.txt'), 'utf8')), comparable(folder));
      });
    }

    test('Ctrl+C in the terminal ends the run', async () => {
      const shell = isWindows ? 'powershell' : 'sh';
      const folder = folderNamed('interrupted');
      const lines = [writeFile('started.txt'), node('setTimeout(() => {}, 60000)'), writeFile('never.txt')];
      await save(draft('Interrupted', lines, { shell }), Date.now());
      const { exitCode } = await runHere(vscode.Uri.file(folder), async (terminal) => {
        await waitFor('the second line', () => fs.existsSync(path.join(folder, 'started.txt')) || undefined);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        terminal.sendText('\x03', false);
      });
      // PowerShell exits with 1 after Ctrl+C, as after an error, so there the run counts as failed.
      assert.equal(exitCode, isWindows ? 1 : interruptedExitCode(process.platform));
      assert.equal(fs.existsSync(path.join(folder, 'never.txt')), false);
    });

    test('a prompt in the terminal reads what you type', async () => {
      const shell = isWindows ? 'powershell' : 'sh';
      const lines = isWindows ? ["$answer = Read-Host 'Answer'", 'exit ([int]$answer)'] : ['read answer', 'exit "$answer"'];
      await save(draft('Prompt', lines, { shell }), Date.now());
      const { exitCode } = await runHere(vscode.Uri.file(folderNamed('prompt')), async (terminal) => {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        terminal.sendText('7', true);
      });
      assert.equal(exitCode, 7);
    });
  });
});
