import { spawn } from 'node:child_process';
import { windowsPowerShellPath } from './shells';

export type Delivery = { ok: true } | { ok: false; reason: string };

export interface NotificationOptions {
  /** Shown as the sender on Linux. */
  appName: string;
  /** The editor's name as Windows lists it in its notification settings. */
  editorName: string;
  /** The editor's AppUserModelID from its product.json, needed for Windows toasts. */
  windowsAppId?: string;
}

interface Helper {
  /** The name used in messages. */
  tool: string;
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

interface HelperResult {
  code: number | null;
  timedOut: boolean;
  error?: NodeJS.ErrnoException;
  firstLine: string;
}

const HELPER_TIMEOUT_MS = 20_000;
const NOT_REGISTERED = 3;
const TURNED_OFF = 4;

export const WINDOWS_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$appId = $env:SHELLMARK_APP_ID',
  'if (-not (Get-StartApps | Where-Object AppID -eq $appId)) { exit 3 }',
  '$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]',
  '$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)',
  "try { $setting = $notifier.get_Setting().ToString() } catch { $setting = 'Unknown' }",
  "if ($setting -ne 'Enabled' -and $setting -ne 'Unknown') { exit 4 }",
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  "$texts = $xml.GetElementsByTagName('text')",
  '$null = $texts.Item(0).AppendChild($xml.CreateTextNode($env:SHELLMARK_TITLE))',
  '$null = $texts.Item(1).AppendChild($xml.CreateTextNode($env:SHELLMARK_BODY))',
  '$notifier.Show([Windows.UI.Notifications.ToastNotification]::new($xml))',
].join('\n');

const WINDOWS_SOUND_SCRIPT = '(New-Object System.Media.SoundPlayer $env:SHELLMARK_SOUND).PlaySync()';

export function notificationInvocation(
  platform: string,
  title: string,
  body: string,
  options: NotificationOptions,
): Helper | { error: string } {
  if (platform === 'win32') {
    if (!options.windowsAppId) return { error: 'This editor build does not define a Windows app ID.' };
    return {
      tool: 'PowerShell',
      file: windowsPowerShellPath(),
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_TOAST_SCRIPT],
      env: { SHELLMARK_APP_ID: options.windowsAppId, SHELLMARK_TITLE: title, SHELLMARK_BODY: body },
    };
  }
  if (platform === 'darwin') {
    return {
      tool: 'osascript',
      file: '/usr/bin/osascript',
      args: [
        '-e',
        'on run argv',
        '-e',
        'display notification (item 3 of argv) with title (item 2 of argv)',
        '-e',
        'end run',
        'notify',
        title,
        body,
      ],
    };
  }
  return { tool: 'notify-send', file: 'notify-send', args: [`--app-name=${options.appName}`, '--', title, body] };
}

export function soundInvocations(platform: string, file: string): Helper[] {
  if (platform === 'win32') {
    return [
      {
        tool: 'PowerShell',
        file: windowsPowerShellPath(),
        args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SOUND_SCRIPT],
        env: { SHELLMARK_SOUND: file },
      },
    ];
  }
  if (platform === 'darwin') return [{ tool: 'afplay', file: '/usr/bin/afplay', args: [file] }];
  return [
    { tool: 'paplay', file: 'paplay', args: [file] },
    { tool: 'pw-play', file: 'pw-play', args: [file] },
    { tool: 'aplay', file: 'aplay', args: ['-q', file] },
  ];
}

function runHelper(helper: Helper, env: NodeJS.ProcessEnv): Promise<HelperResult> {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    const firstLine = () => stderr.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? '';
    const child = spawn(helper.file, helper.args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: HELPER_TIMEOUT_MS,
      env: { ...env, ...helper.env },
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      resolve({ code: null, timedOut: false, error, firstLine: error.message });
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code, timedOut: signal !== null, firstLine: firstLine() || `exit code ${code}` });
    });
  });
}

const clean = (line: string) => line.replace(/\.+$/, '');

function failure(helper: Helper, result: HelperResult, describe: (line: string) => string): Delivery {
  if (result.timedOut) return { ok: false, reason: `${helper.tool} did not finish within 20 seconds.` };
  return { ok: false, reason: describe(clean(result.firstLine)) };
}

export async function showSystemNotification(
  title: string,
  body: string,
  options: NotificationOptions,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Delivery> {
  const helper = notificationInvocation(platform, title, body, options);
  if ('error' in helper) return { ok: false, reason: helper.error };
  const result = await runHelper(helper, env);
  if (result.code === 0) return { ok: true };
  if (platform === 'win32') {
    if (result.code === NOT_REGISTERED) return { ok: false, reason: 'Windows has no Start menu entry for this VS Code installation.' };
    if (result.code === TURNED_OFF) {
      return { ok: false, reason: `notifications for ${options.editorName} are turned off in Windows settings.` };
    }
    return failure(helper, result, (line) => `PowerShell reported: ${line}.`);
  }
  if (platform === 'darwin') return failure(helper, result, (line) => `osascript failed: ${line}.`);
  if (result.error?.code === 'ENOENT') {
    return { ok: false, reason: 'notify-send was not found. Install the libnotify package for your distribution.' };
  }
  return failure(helper, result, (line) => `notify-send failed: ${line}.`);
}

export async function playSound(
  file: string,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Delivery> {
  for (const helper of soundInvocations(platform, file)) {
    const result = await runHelper(helper, env);
    if (result.code === 0) return { ok: true };
    if (result.error?.code === 'ENOENT' && platform !== 'win32' && platform !== 'darwin') continue;
    if (platform === 'win32') return failure(helper, result, (line) => `PowerShell could not play it: ${line}.`);
    return failure(helper, result, (line) => `${helper.tool} failed: ${line}.`);
  }
  return { ok: false, reason: 'no audio player was found. Install paplay, pw-play, or aplay.' };
}
