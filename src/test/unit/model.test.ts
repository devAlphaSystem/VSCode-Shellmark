import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type CommandDraft,
  type PageCopy,
  type SavedCommand,
  defaultDraft,
  defaultShell,
  followStored,
  isDraft,
  parseCommandsFile,
  sameDraft,
  scheduleChanged,
  shellsFor,
  toDraft,
  validateDraft,
} from '../../model';

const draft = (changes: Partial<CommandDraft> = {}): CommandDraft => ({
  ...defaultDraft('linux', '/bin/bash'),
  title: 'Build',
  commandsText: 'npm run build',
  ...changes,
});

const errorsOf = (d: CommandDraft, platform = 'linux') => {
  const result = validateDraft(d, platform);
  return result.ok ? {} : result.errors;
};

const stored = (changes: Partial<SavedCommand> = {}): SavedCommand => {
  const result = validateDraft(draft(), 'linux');
  assert.ok(result.ok);
  return { id: 'a', ...result.fields, revision: 1, ...changes };
};

test('shells and defaults per platform', () => {
  assert.deepEqual(
    shellsFor('win32').map((s) => s.label),
    ['Windows PowerShell', 'PowerShell 7 (pwsh)', 'Command Prompt (cmd)'],
  );
  assert.deepEqual(
    shellsFor('darwin').map((s) => s.id),
    ['sh', 'bash', 'zsh', 'pwsh'],
  );
  assert.equal(defaultShell('win32', ''), 'powershell');
  assert.equal(defaultShell('darwin', '/bin/zsh'), 'zsh');
  assert.equal(defaultShell('linux', '/usr/bin/bash'), 'bash');
  assert.equal(defaultShell('linux', '/usr/bin/fish'), 'sh');
  assert.equal(defaultShell('linux', ''), 'sh');
});

test('the default draft', () => {
  const d = defaultDraft('linux', '/bin/sh');
  assert.equal(d.scheduleEnabled, false);
  assert.equal(d.scheduleKind, 'interval');
  assert.equal(d.every, '1');
  assert.equal(d.unit, 'hours');
  assert.equal(d.time, '09:00');
  assert.deepEqual(d.days, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(d.runMissed, false);
  assert.deepEqual(d.onSuccess, { vscodeNotification: false, systemNotification: false, sound: false });
  assert.deepEqual(d.onFailure, { vscodeNotification: true, systemNotification: false, sound: false });
});

test('a valid draft becomes fields, with blank lines removed and text trimmed', () => {
  const result = validateDraft(draft({ title: '  Build  ', commandsText: '\n  \nnpm ci\r\n\r\nnpm test\n', cwd: ' ~/app ', timeLimit: '30' }), 'linux');
  assert.ok(result.ok);
  assert.equal(result.fields.title, 'Build');
  assert.deepEqual(result.fields.lines, ['npm ci', 'npm test']);
  assert.equal(result.fields.cwd, '~/app');
  assert.equal(result.fields.timeLimitMinutes, 30);
  assert.equal(result.fields.schedule.since, 0);
});

test('validation messages', () => {
  assert.deepEqual(errorsOf(draft({ title: '  ' })), { title: 'Enter a title.' });
  assert.deepEqual(errorsOf(draft({ commandsText: ' \n \n' })), { commandsText: 'Enter at least one command.' });
  assert.deepEqual(errorsOf(draft({ cwd: 'projects/app' })), { cwd: 'Enter a full path, such as ~/projects/app.' });
  assert.deepEqual(errorsOf(draft({ cwd: 'Projects\\app' }), 'win32'), { cwd: 'Enter a full path, such as C:\\Projects\\app.' });
  for (const timeLimit of ['0', '1441', '1.5', 'abc', '-3']) {
    assert.deepEqual(errorsOf(draft({ timeLimit })), { timeLimit: 'Enter a whole number from 1 to 1440, or leave it empty.' });
  }
  const scheduled = { scheduleEnabled: true } as const;
  assert.deepEqual(errorsOf(draft({ ...scheduled, every: '0', unit: 'minutes' })), { every: 'Enter a whole number from 1 to 1440.' });
  assert.deepEqual(errorsOf(draft({ ...scheduled, every: '169', unit: 'hours' })), { every: 'Enter a whole number from 1 to 168.' });
  assert.deepEqual(errorsOf(draft({ ...scheduled, scheduleKind: 'daily', time: '' })), { time: 'Enter a time.' });
  assert.deepEqual(errorsOf(draft({ ...scheduled, scheduleKind: 'daily', days: [] })), { days: 'Choose at least one day.' });
});

test('accepted paths', () => {
  for (const cwd of ['', '~', '~/x', '/srv/app']) assert.deepEqual(errorsOf(draft({ cwd })), {});
  for (const cwd of ['C:\\Projects\\app', 'd:/work', '\\\\server\\share\\x', '~\\x', '~/x']) {
    assert.deepEqual(errorsOf(draft({ cwd }), 'win32'), {});
  }
  assert.deepEqual(errorsOf(draft({ cwd: 'C:' }), 'win32'), { cwd: 'Enter a full path, such as C:\\Projects\\app.' });
});

test('inactive schedule fields are not checked and are stored as defaults', () => {
  const off = validateDraft(draft({ scheduleEnabled: false, every: 'x', time: '', days: [] }), 'linux');
  assert.ok(off.ok);
  assert.equal(off.fields.schedule.every, 1);
  assert.equal(off.fields.schedule.time, '09:00');
  assert.deepEqual(off.fields.schedule.days, [0, 1, 2, 3, 4, 5, 6]);
  const daily = validateDraft(draft({ scheduleEnabled: true, scheduleKind: 'daily', every: '0', days: [5, 1, 1] }), 'linux');
  assert.ok(daily.ok);
  assert.deepEqual(daily.fields.schedule.days, [1, 5]);
});

test('toDraft round-trips through validateDraft', () => {
  const cmd = stored({ timeLimitMinutes: 5 });
  const again = validateDraft(toDraft(cmd), 'linux');
  assert.ok(again.ok);
  assert.deepEqual({ id: cmd.id, ...again.fields, revision: cmd.revision }, cmd);
});

test('scheduleChanged compares the schedule settings only', () => {
  const a = stored().schedule;
  assert.equal(scheduleChanged(a, { ...a, since: 99 }), false);
  assert.equal(scheduleChanged(a, { ...a, every: 2 }), true);
  assert.equal(scheduleChanged(a, { ...a, enabled: !a.enabled }), true);
  assert.equal(scheduleChanged(a, { ...a, days: [1] }), true);
  assert.equal(scheduleChanged(a, { ...a, time: '10:00' }), true);
});

test('parseCommandsFile: valid input', () => {
  const cmd = stored({ schedule: { ...stored().schedule, since: 1234 } });
  const result = parseCommandsFile(JSON.stringify({ version: 1, commands: [cmd] }), 'linux');
  assert.equal(result.status, 'ready');
  assert.ok(result.status === 'ready');
  assert.deepEqual(result.file.commands, [cmd]);
  assert.equal(result.file.commands[0].schedule.since, 1234);
});

test('parseCommandsFile: problems', () => {
  const reason = (text: string) => {
    const result = parseCommandsFile(text, 'linux');
    return result.status === 'unreadable' ? result.reason : result.status;
  };
  assert.match(reason('{"version": 1,'), /^Invalid JSON: /);
  assert.equal(reason('[]'), 'The file must contain a JSON object.');
  assert.equal(reason('{"commands": []}'), 'The "version" field is missing or invalid.');
  assert.equal(reason('{"version": 0, "commands": []}'), 'The "version" field must be 1.');
  assert.equal(reason('{"version": 2, "commands": "anything"}'), 'newer');
  assert.equal(reason('{"version": 1, "commands": {}}'), 'The "commands" field must be a list.');
  assert.equal(reason('{"version": 1, "commands": [3]}'), 'Command 1: it must be a JSON object.');
  const wrongShell = { ...stored(), shell: 'fish' };
  assert.equal(reason(JSON.stringify({ version: 1, commands: [wrongShell] })), 'Command "Build": the "shell" field is missing or invalid.');
  const wrongEvery = { ...stored(), schedule: { ...stored().schedule, every: '5' } };
  assert.equal(
    reason(JSON.stringify({ version: 1, commands: [wrongEvery] })),
    'Command "Build": the "schedule.every" field is missing or invalid.',
  );
  assert.equal(
    reason(JSON.stringify({ version: 1, commands: [stored(), stored({ title: 'Other' })] })),
    'Command "Other": another command has the same id.',
  );
  assert.equal(reason(JSON.stringify({ version: 1, commands: [stored({ lines: [] })] })), 'Command "Build": Enter at least one command.');
});

test('isDraft accepts drafts and rejects other shapes', () => {
  assert.equal(isDraft(draft()), true);
  assert.equal(isDraft({ ...draft(), shell: 'fish' }), false);
  assert.equal(isDraft({ ...draft(), days: [7] }), false);
  assert.equal(isDraft({ ...draft(), onSuccess: { sound: true } }), false);
  assert.equal(isDraft({ ...draft(), every: 5 }), false);
  assert.equal(isDraft(null), false);
});

test('sameDraft ignores key and day order', () => {
  const a = draft({ days: [5, 1] });
  const reordered = Object.fromEntries(Object.entries(a).reverse()) as unknown as CommandDraft;
  assert.equal(sameDraft(a, { ...reordered, days: [1, 5] }), true);
  assert.equal(sameDraft(a, { ...a, onFailure: { ...a.onFailure, sound: true } }), false);
  assert.equal(sameDraft(a, { ...a, title: 'Other' }), false);
});

test('followStored: a page without unsaved changes takes in any stored change, also one that kept the revision', () => {
  const cmd = stored({ schedule: { ...stored().schedule, since: 5 } });
  const page = (): PageCopy => ({ isNew: false, draft: toDraft(cmd), savedDraft: toDraft(cmd), since: 5, revision: 1, deleted: false, conflict: false });

  const unchanged = page();
  assert.equal(followStored(unchanged, cmd), 'none');

  const handEdited = { ...cmd, lines: ['npm test'] };
  const clean = page();
  assert.equal(followStored(clean, handEdited), 'refreshed');
  assert.equal(clean.draft.commandsText, 'npm test');
  assert.deepEqual(clean.savedDraft, clean.draft);

  const newSince = page();
  assert.equal(followStored(newSince, { ...cmd, schedule: { ...cmd.schedule, since: 9 } }), 'refreshed');
  assert.equal(newSince.since, 9);

  const newRevision = page();
  assert.equal(followStored(newRevision, { ...cmd, title: 'Renamed', revision: 2 }), 'refreshed');
  assert.deepEqual([newRevision.draft.title, newRevision.revision], ['Renamed', 2]);
});

test('followStored: unsaved changes are kept and a stored change becomes a conflict', () => {
  const cmd = stored();
  const dirty = (): PageCopy => ({
    isNew: false,
    draft: { ...toDraft(cmd), title: 'Mine' },
    savedDraft: toDraft(cmd),
    since: cmd.schedule.since,
    revision: 1,
    deleted: false,
    conflict: false,
  });

  const page = dirty();
  assert.equal(followStored(page, { ...cmd, lines: ['npm test'] }), 'conflict');
  assert.deepEqual([page.draft.title, page.savedDraft.commandsText, page.conflict], ['Mine', 'npm test', true]);

  const same = dirty();
  assert.equal(followStored(same, { ...cmd, title: 'Mine', revision: 2 }), 'refreshed', 'the other window saved the same thing');
  assert.deepEqual([same.conflict, same.revision], [false, 2]);

  const gone = dirty();
  assert.equal(followStored(gone, undefined), 'deleted');
  assert.deepEqual([gone.deleted, gone.revision, gone.since, gone.draft.title], [true, null, null, 'Mine']);
  assert.equal(followStored(gone, undefined), 'none');
  assert.equal(followStored(gone, { ...cmd, revision: 3 }), 'conflict', 'saved again elsewhere');
  assert.equal(gone.deleted, false);

  const fresh: PageCopy = { isNew: true, draft: draft(), savedDraft: draft(), since: null, revision: null, deleted: false, conflict: false };
  assert.equal(followStored(fresh, undefined), 'none', 'a new command is not deleted');
});
