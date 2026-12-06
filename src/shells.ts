import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type ShellId, shellLabel } from './model';

export interface Invocation {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
  cleanup?: () => void;
}

export interface InvocationOptions {
  /**
   * A run in a VS Code terminal, where the shell takes input from the user. VS Code replaces `${...}` in the arguments
   * and environment of a task, so there POSIX shells read the script from a temporary file.
   */
  terminal?: boolean;
}

/** VS Code removes these from the environment of terminals and tasks (src/vs/base/common/processes.ts). */
const HOST_ONLY_VARIABLES = [
  /^ELECTRON_.+$/,
  /^VSCODE_(?!(PORTABLE|SHELL_LOGIN|ENV_REPLACE|ENV_APPEND|ENV_PREPEND)).+$/,
  /^SNAP(|_.*)$/,
  /^GDK_PIXBUF_.+$/,
];

/**
 * The output of a run that stops before a line that is not a complete command on its own, such as one that ends in a
 * continuation character or leaves a quote open. The shell would join such a line to the code that follows it in the
 * run's script, and the run could report success with lines skipped.
 */
const incompleteMessage = (number: string, line: string) =>
  `[Shellmark] Line ${number} is not a complete command, so it did not run: ${line}`;

const CHECK_POSIX = '__sc_status=$?; if [ "$__sc_status" -ne 0 ]; then exit "$__sc_status"; fi; ';

/**
 * `__sc_check number` parses a line without running it. In sh and bash, a `case` item that never matches must still
 * close after the line. zsh accepts `a &&` before `esac` and still joins the next line to it, so there a command added
 * after the line must stay a command of its own.
 */
const POSIX_CHECK_FUNCTION = [
  '__sc_check() { { eval "__sc_line=\\$__sc_line_$1"; if [ -n "${ZSH_VERSION-}" ]; then',
  `(eval '__sc_text=$(printf ":\\n%s\\n." "$__sc_line"); functions[__sc_a]=\${__sc_text%.}; functions[__sc_b]=\${__sc_text%.}__sc_end;`,
  `[[ \${functions[__sc_b]} == "\${functions[__sc_a]}$(printf "\\n\\t__sc_end")" ]]');`,
  `else (eval "$(printf 'case _ in x)\\n%s\\nesac' "$__sc_line")");`,
  `fi; } >/dev/null 2>&1 || { printf '${incompleteMessage('%s', '%s')}\\n' "$1" "$__sc_line" >&2; exit 1; }; };`,
].join(' ');

const posixQuoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * Each check shares a physical line with its command, so the shell's errors keep the command's line numbers. The copies
 * of the lines to check are all on the first one, so a quote that a command leaves open cannot run into them.
 */
export const posixScript = (lines: string[]) => {
  const copies = lines.map((line, i) => `__sc_line_${i + 1}=${posixQuoted(line)}`).join(' ');
  return [
    ...lines.map((line, i) => `${i === 0 ? `${POSIX_CHECK_FUNCTION} ${copies}; ` : CHECK_POSIX}__sc_check ${i + 1}; ${line}`),
    `${CHECK_POSIX}exit 0`,
  ].join('\n');
};

/**
 * The exit code that marks a run in a terminal as stopped by Ctrl+C: STATUS_CONTROL_C_EXIT on Windows, which Command
 * Prompt returns when the interrupted program ended because of Ctrl+C, and 128 + SIGINT elsewhere. PowerShell exits
 * with 1 after Ctrl+C, as after an error.
 */
export const interruptedExitCode = (platform: string) => (platform === 'win32' ? -1073741510 : 130);

/**
 * A shell that a signal ends in a terminal is reported with exit code 0, as if the run succeeded, and Ctrl+C sends
 * SIGINT to the shell too. So in a terminal the shell exits with 128 + the signal number instead, after the line that
 * was running has ended. SIGKILL cannot be trapped.
 */
export const SIGNAL_TRAPS = (
  [
    ['HUP', 129],
    ['INT', interruptedExitCode('linux')],
    ['QUIT', 131],
    ['TERM', 143],
  ] as const
)
  .map(([signal, code]) => `trap 'exit ${code}' ${signal}`)
  .join('\n');

/**
 * Takes the script from SHELLMARK_SCRIPT in base64, which never contains the `${` that VS Code replaces in tasks.
 * VS Code shows this command line when a run in a terminal fails, so the rest of the setup is in the script.
 */
export const PS_LAUNCHER =
  '. ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SHELLMARK_SCRIPT))))';

/** UTF-8 output without color codes. */
const PS_PLAIN_UTF8 =
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }";

/**
 * The launcher outside a terminal, where the output goes to a log. It sets up the output first, because PowerShell
 * writes the error for a line it cannot parse before the script starts.
 */
const PS_RUN_LAUNCHER = `${PS_PLAIN_UTF8}; ${PS_LAUNCHER}`;

/**
 * A run in a terminal gets its output settings here, because its launcher stays short.
 *
 * `__sc_check number index` parses a line without running it. An incomplete line gives a parse error, or ends in a
 * backtick that takes the newline after it. The check reads the line from the script by its index: Windows limits an
 * environment variable to 32,767 characters, so the script holds each line once.
 */
const PS_SETUP = [
  "$ProgressPreference = 'SilentlyContinue'",
  PS_PLAIN_UTF8,
  '$OutputEncoding = [Console]::OutputEncoding',
  '$__sc_script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SHELLMARK_SCRIPT)) -split "`n"',
  'Remove-Item Env:SHELLMARK_SCRIPT',
  'function __sc_check($number, $index) {',
  '$line = $__sc_script[$index]',
  '$tokens = $errors = $null',
  '$null = [Management.Automation.Language.Parser]::ParseInput("`$null;`n$line`n", [ref]$tokens, [ref]$errors)',
  "if ($errors.Count -or $tokens[-2].Kind -ne 'NewLine') {",
  `[Console]::Error.WriteLine("${incompleteMessage('$number', '$line')}")`,
  'exit 1',
  '}',
  '}',
];

/**
 * PowerShell holds back the start of a table for a moment to size its columns, and an exit or a terminating error
 * drops what it holds back. So each line runs as its own pipeline that ends in Out-Default, which writes the line's
 * output before the next line starts. A line left with return ends the run with 0, as the end of the script does.
 * Each block starts with an assignment, so a line that starts with begin, process, end or clean is a command and not
 * the name of a block. The semicolon ends the assignment: without it, PowerShell 7 joins a line that starts with | or
 * || to the assignment.
 */
export const powershellBody = (lines: string[]) => {
  const script = [...PS_SETUP];
  for (const [i, line] of lines.entries()) {
    script.push(
      // The command's line is the fifth entry pushed here.
      `__sc_check ${i + 1} ${script.length + 4}`,
      '$LASTEXITCODE = 0',
      '. {',
      '$__sc_ok = $null;',
      line,
      '$__sc_ok = $?',
      '} | Out-Default',
      'if (-not $__sc_ok) { if ($null -eq $__sc_ok) { exit 0 } if ($LASTEXITCODE) { exit $LASTEXITCODE } exit 1 }',
    );
  }
  return [...script, 'exit 0'].join('\n');
};

/** A path for a quoted CALL argument: CALL expands % a second time and doubles quoted carets. */
const callArgument = (file: string) => `"${file.replaceAll('%', '%%%%').replaceAll('^', '"^^"')}"`;

/**
 * The main batch file for Command Prompt. Each line runs from its own batch file through CALL, so a line that starts
 * another batch file without CALL (npm, for example) returns here instead of ending the run. CALL keeps variables
 * and the current folder.
 */
export const cmdScript = (lineFiles: string[]) =>
  [
    '@echo off',
    // By full path, because Command Prompt looks for a program in the current folder before PATH.
    `"${path.win32.join(windowsDir(), 'System32', 'chcp.com').replaceAll('%', '%%')}" 65001 >nul`,
    ...lineFiles.flatMap((file) => [`call ${callArgument(file)}`, 'if %errorlevel% neq 0 exit /b %errorlevel%']),
    'exit /b 0',
  ].join('\r\n') + '\r\n';

/**
 * Whether Command Prompt joins what follows the line in its batch file to it: the line ends in a caret that is neither
 * quoted nor escaped. A comment or a label can end in a caret, because it runs nothing.
 */
function cmdContinues(line: string): boolean {
  if (/^[\s@]*(rem\s|:)/i.test(line)) return false;
  let quoted = false;
  let escaped = false;
  for (const char of line) {
    if (escaped) {
      escaped = false;
    } else if (char === '"') {
      quoted = !quoted;
    } else {
      escaped = char === '^' && !quoted;
    }
  }
  return escaped;
}

/** In a terminal, without -NonInteractive, a prompt waits for input instead of failing. */
const psArgs = (terminal: boolean) => [
  '-NoLogo',
  '-NoProfile',
  ...(terminal ? [] : ['-NonInteractive']),
  '-ExecutionPolicy',
  'Bypass',
  '-Command',
  terminal ? PS_LAUNCHER : PS_RUN_LAUNCHER,
];

const psEnv = (env: NodeJS.ProcessEnv, lines: string[]) => ({
  ...env,
  SHELLMARK_SCRIPT: Buffer.from(powershellBody(lines), 'utf8').toString('base64'),
});

function tempFolder(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellmark-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export function windowsDir(): string {
  return process.env.SystemRoot ?? 'C:\\Windows';
}

export function windowsPowerShellPath(): string {
  return path.win32.join(windowsDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export const notFoundMessage = (shell: ShellId) => `${shellLabel(shell)} was not found. Check that it is installed and on your PATH.`;

/**
 * The full path of a shell that runs by name, from the folders on PATH that are full paths. Given only the name, Node
 * on Windows, and VS Code for a task, also look in the working folder, where a program of that name would run instead.
 * On Windows a full path starts with a drive or a server, because `\tools` resolves on the working folder's drive.
 */
function shellPath(shell: ShellId, env: NodeJS.ProcessEnv): string {
  const isWindows = process.platform === 'win32';
  const value = isWindows ? Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] : env.PATH;
  for (const entry of (value ?? '').split(path.delimiter)) {
    // Windows allows quotes around an entry.
    const folder = isWindows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!path.isAbsolute(folder) || (isWindows && path.parse(folder).root.length === 1)) continue;
    const file = path.join(folder, isWindows ? `${shell}.exe` : shell);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      // X_OK also passes for a folder. On Windows, statSync fails on the app execution aliases of Store apps.
      if (isWindows || fs.statSync(file).isFile()) return file;
    } catch {
      // Not in this folder.
    }
  }
  throw new Error(notFoundMessage(shell));
}

export function sanitizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !HOST_ONLY_VARIABLES.some((pattern) => pattern.test(name))));
}

export function expandCwd(cwd: string, home: string, platform: string): string {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (cwd === '' || cwd === '~') return home;
  if (cwd.startsWith('~/') || (platform === 'win32' && cwd.startsWith('~\\'))) return paths.join(home, cwd.slice(2));
  return cwd;
}

export function buildInvocation(shell: ShellId, lines: string[], env: NodeJS.ProcessEnv, options: InvocationOptions = {}): Invocation {
  const terminal = options.terminal ?? false;
  // A task's environment adds to the terminal's, which has the editor's PATH.
  const searched = terminal ? process.env : env;
  switch (shell) {
    case 'powershell':
      return { file: windowsPowerShellPath(), args: psArgs(terminal), env: psEnv(env, lines) };
    case 'pwsh':
      return { file: shellPath('pwsh', searched), args: psArgs(terminal), env: psEnv(env, lines) };
    case 'cmd': {
      const { dir, cleanup } = tempFolder();
      const lineFiles = lines.map((line, i) => {
        const lineFile = path.join(dir, `line-${i + 1}.cmd`);
        // Without the explicit exit, a CALLed file whose last command was not found returns 1 instead of 9009. % expansion
        // can leave a caret at the end of a line, and that caret then takes the two blank lines instead of the exit.
        const gap = line.includes('%') ? '\r\n\r\n' : '';
        let batch = `${line}\r\n${gap}exit /b\r\n`;
        if (cmdContinues(line)) {
          // The message has a file of its own, so Command Prompt reads nothing of the line in it as commands. The full
          // path, because CALL leaves %~dp0 wrong when the path has % or ^ in it.
          const message = path.join(dir, `line-${i + 1}.txt`);
          fs.writeFileSync(message, `${incompleteMessage(String(i + 1), line)}\r\n`);
          batch = `type "${message.replaceAll('%', '%%')}" >&2\r\nexit /b 1\r\n`;
        }
        fs.writeFileSync(lineFile, batch);
        return lineFile;
      });
      const file = path.join(dir, 'run.cmd');
      fs.writeFileSync(file, cmdScript(lineFiles));
      return {
        file: path.win32.join(windowsDir(), 'System32', 'cmd.exe'),
        args: ['/d', '/s', '/c', `""${file}""`],
        env,
        windowsVerbatimArguments: true,
        cleanup,
      };
    }
    case 'sh':
    case 'bash':
    case 'zsh': {
      const file = shell === 'sh' ? '/bin/sh' : shellPath(shell, searched);
      if (!terminal) return { file, args: ['-c', posixScript(lines)], env };
      const { dir, cleanup } = tempFolder();
      const script = path.join(dir, 'run.sh');
      fs.writeFileSync(script, `${SIGNAL_TRAPS}\n${posixScript(lines)}\n`);
      return { file, args: [script], env, cleanup };
    }
  }
}
