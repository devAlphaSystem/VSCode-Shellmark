import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  detailSentence,
  displayOutput,
  formatDuration,
  formatTime,
  outcomeSentence,
  plural,
  runState,
  safeForNotification,
  scheduleSummary,
  signedExitCode,
  toastMessage,
} from '../../format';
import type { RunRecord, Schedule } from '../../model';

const base: Schedule = { enabled: true, kind: 'interval', every: 1, unit: 'minutes', time: '09:00', days: [], since: 0 };
const nine = formatTime('09:00', 'en-US');
const run = (record: Partial<RunRecord> & Pick<RunRecord, 'status'>): RunRecord =>
  ({ trigger: 'manual', startedAt: 1_000_000, ownerPid: 1, finishedAt: 1_000_000 + 65_000, ...record }) as RunRecord;

test('formatTime uses the locale', () => {
  assert.match(nine, /^9:00\sAM$/);
  assert.equal(formatTime('21:05', 'de-DE'), '21:05');
});

test('schedule summaries', () => {
  assert.equal(scheduleSummary({ ...base, enabled: false }, 'en-US'), 'Manual');
  assert.equal(scheduleSummary(base, 'en-US'), 'Every minute');
  assert.equal(scheduleSummary({ ...base, every: 5 }, 'en-US'), 'Every 5 minutes');
  assert.equal(scheduleSummary({ ...base, unit: 'hours' }, 'en-US'), 'Every hour');
  assert.equal(scheduleSummary({ ...base, every: 2, unit: 'hours' }, 'en-US'), 'Every 2 hours');
  const daily = { ...base, kind: 'daily' as const };
  assert.equal(scheduleSummary({ ...daily, days: [0, 1, 2, 3, 4, 5, 6] }, 'en-US'), `Every day at ${nine}`);
  assert.equal(scheduleSummary({ ...daily, days: [1, 2, 3, 4, 5] }, 'en-US'), `Weekdays at ${nine}`);
  assert.equal(scheduleSummary({ ...daily, days: [0, 6] }, 'en-US'), `Weekends at ${nine}`);
  assert.equal(scheduleSummary({ ...daily, days: [0, 1, 3, 5] }, 'en-US'), `Mon, Wed, Fri, Sun at ${nine}`);
});

test('durations', () => {
  assert.equal(formatDuration(0), 'less than a second');
  assert.equal(formatDuration(999), 'less than a second');
  assert.equal(formatDuration(1000), '1 second');
  assert.equal(formatDuration(59_999), '59 seconds');
  assert.equal(formatDuration(60_000), '1 minute');
  assert.equal(formatDuration(61_000), '1 minute 1 second');
  assert.equal(formatDuration(125_000), '2 minutes 5 seconds');
  assert.equal(formatDuration(3_600_000), '1 hour');
  assert.equal(formatDuration(3_660_000), '1 hour 1 minute');
  assert.equal(formatDuration(7_500_000), '2 hours 5 minutes');
  assert.equal(plural(1, 'day'), '1 day');
  assert.equal(plural(0, 'day'), '0 days');
});

test('outcome sentences', () => {
  assert.equal(outcomeSentence(run({ status: 'succeeded' }), 'mine', 0), 'Succeeded.');
  assert.equal(outcomeSentence(run({ status: 'failed', reason: 'exitCode', exitCode: 3 }), 'mine', 0), 'Failed with exit code 3.');
  assert.equal(
    outcomeSentence(run({ status: 'failed', reason: 'signal', signal: 'SIGKILL' }), 'mine', 0),
    'Failed: the process was ended by SIGKILL.',
  );
  assert.equal(
    outcomeSentence(run({ status: 'failed', reason: 'timeLimit', minutes: 5 }), 'mine', 0),
    'Failed: it ran longer than its 5-minute limit and was stopped.',
  );
  assert.equal(
    outcomeSentence(run({ status: 'failed', reason: 'startError', message: 'bash was not found.' }), 'mine', 0),
    'Failed to start: bash was not found.',
  );
  assert.equal(outcomeSentence(run({ status: 'stopped', reason: 'user' }), 'mine', 0), 'Stopped.');
  assert.equal(
    outcomeSentence(run({ status: 'stopped', reason: 'windowClosed' }), 'mine', 0),
    'Stopped because the window running it closed.',
  );
  const running = run({ status: 'running' });
  assert.equal(outcomeSentence(running, 'mine', 1_012_000), 'Running for 12 seconds.');
  assert.equal(outcomeSentence(running, 'other', 1_000_500), 'Running in another window for less than a second.');
  assert.equal(outcomeSentence(running, 'mine'), 'Running.');
  assert.equal(outcomeSentence(running, 'other'), 'Running in another window.');
  assert.equal(outcomeSentence(running, 'dead', 0), 'Interrupted because the window running it quit unexpectedly.');
  assert.equal(outcomeSentence(run({ status: 'running', stopRequested: true }), 'other', 0), 'Stopping.');
});

test('detail sentences', () => {
  const finished = run({ status: 'succeeded', trigger: 'schedule' });
  assert.match(detailSentence(finished, 'en-US'), /^Started .+ by the schedule\. Took 1 minute 5 seconds\.$/);
  assert.match(detailSentence(run({ status: 'running' }), 'en-US'), /^Started .+ by you\.$/);
});

test('run states for the list and the command page', () => {
  assert.equal(runState(null, undefined), 'none');
  assert.equal(runState(run({ status: 'running' }), 'other'), 'running');
  // A run whose window quit unexpectedly is no longer running.
  assert.equal(runState(run({ status: 'running' }), 'dead'), 'stopped');
  assert.equal(runState(run({ status: 'failed', reason: 'exitCode', exitCode: 2 }), 'mine'), 'failed');
  assert.equal(runState(run({ status: 'succeeded' }), 'mine'), 'succeeded');
});

test('toast messages neutralize link syntax', () => {
  assert.equal(safeForNotification('[x](command:evil)'), '[x] (command:evil)');
  assert.equal(toastMessage('Build', run({ status: 'succeeded' })), '"Build" succeeded.');
  assert.equal(toastMessage('Build', run({ status: 'failed', reason: 'exitCode', exitCode: 3 })), '"Build" failed with exit code 3.');
  assert.equal(toastMessage('[a](b)', run({ status: 'succeeded' })), '"[a] (b)" succeeded.');
});

test('signed exit codes', () => {
  assert.equal(signedExitCode(4294967295), -1);
  assert.equal(signedExitCode(3221225786), -1073741510);
  assert.equal(signedExitCode(3), 3);
});

test('displayOutput strips ANSI codes and applies carriage returns', () => {
  assert.equal(displayOutput('\x1b[31mred\x1b[0m plain'), 'red plain');
  assert.equal(displayOutput('\x1b]0;title\x07after'), 'after');
  assert.equal(displayOutput('a\r\nb\r\n'), 'a\nb\n');
  assert.equal(displayOutput('10%\r50%\r100%\ndone'), '100%\ndone');
  assert.equal(displayOutput('progress 10%\r'), 'progress 10%');
});
