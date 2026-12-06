import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  type NotificationOptions,
  WINDOWS_TOAST_SCRIPT,
  notificationInvocation,
  playSound,
  showSystemNotification,
  soundInvocations,
} from '../../alerts';
import { windowsPowerShellPath } from '../../shells';

const options: NotificationOptions = { appName: 'Shellmark', editorName: 'Visual Studio Code', windowsAppId: 'App.Id' };
const media = path.resolve(__dirname, '..', '..', 'media');
const wavs = ['success.wav', 'failure.wav'].map((name) => path.join(media, name));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-alerts-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const isWindows = process.platform === 'win32';
const isDarwin = process.platform === 'darwin';

test('notification command lines per platform', () => {
  const windows = notificationInvocation('win32', 'T', 'B', options);
  assert.ok(!('error' in windows));
  assert.match(windows.file, /powershell\.exe$/);
  assert.deepEqual(windows.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_TOAST_SCRIPT]);
  assert.deepEqual(windows.env, { SHELLMARK_APP_ID: 'App.Id', SHELLMARK_TITLE: 'T', SHELLMARK_BODY: 'B' });
  assert.deepEqual(notificationInvocation('win32', 'T', 'B', { ...options, windowsAppId: undefined }), {
    error: 'This editor build does not define a Windows app ID.',
  });
  const mac = notificationInvocation('darwin', '-x', 'B', options);
  assert.ok(!('error' in mac));
  assert.equal(mac.file, '/usr/bin/osascript');
  assert.deepEqual(mac.args.slice(-3), ['notify', '-x', 'B']);
  const linux = notificationInvocation('linux', '-x', 'B', options);
  assert.ok(!('error' in linux));
  assert.equal(linux.file, 'notify-send');
  assert.deepEqual(linux.args, ['--app-name=Shellmark', '--', '-x', 'B']);
});

test('sound command lines per platform', () => {
  const [windows] = soundInvocations('win32', 'C:\\a.wav');
  assert.match(windows.file, /powershell\.exe$/);
  assert.deepEqual(windows.env, { SHELLMARK_SOUND: 'C:\\a.wav' });
  assert.deepEqual(soundInvocations('darwin', '/a.wav'), [{ tool: 'afplay', file: '/usr/bin/afplay', args: ['/a.wav'] }]);
  assert.deepEqual(
    soundInvocations('linux', '/a.wav').map((h) => [h.file, h.args]),
    [
      ['paplay', ['/a.wav']],
      ['pw-play', ['/a.wav']],
      ['aplay', ['-q', '/a.wav']],
    ],
  );
});

test('the bundled sounds are 22.05 kHz 16-bit mono WAV files', () => {
  for (const [file, tones] of [
    [wavs[0], [0.12, 0.18]],
    [wavs[1], [0.15, 0.25]],
  ] as const) {
    const data = fs.readFileSync(file);
    assert.equal(data.toString('ascii', 0, 4), 'RIFF');
    assert.equal(data.toString('ascii', 8, 12), 'WAVE');
    assert.equal(data.readUInt16LE(22), 1);
    assert.equal(data.readUInt32LE(24), 22050);
    assert.equal(data.readUInt16LE(34), 16);
    const samples = tones.reduce((sum, seconds) => sum + Math.round(seconds * 22050), 0);
    assert.equal(data.length, 44 + samples * 2);
  }
});

describe('Unix delivery with fake tools', { skip: isWindows ? 'Unix only' : false }, () => {
  const fake = (folder: string, name: string, body: string) => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
  };
  const tools = (name: string) => {
    const folder = fs.mkdtempSync(path.join(dir, `${name}-`));
    return { folder, env: { PATH: folder } };
  };

  test('the first player that exists plays the sound', async () => {
    const { folder, env } = tools('aplay');
    const argsFile = path.join(folder, 'args.txt');
    fake(folder, 'aplay', `echo "$@" > '${argsFile}'`);
    assert.deepEqual(await playSound('/x.wav', 'linux', env), { ok: true });
    assert.equal(fs.readFileSync(argsFile, 'utf8').trim(), '-q /x.wav');
  });

  test('a player that fails is reported, without trying the next one', async () => {
    const { folder, env } = tools('paplay');
    fake(folder, 'paplay', 'echo "Connection refused." >&2; exit 1');
    fake(folder, 'aplay', 'exit 0');
    assert.deepEqual(await playSound('/x.wav', 'linux', env), { ok: false, reason: 'paplay failed: Connection refused.' });
  });

  test('no player found', async () => {
    const { env } = tools('none');
    assert.deepEqual(await playSound('/x.wav', 'linux', env), {
      ok: false,
      reason: 'no audio player was found. Install paplay, pw-play, or aplay.',
    });
  });

  test('notify-send missing or failing', async () => {
    const { folder, env } = tools('notify');
    assert.deepEqual(await showSystemNotification('T', 'B', options, 'linux', env), {
      ok: false,
      reason: 'notify-send was not found. Install the libnotify package for your distribution.',
    });
    fake(folder, 'notify-send', 'echo "Could not connect: No such file" >&2; exit 1');
    assert.deepEqual(await showSystemNotification('T', 'B', options, 'linux', env), {
      ok: false,
      reason: 'notify-send failed: Could not connect: No such file.',
    });
  });
});

describe('Windows delivery', { skip: isWindows ? false : 'Windows only' }, () => {
  const powershell = (script: string, env: NodeJS.ProcessEnv) =>
    spawnSync(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      env: { ...process.env, ...env },
      windowsHide: true,
      encoding: 'utf8',
    });

  test('the toast text keeps the title literal', (t) => {
    const lookup = powershell("(Get-StartApps | Where-Object AppID -like '*powershell.exe' | Select-Object -First 1).AppID", {});
    const appId = lookup.stdout.trim();
    if (!appId) {
      t.skip('no Windows PowerShell entry in the Start menu');
      return;
    }
    const title = 'Quote " <b>bold</b> &amp; $(whoami) ação';
    const script =
      '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n' +
      WINDOWS_TOAST_SCRIPT.replace('$notifier.Show([Windows.UI.Notifications.ToastNotification]::new($xml))', 'Write-Output $xml.GetXml()');
    assert.notEqual(script, WINDOWS_TOAST_SCRIPT);
    const result = powershell(script, { SHELLMARK_APP_ID: appId, SHELLMARK_TITLE: title, SHELLMARK_BODY: 'Body' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('Quote " &lt;b&gt;bold&lt;/b&gt; &amp;amp; $(whoami) ação'), result.stdout);
    assert.ok(result.stdout.includes('>Body<'), result.stdout);
  });

  test('an app ID without a Start menu entry is reported', async () => {
    assert.deepEqual(await showSystemNotification('T', 'B', { ...options, windowsAppId: 'Shellmark.Test.NotRegistered' }), {
      ok: false,
      reason: 'Windows has no Start menu entry for this VS Code installation.',
    });
  });

  test('both sounds load', () => {
    for (const file of wavs) {
      const result = powershell('(New-Object System.Media.SoundPlayer $env:SHELLMARK_SOUND).Load()', { SHELLMARK_SOUND: file });
      assert.equal(result.status, 0, result.stderr);
    }
  });

  test('a missing sound file is reported', async () => {
    const result = await playSound(path.join(dir, 'missing.wav'));
    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.reason : '', /^PowerShell could not play it: .+\.$/);
  });
});

test('osascript receives the title and body as arguments', { skip: isDarwin ? false : 'macOS only' }, () => {
  const invocation = notificationInvocation('darwin', '-x title', 'body "quoted"', options);
  assert.ok(!('error' in invocation));
  const args = [...invocation.args];
  args[3] = 'return (item 2 of argv) & "|" & (item 3 of argv)';
  const result = spawnSync(invocation.file, args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '-x title|body "quoted"');
});

test(
  'real system notification and sounds',
  { skip: process.env.SHELLMARK_TEST_SYSTEM_ALERTS === '1' ? false : 'set SHELLMARK_TEST_SYSTEM_ALERTS=1 to run' },
  async () => {
    const results = [
      await showSystemNotification('Shellmark test', 'This notification comes from the unit tests.', {
        ...options,
        windowsAppId: 'Microsoft.VisualStudioCode',
      }),
    ];
    for (const file of wavs) results.push(await playSound(file));
    for (const result of results) {
      console.log(JSON.stringify(result));
      assert.ok(result.ok || result.reason.length > 0);
    }
  },
);
