import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, test } from 'node:test';
import { SHELL_IDS, type ShellId, shellLabel, shellsFor } from '../../model';
import {
  PS_LAUNCHER,
  buildInvocation,
  cmdScript,
  expandCwd,
  posixScript,
  powershellBody,
  sanitizeEnv,
  windowsDir,
} from '../../shells';

const CHECK = '__sc_status=$?; if [ "$__sc_status" -ne 0 ]; then exit "$__sc_status"; fi; ';
const PLAIN_UTF8 = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }";
const UTF8_TEXT = 'ação ✓ 日本';

interface Result {
  code: number | null;
  output: string;
}

// Created at load time: the describe blocks below build their cases while the file loads.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-shells-'));
after(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** `input` is written to the input, which is closed otherwise. */
function runLines(
  shell: ShellId,
  lines: string[],
  env: NodeJS.ProcessEnv = process.env,
  { terminal = false, input, cwd = workDir }: { terminal?: boolean; input?: string; cwd?: string } = {},
): Promise<Result> {
  const invocation = buildInvocation(shell, lines, sanitizeEnv(env), { terminal });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const child = spawn(invocation.file, invocation.args, {
      cwd,
      env: invocation.env,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    child.stdin?.end(input);
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      invocation.cleanup?.();
      resolve({ code, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

/** The environment with `dir` first on PATH, whatever the case of the variable's name. */
function withPath(dir: string): NodeJS.ProcessEnv {
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...process.env, [key]: `${dir}${path.delimiter}${process.env[key] ?? ''}` };
}

/** A folder on PATH with small scripts that behave like npm.cmd and npm.ps1. */
const binDir = path.join(workDir, 'bin');
fs.mkdirSync(binDir);
const binScripts: Record<string, string> = {
  'sc-ok.cmd': '@echo off\r\necho cmd-ok\r\nnode -e "console.error(\'cmd-warning\')"\r\n',
  'sc-fail.cmd': '@echo off\r\necho cmd-fail\r\nnode -e "process.exit(6)"\r\n',
  'sc-ps-ok.ps1': "& node -e \"console.error('ps-warning'); console.log('ps-ok')\"\nexit $LASTEXITCODE\n",
};
for (const [name, text] of Object.entries(binScripts)) fs.writeFileSync(path.join(binDir, name), text);

/** Empty stand-ins for the shells that run by name, which buildInvocation finds without running them. */
const BY_NAME = ['pwsh', 'bash', 'zsh'] as const;
const fakeShellDir = path.join(workDir, 'fake-shells');
const fakeShell = (shell: ShellId) => path.join(fakeShellDir, process.platform === 'win32' ? `${shell}.exe` : shell);
fs.mkdirSync(fakeShellDir);
for (const shell of BY_NAME) fs.writeFileSync(fakeShell(shell), '', { mode: 0o755 });

/** Runs `fn` with `value` as this process's PATH, where buildInvocation looks for a shell that runs in a terminal. */
function withProcessPath<T>(value: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = value;
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

function isAvailable(shell: ShellId): boolean {
  if (shell === 'powershell' || shell === 'cmd' || shell === 'sh') return true;
  const args = shell === 'pwsh' ? ['-NoProfile', '-Command', 'exit 0'] : ['-c', 'exit 0'];
  return (spawnSync(shell, args, { windowsHide: true }).error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT';
}

interface ShellCases {
  failNative: string[];
  failBuiltin: string[];
  unknownCommand: { lines: string[]; code: number };
  exit7: string[];
  state: { lines: string[]; expect: string[] };
  utf8: string[];
  quoting: string[];
  stdin: string[];
  /** In a terminal, VS Code would replace `${...}` in a task's arguments and environment. */
  braces: { lines: string[]; expect: string };
  /** Reads a number and exits with it. */
  prompt: string[];
  /**
   * Commands whose first line is not complete on its own. Joined to the code after it in the run's script, each could
   * let the run succeed.
   */
  incomplete: string[][];
  /** Lines with continuation characters that are quoted, escaped, in a comment or part of a path. */
  complete: { lines: string[]; output: string[] };
  extra?: (shell: ShellId) => void;
}

const incompleteMessage = (number: number, line: string) =>
  `[Shellmark] Line ${number} is not a complete command, so it did not run: ${line}`;

const QUOTED = `a "b" 'c' \\d\\`;

const posixCases: ShellCases = {
  failNative: ['echo one', 'node -e "process.exit(3)"', 'echo never'],
  failBuiltin: ['false', 'echo never'],
  unknownCommand: { lines: ['definitely-not-a-command-sc', 'echo never'], code: 127 },
  exit7: ['exit 7', 'echo never'],
  state: { lines: ['cd /', 'X=5', 'echo "pwd=$(pwd) x=$X"'], expect: ['pwd=/ x=5'] },
  utf8: [`echo '${UTF8_TEXT}'`],
  quoting: [`printf '%s\\n' "a \\"b\\" 'c' \\\\d\\\\"`],
  stdin: ['read answer', 'echo never'],
  braces: { lines: ['x=v', 'echo "[${x}]"'], expect: '[v]' },
  prompt: ['read answer', 'exit "$answer"'],
  incomplete: [
    ['echo skipped \\'],
    ['echo "it\'s ação" 100% %s \\'],
    ['false \\'],
    ['false |'],
    ['false &&'],
    ['true ||'],
    ['cat <<EOF'],
    ['echo "open', 'close"'],
    ["echo 'open", "close'"],
    ['echo $(', 'echo skipped', ')'],
    ['if false; then', 'echo skipped', 'fi'],
  ],
  complete: {
    lines: [
      `printf '%s\\n' a\\\\ "b\\\\" 'c\\'`,
      'echo d # not continued \\',
      '# not continued \\',
      `printf '%s\\n' 'e |' "f &&" g\\|`,
      'sleep 0 &',
      'echo h;',
    ],
    output: ['a\\', 'b\\', 'c\\', 'd', 'e |', 'f &&', 'g|', 'h'],
  },
  extra: (shell) => {
    // zsh takes the next command as the body of these loops and functions, and takes some short forms on one line.
    if (shell === 'zsh') {
      test('zsh: its short forms do not take the next line', async () => {
        for (const line of ['for i in 1 2', 'while true', 'repeat 2', 'function f']) {
          const result = await runLines(shell, [line, 'echo sc-after']);
          assert.equal(result.code, 1, result.output);
          assert.equal(result.output.trim(), incompleteMessage(1, line));
        }
        const complete = await runLines(shell, ['for i (a b) { echo $i }', 'if (( 1 )) { echo yes }']);
        assert.equal(complete.code, 0, complete.output);
        assert.match(complete.output, /a\s+b\s+yes/);
      });
    }
    // In a terminal, Ctrl+C sends SIGINT and Ctrl+\ sends SIGQUIT. kill sends SIGTERM.
    const signals = [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
      ['SIGQUIT', 131],
    ] as const;
    for (const [signal, code] of signals) {
      test(`${shell}: in a terminal, ${signal} ends the run with ${code} once the running line ends`, async () => {
        const invocation = buildInvocation(shell, ['echo started', 'sleep 5', 'echo never'], process.env, { terminal: true });
        try {
          // Its own process group, like the foreground group of a terminal, which these keys send the signal to.
          const child = spawn(invocation.file, invocation.args, { cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
          let output = '';
          const ended = new Promise<number | string | null>((resolve) => child.on('close', (exit, killedBy) => resolve(exit ?? killedBy)));
          child.stdout.on('data', (chunk: Buffer) => {
            output += chunk.toString();
            if (output.includes('started') && child.pid) process.kill(-child.pid, signal);
          });
          assert.equal(await ended, code);
          assert.doesNotMatch(output, /never/);
        } finally {
          invocation.cleanup?.();
        }
      });
    }
    test(`${shell}: a pipeline uses the last command's status`, async () => {
      const piped = await runLines(shell, ['false | true', 'echo after']);
      assert.equal(piped.code, 0);
      assert.match(piped.output, /after/);
      const chained = await runLines(shell, ['false && echo x', 'echo never']);
      assert.equal(chained.code, 1);
      assert.doesNotMatch(chained.output, /never/);
    });
  },
};

const powershellCases = (): ShellCases => ({
  failNative: ['Write-Output one', 'node -e "process.exit(3)"', 'Write-Output never'],
  failBuiltin: ["Get-Item -LiteralPath './missing-sc-file'", 'Write-Output never'],
  unknownCommand: { lines: ['definitely-not-a-command-sc', 'Write-Output never'], code: 1 },
  exit7: ['exit 7', 'Write-Output never'],
  state: {
    lines: [`Set-Location -LiteralPath '${workDir}'`, '$x = 5', 'Write-Output "x=$x"', 'Write-Output (Get-Location).Path'],
    expect: ['x=5', path.basename(workDir)],
  },
  utf8: [`Write-Output '${UTF8_TEXT}'`],
  quoting: [`Write-Output "a ""b"" 'c' \\d\\"`],
  stdin: ["Read-Host 'Answer'", 'Write-Output never'],
  braces: { lines: ['$x = "v"', 'Write-Output "[${x}]"'], expect: '[v]' },
  prompt: ["$answer = Read-Host 'Answer'", 'exit ([int]$answer)'],
  incomplete: [
    ['Write-Output skipped `'],
    ['Write-Output skipped`'],
    ['node -e "process.exit(3)" `'],
    ['Write-Output ação,'],
    ['$x ='],
    ['Write-Output "open', 'close"'],
    ["$s = @'", "'@"],
    ['& {', 'Write-Output skipped', '}'],
    ['<#', '#>'],
  ],
  complete: {
    lines: [
      "Write-Output C:\\ 'a`' b``",
      'Write-Output "c`"" # not continued `',
      '# not continued `',
      "Write-Output 'd |' 'e &&' f`|",
      // The check runs under strict mode too.
      'Set-StrictMode -Version Latest',
      'Write-Output g',
    ],
    output: ['C:\\', 'a`', 'b`', 'c"', 'd |', 'e &&', 'f|', 'g'],
  },
  extra: (shell) => {
    // PowerShell cannot parse the script with such a line in it, so no line runs.
    test(`${shell}: a line that ends in |, && or || fails the run`, async () => {
      for (const end of ['|', '&&', '||']) {
        const result = await runLines(shell, [`node -e "process.exit(0)" ${end}`, 'Write-Output never']);
        assert.equal(result.code, 1, result.output);
        assert.doesNotMatch(result.output, /^never/m);
      }
    });
    // PowerShell holds back the start of a table to size its columns. An exit or an error must not drop it.
    const tableRuns = [
      {
        name: 'a formatted object as the first line, then a failing line',
        lines: ['Get-Location', 'Write-Output text-1', 'Get-Process -Id $PID | Select-Object Id, ProcessName', 'Write-Output text-2'],
        end: ['node -e "process.exit(3)"', 'Write-Output never'],
        code: 3,
        expect: /Path\s+-+\s+\S*sc-shells-[\s\S]*text-1[\s\S]*Id\s+ProcessName\s+-+\s+-+\s+\d+[\s\S]*text-2/,
      },
      {
        name: 'a formatted object in the middle, then an exit',
        lines: ['Write-Output text-1', "[pscustomobject]@{ Name = 'custom-1'; Value = 1 }", 'Write-Output text-2'],
        end: ['exit 4', 'Write-Output never'],
        code: 4,
        expect: /text-1[\s\S]*Name\s+Value\s+-+\s+-+\s+custom-1\s+1[\s\S]*text-2/,
      },
      {
        name: 'a folder listing as the last line',
        lines: ['Write-Output text-1', `Get-ChildItem -LiteralPath '${binDir}'`],
        end: [],
        code: 0,
        expect: /text-1[\s\S]*Mode\s+LastWriteTime[\s\S]*sc-ps-ok\.ps1/,
      },
      {
        name: 'a formatted object, then an error that stops the script',
        lines: ["$ErrorActionPreference = 'Stop'", 'Get-Location', 'Write-Output text-1'],
        end: ["Get-Item -LiteralPath './missing-sc-file'", 'Write-Output never'],
        code: 1,
        expect: /Path\s+-+\s+\S*sc-shells-[\s\S]*text-1/,
      },
    ];
    for (const terminal of [false, true]) {
      for (const run of tableRuns) {
        test(`${shell}: ${run.name} keeps all output in order${terminal ? ', in a terminal' : ''}`, async () => {
          const result = await runLines(shell, [...run.lines, ...run.end], process.env, { terminal });
          assert.equal(result.code, run.code, result.output);
          assert.match(result.output, run.expect);
          assert.doesNotMatch(result.output, /never/);
        });
      }
    }
    test(`${shell}: an error inside a line does not stop that line, in a terminal too`, async () => {
      fs.writeFileSync(path.join(workDir, 'sc-helper.ps1'), "$v = $null; $v.ToString(); 'helper continued'; exit 0\n");
      for (const terminal of [false, true]) {
        const helper = await runLines(shell, ['& ./sc-helper.ps1', 'Write-Output second-line'], process.env, { terminal });
        assert.equal(helper.code, 0, helper.output);
        assert.match(helper.output, /helper continued[\s\S]*second-line/);
        const division = await runLines(shell, ['$a = 0; $b = 1 / $a; Write-Output same-line; exit 0', 'Write-Output never'], process.env, {
          terminal,
        });
        assert.equal(division.code, 0, division.output);
        assert.match(division.output, /same-line/);
        assert.doesNotMatch(division.output, /never/);
      }
    });
    test(`${shell}: a line that PowerShell cannot parse gets a readable error without color codes`, async () => {
      const result = await runLines(shell, ['Write-Output "Concluído com ação']);
      assert.equal(result.code, 1);
      assert.ok(result.output.includes('Write-Output "Concluído com ação'), JSON.stringify(result.output));
      assert.ok(!result.output.includes('\x1b['), JSON.stringify(result.output));
    });
    test(`${shell}: lines that start with begin, process, end or clean run as commands`, async () => {
      const words = ['begin', 'process', 'end', 'clean'];
      const result = await runLines(shell, words.flatMap((word) => [`function ${word} { Write-Output 'ran-${word}' }`, word]));
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /ran-begin\s+ran-process\s+ran-end\s+ran-clean/);
    });
    // PowerShell 7 joins such a line to the statement before it.
    for (const start of ['|', '||']) {
      test(`${shell}: a line that starts with ${start} fails and leaves its target file alone`, async () => {
        const target = path.join(workDir, 'sc-pipe-target.txt');
        fs.writeFileSync(target, 'keep');
        const lines = ["Write-Output 'one'", `  ${start} Set-Content -LiteralPath './sc-pipe-target.txt'`, 'Write-Output never'];
        const result = await runLines(shell, lines);
        assert.equal(result.code, 1, result.output);
        assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
        assert.doesNotMatch(result.output, /never/);
      });
    }
    test(`${shell}: return ends the run with 0`, async () => {
      const result = await runLines(shell, ['Write-Output one', 'return', 'Write-Output never']);
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /one/);
      assert.doesNotMatch(result.output, /never/);
    });
    test(`${shell}: a thrown error stops the run with 1`, async () => {
      const result = await runLines(shell, ["throw 'boom'", 'Write-Output never']);
      assert.equal(result.code, 1);
      assert.doesNotMatch(result.output, /never/);
    });
    test(`${shell}: a native program that writes to stderr and exits with 0 does not stop the run`, async () => {
      const result = await runLines(shell, [`node -e "console.error('warning')"`, 'Write-Output after']);
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /warning/);
      assert.match(result.output, /after/);
    });
    if (process.platform === 'win32') {
      test(`${shell}: native output is UTF-8`, async () => {
        const result = await runLines(shell, [`cmd /c echo ${UTF8_TEXT}`]);
        assert.equal(result.code, 0);
        assert.match(result.output, new RegExp(UTF8_TEXT));
      });
      test(`${shell}: lines that run .ps1 and .cmd scripts, as npm does, continue to the next line`, async () => {
        const result = await runLines(shell, ['sc-ps-ok', 'sc-ok', 'Write-Output after'], withPath(binDir));
        assert.equal(result.code, 0, result.output);
        assert.match(result.output, /ps-ok[\s\S]*cmd-ok[\s\S]*after/);
        const failed = await runLines(shell, ['sc-fail', 'Write-Output never'], withPath(binDir));
        assert.equal(failed.code, 6, failed.output);
        assert.doesNotMatch(failed.output, /never/);
      });
    }
  },
});

const cmdCases = (): ShellCases => ({
  failNative: ['echo one', 'node -e "process.exit(3)"', 'echo never'],
  failBuiltin: ['type missing-sc-file', 'echo never'],
  unknownCommand: { lines: ['definitely-not-a-command-sc', 'echo never'], code: 9009 },
  exit7: ['exit /b 7', 'echo never'],
  state: { lines: ['set X=5', `cd /d "${workDir}"`, 'echo x=%X% cd=%CD%'], expect: ['x=5', path.basename(workDir)] },
  utf8: [`echo ${UTF8_TEXT}`],
  quoting: [`echo ${QUOTED}`],
  stdin: ['set /p ANSWER=Answer: ', 'echo never'],
  braces: { lines: ['echo [${x}]'], expect: '[${x}]' },
  prompt: ['set /p ANSWER=Answer: ', 'exit /b %ANSWER%'],
  incomplete: [
    ['echo skipped ^'],
    ['echo skipped^'],
    ['echo "skipped" ^'],
    ['echo skipped^^^'],
    ['node -e "process.exit(0)" && ^'],
    ['^'],
    // The message shows the line as it is, and Command Prompt reads none of it.
    ['echo ação & echo %PATH% > sc-incomplete.txt ^'],
  ],
  complete: {
    lines: ['echo a^^', 'echo "b^"', 'echo C:\\', 'echo c ^& d', 'rem not continued ^', ':: a label ^', 'echo e'],
    output: ['a^', '"b^"', 'C:\\', 'c & d', 'e'],
  },
  extra: (shell) => {
    // The line as typed does not end in a caret, so nothing can refuse it before it runs.
    test(`${shell}: a caret that % expansion leaves at the end of a line takes no code of the run`, async () => {
      for (const terminal of [false, true]) {
        const lines = ['set SC_CARET=^^', 'echo a %SC_CARET%', 'echo b ^%', 'echo c'];
        const result = await runLines(shell, lines, process.env, { terminal });
        assert.equal(result.code, 0, result.output);
        assert.deepEqual(result.output.split('\n').map((line) => line.trimEnd()).filter(Boolean), ['a', 'b', 'c']);
        const unknown = await runLines(shell, ['set SC_CARET=^^', 'definitely-not-a-command-sc %SC_CARET%'], process.env, { terminal });
        assert.equal(unknown.code, 9009, unknown.output);
      }
    });
    test(`${shell}: the message about an incomplete line works when the temporary folder path has % and ^ in it`, async () => {
      const temp = path.join(workDir, 'message %SC_UNSET% a^b');
      fs.mkdirSync(temp);
      const saved = process.env.TEMP;
      process.env.TEMP = temp;
      try {
        const result = await runLines(shell, ['echo skipped ^']);
        assert.equal(result.code, 1, result.output);
        assert.equal(result.output.trim(), incompleteMessage(1, 'echo skipped ^'));
      } finally {
        if (saved === undefined) delete process.env.TEMP;
        else process.env.TEMP = saved;
      }
    });
    test(`${shell}: batch rules apply to for loops`, async () => {
      const result = await runLines(shell, ['for %%i in (a b) do echo item %%i']);
      assert.equal(result.code, 0);
      assert.match(result.output, /item a\r?\nitem b/);
    });
    test(`${shell}: a line that starts a batch file without call returns to the next line`, async () => {
      const lines = ['set X=5', `cd /d "${workDir}"`, 'sc-ok', 'echo after x=%X% cd=%CD%', 'sc-fail', 'echo never'];
      const result = await runLines(shell, lines, withPath(binDir));
      assert.equal(result.code, 6, result.output);
      // stdout and stderr arrive through separate pipes, so only stdout lines are checked for order.
      assert.match(result.output, /cmd-ok[\s\S]*after x=5 cd=[^\r\n]*sc-shells-[\s\S]*cmd-fail/);
      assert.match(result.output, /cmd-warning/);
      assert.doesNotMatch(result.output, /never/);
    });
    test(`${shell}: a program named chcp in the current folder does not run`, async () => {
      const folder = path.join(workDir, 'planted');
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'chcp.bat'), '@echo planted> "%~dp0marker.txt"\r\n');
      // With this variable set, Command Prompt does not look in the current folder, which would hide the problem.
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(name)));
      for (const terminal of [false, true]) {
        const result = await runLines(shell, ['node -e "process.exit(3)"'], env, { terminal, cwd: folder });
        assert.equal(result.code, 3, result.output);
        assert.equal(fs.existsSync(path.join(folder, 'marker.txt')), false);
      }
    });
    test(`${shell}: works when the temporary folder path has % and ^ in it`, async () => {
      const temp = path.join(workDir, 'tmp %SC_UNSET% a^b');
      fs.mkdirSync(temp);
      const saved = process.env.TEMP;
      process.env.TEMP = temp;
      try {
        const result = await runLines(shell, ['set X=5', 'echo x=%X% 100%% a^^b']);
        assert.equal(result.code, 0, result.output);
        assert.match(result.output, /x=5 100% a\^b/);
      } finally {
        if (saved === undefined) delete process.env.TEMP;
        else process.env.TEMP = saved;
      }
    });
  },
});

const casesFor = (shell: ShellId): ShellCases =>
  shell === 'cmd' ? cmdCases() : shell === 'powershell' || shell === 'pwsh' ? powershellCases() : posixCases;

test('script text', () => {
  // The first physical line has the check and the copies of the lines. Each line stays on its own number.
  const [posixCheck, posixRest] = posixScript(['a', "b 'c'"]).split(' __sc_line_1=');
  assert.match(posixCheck, /^__sc_check\(\) \{ .*\};$/);
  assert.equal(posixRest, `'a' __sc_line_2='b '\\''c'\\'''; __sc_check 1; a\n${CHECK}__sc_check 2; b 'c'\n${CHECK}exit 0`);

  const ps = powershellBody(['a']).split('\n');
  assert.deepEqual(ps.slice(0, 5), [
    "$ProgressPreference = 'SilentlyContinue'",
    PLAIN_UTF8,
    '$OutputEncoding = [Console]::OutputEncoding',
    '$__sc_script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SHELLMARK_SCRIPT)) -split "`n"',
    'Remove-Item Env:SHELLMARK_SCRIPT',
  ]);
  // The check gets the number of the command's line and where it is in the script.
  const at = ps.indexOf('a');
  assert.deepEqual(ps.slice(at - 4), [
    `__sc_check 1 ${at}`,
    '$LASTEXITCODE = 0',
    '. {',
    '$__sc_ok = $null;',
    'a',
    '$__sc_ok = $?',
    '} | Out-Default',
    'if (-not $__sc_ok) { if ($null -eq $__sc_ok) { exit 0 } if ($LASTEXITCODE) { exit $LASTEXITCODE } exit 1 }',
    'exit 0',
  ]);
  assert.equal(
    cmdScript(['C:\\t\\line-1.cmd', 'C:\\a%b^c\\line-2.cmd']),
    `@echo off\r\n"${path.win32.join(windowsDir(), 'System32', 'chcp.com')}" 65001 >nul\r\n` +
      'call "C:\\t\\line-1.cmd"\r\nif %errorlevel% neq 0 exit /b %errorlevel%\r\n' +
      'call "C:\\a%%%%b"^^"c\\line-2.cmd"\r\nif %errorlevel% neq 0 exit /b %errorlevel%\r\n' +
      'exit /b 0\r\n',
  );
  assert.equal(
    PS_LAUNCHER,
    '. ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SHELLMARK_SCRIPT))))',
  );
});

test('invocations', () => {
  const ps = buildInvocation('powershell', ['a'], { KEEP: '1' });
  assert.match(ps.file, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  // A line that PowerShell cannot parse fails before the script starts, so the output settings come first.
  const launcher = `${PLAIN_UTF8}; ${PS_LAUNCHER}`;
  assert.deepEqual(ps.args, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', launcher]);
  assert.equal(Buffer.from(ps.env.SHELLMARK_SCRIPT ?? '', 'base64').toString('utf8'), powershellBody(['a']));
  assert.equal(ps.env.KEEP, '1');
  assert.deepEqual(buildInvocation('sh', ['a'], {}).file, '/bin/sh');
  assert.deepEqual(buildInvocation('zsh', ['a'], { PATH: fakeShellDir }).args, ['-c', posixScript(['a'])]);

  const cmd = buildInvocation('cmd', ['echo ação', 'echo two'], {});
  assert.match(cmd.file, /System32\\cmd\.exe$/);
  assert.equal(cmd.windowsVerbatimArguments, true);
  assert.deepEqual(cmd.args.slice(0, 3), ['/d', '/s', '/c']);
  const batch = cmd.args[3].slice(2, -2);
  assert.equal(cmd.args[3], `""${batch}""`);
  const lineFiles = ['line-1.cmd', 'line-2.cmd'].map((name) => path.join(path.dirname(batch), name));
  assert.equal(fs.readFileSync(batch, 'utf8'), cmdScript(lineFiles));
  assert.equal(fs.readFileSync(lineFiles[0], 'utf8'), 'echo ação\r\nexit /b\r\n');
  assert.equal(fs.readFileSync(lineFiles[1], 'utf8'), 'echo two\r\nexit /b\r\n');
  assert.notEqual(fs.readFileSync(lineFiles[0])[0], 0xef, 'no byte order mark');
  cmd.cleanup?.();
  assert.equal(fs.existsSync(path.dirname(batch)), false);
});

test('terminal invocations', () => {
  // The same script as for Run, whose command line also has -NonInteractive and the output settings.
  const ps = buildInvocation('powershell', ['a'], {}, { terminal: true });
  assert.deepEqual(ps.args, ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', PS_LAUNCHER]);
  assert.equal(Buffer.from(ps.env.SHELLMARK_SCRIPT ?? '', 'base64').toString('utf8'), powershellBody(['a']));

  const sh = buildInvocation('sh', ['a', 'b'], { KEEP: '1' }, { terminal: true });
  assert.equal(sh.file, '/bin/sh');
  assert.equal(sh.args.length, 1);
  const traps = "trap 'exit 129' HUP\ntrap 'exit 130' INT\ntrap 'exit 131' QUIT\ntrap 'exit 143' TERM\n";
  assert.equal(fs.readFileSync(sh.args[0], 'utf8'), `${traps}${posixScript(['a', 'b'])}\n`);
  assert.deepEqual(sh.env, { KEEP: '1' });
  sh.cleanup?.();
  assert.equal(fs.existsSync(path.dirname(sh.args[0])), false);

  // VS Code replaces ${...} in the arguments and environment of a task.
  const lines = ['echo "${HOME}" ${x}', '$y = "${env:PATH}"'];
  for (const shell of SHELL_IDS) {
    const invocation = withProcessPath(fakeShellDir, () => buildInvocation(shell, lines, {}, { terminal: true }));
    invocation.cleanup?.();
    for (const value of [invocation.file, ...invocation.args, ...Object.values(invocation.env)]) {
      assert.doesNotMatch(value ?? '', /\$\{/, `${shell}: ${value}`);
    }
  }
});

test('a shell that runs by name comes from a full path on PATH, never from the working folder', () => {
  // A folder on PATH given as a relative path, which has the shells too.
  const planted = 'planted-shells';
  fs.mkdirSync(path.join(workDir, planted));
  for (const shell of BY_NAME) fs.writeFileSync(path.join(workDir, planted, path.basename(fakeShell(shell))), '', { mode: 0o755 });
  const savedCwd = process.cwd();
  process.chdir(workDir);
  try {
    const searched = [planted, fakeShellDir].join(path.delimiter);
    for (const shell of BY_NAME) {
      assert.equal(buildInvocation(shell, ['a'], { PATH: searched }).file, fakeShell(shell));
      // A terminal has the editor's PATH, and the task adds no PATH of its own.
      const inTerminal = withProcessPath(searched, () => buildInvocation(shell, ['a'], {}, { terminal: true }));
      inTerminal.cleanup?.();
      assert.equal(inTerminal.file, fakeShell(shell));
      const message = `${shellLabel(shell)} was not found. Check that it is installed and on your PATH.`;
      assert.throws(() => buildInvocation(shell, ['a'], { PATH: planted }), { message });
      assert.throws(() => withProcessPath(planted, () => buildInvocation(shell, ['a'], {}, { terminal: true })), { message });
      // On Windows, a path without a drive resolves on the working folder's drive.
      if (process.platform === 'win32') assert.throws(() => buildInvocation(shell, ['a'], { PATH: fakeShellDir.slice(2) }), { message });
    }
  } finally {
    process.chdir(savedCwd);
  }
});

test('a quoted PATH entry is searched', { skip: process.platform !== 'win32' }, () => {
  assert.equal(buildInvocation('pwsh', ['a'], { PATH: `"${fakeShellDir}"` }).file, fakeShell('pwsh'));
});

test('a folder with the name of a shell is not taken for the shell', { skip: process.platform === 'win32' }, () => {
  const folders = path.join(workDir, 'shell-folders');
  for (const shell of BY_NAME) {
    fs.mkdirSync(path.join(folders, shell), { recursive: true });
    assert.equal(buildInvocation(shell, ['a'], { PATH: [folders, fakeShellDir].join(path.delimiter) }).file, fakeShell(shell));
  }
});

test('expandCwd', () => {
  assert.equal(expandCwd('', '/home/u', 'linux'), '/home/u');
  assert.equal(expandCwd('~', '/home/u', 'linux'), '/home/u');
  assert.equal(expandCwd('~/app', '/home/u', 'linux'), '/home/u/app');
  assert.equal(expandCwd('/srv', '/home/u', 'linux'), '/srv');
  assert.equal(expandCwd('~\\app', 'C:\\Users\\u', 'win32'), 'C:\\Users\\u\\app');
  assert.equal(expandCwd('~/app', 'C:\\Users\\u', 'win32'), 'C:\\Users\\u\\app');
  assert.equal(expandCwd('~\\app', '/home/u', 'linux'), '~\\app');
});

test('sanitizeEnv removes what VS Code removes', () => {
  const env = sanitizeEnv({
    PATH: '/bin',
    ELECTRON_RUN_AS_NODE: '1',
    VSCODE_IPC_HOOK: 'x',
    VSCODE_CWD: 'x',
    VSCODE_PORTABLE: 'p',
    VSCODE_SHELL_LOGIN: '1',
    SNAP: 's',
    SNAP_NAME: 'code',
    SNAPSHOT: 'keep',
    GDK_PIXBUF_MODULE_FILE: 'g',
  });
  assert.deepEqual(env, { PATH: '/bin', VSCODE_PORTABLE: 'p', VSCODE_SHELL_LOGIN: '1', SNAPSHOT: 'keep' });
});

test('the child does not see the extension host variables', async () => {
  const shell = shellsFor(process.platform)[0].id;
  const line =
    shell === 'powershell'
      ? 'Write-Output "E=[$env:ELECTRON_RUN_AS_NODE] V=[$env:VSCODE_IPC_HOOK]"'
      : 'echo "E=[$ELECTRON_RUN_AS_NODE] V=[$VSCODE_IPC_HOOK]"';
  const result = await runLines(shell, [line], { ...process.env, ELECTRON_RUN_AS_NODE: '1', VSCODE_IPC_HOOK: 'x' });
  assert.equal(result.code, 0);
  assert.match(result.output, /E=\[\] V=\[\]/);
});

for (const { id: shell } of shellsFor(process.platform)) {
  describe(`real runs in ${shell}`, { skip: isAvailable(shell) ? false : `${shell} is not installed` }, () => {
    const cases = casesFor(shell);

    test('stops at the first failing native command with its exit code', async () => {
      const result = await runLines(shell, cases.failNative);
      assert.equal(result.code, 3);
      assert.match(result.output, /one/);
      assert.doesNotMatch(result.output, /never/);
    });

    test('stops at a failing built-in command with 1', async () => {
      const result = await runLines(shell, cases.failBuiltin);
      assert.equal(result.code, 1);
      assert.doesNotMatch(result.output, /never/);
    });

    test('stops at an unknown command', async () => {
      const result = await runLines(shell, cases.unknownCommand.lines);
      assert.equal(result.code, cases.unknownCommand.code);
      assert.doesNotMatch(result.output, /never/);
    });

    test('exit 7 ends the run with 7', async () => {
      const result = await runLines(shell, cases.exit7);
      assert.equal(result.code, 7);
      assert.doesNotMatch(result.output, /never/);
    });

    test('state carries over between lines', async () => {
      const result = await runLines(shell, cases.state.lines);
      assert.equal(result.code, 0);
      for (const text of cases.state.expect) assert.ok(result.output.includes(text), `${JSON.stringify(result.output)} has ${text}`);
    });

    test('output is UTF-8', async () => {
      const result = await runLines(shell, cases.utf8);
      assert.equal(result.code, 0);
      assert.ok(result.output.includes(UTF8_TEXT), JSON.stringify(result.output));
    });

    test('quotes and backslashes reach the shell unchanged', async () => {
      const result = await runLines(shell, cases.quoting);
      assert.equal(result.code, 0);
      assert.ok(result.output.includes(QUOTED), JSON.stringify(result.output));
    });

    test('a prompt fails at once instead of waiting for input', { timeout: 20_000 }, async () => {
      const result = await runLines(shell, cases.stdin);
      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.output, /never/);
    });

    test('in a terminal, ${...} reaches the shell unchanged', async () => {
      const result = await runLines(shell, cases.braces.lines, process.env, { terminal: true });
      assert.equal(result.code, 0, result.output);
      assert.ok(result.output.includes(cases.braces.expect), JSON.stringify(result.output));
    });

    test('in a terminal, a prompt reads its answer', { timeout: 20_000 }, async () => {
      const result = await runLines(shell, cases.prompt, process.env, { terminal: true, input: '7\n' });
      assert.equal(result.code, 7, result.output);
    });

    for (const terminal of [false, true]) {
      const where = terminal ? ', in a terminal' : '';
      test(`a line that is not a complete command stops the run before it runs${where}`, async () => {
        for (const [line, ...rest] of cases.incomplete) {
          const result = await runLines(shell, ['echo sc-before', line, ...rest, 'echo sc-after'], process.env, { terminal });
          assert.equal(result.code, 1, `${line}: ${result.output}`);
          assert.match(result.output, /sc-before/);
          assert.ok(result.output.includes(incompleteMessage(2, line)), `${line}: ${JSON.stringify(result.output)}`);
          assert.doesNotMatch(result.output, /^sc-after/m, line);
        }
        assert.equal(fs.existsSync(path.join(workDir, 'sc-incomplete.txt')), false);
        const [last] = cases.incomplete[0];
        const alone = await runLines(shell, [last], process.env, { terminal });
        assert.equal(alone.code, 1, alone.output);
        assert.equal(alone.output.trim(), incompleteMessage(1, last));
      });

      test(`continuation characters that do not continue a line run as before${where}`, async () => {
        const result = await runLines(shell, cases.complete.lines, process.env, { terminal });
        assert.equal(result.code, 0, result.output);
        const printed = result.output.split('\n').map((line) => line.trimEnd());
        assert.deepEqual(printed.filter(Boolean), cases.complete.output);
      });
    }

    cases.extra?.(shell);
  });
}
