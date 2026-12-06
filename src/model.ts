export type ShellId = 'powershell' | 'pwsh' | 'cmd' | 'sh' | 'bash' | 'zsh';

export interface Actions {
  vscodeNotification: boolean;
  systemNotification: boolean;
  sound: boolean;
}

export interface Schedule {
  enabled: boolean;
  kind: 'interval' | 'daily';
  every: number;
  unit: 'minutes' | 'hours';
  time: string;
  days: number[];
  since: number;
}

export interface SavedCommand {
  id: string;
  title: string;
  lines: string[];
  shell: ShellId;
  cwd: string;
  timeLimitMinutes: number | null;
  schedule: Schedule;
  runMissed: boolean;
  onSuccess: Actions;
  onFailure: Actions;
  revision: number;
}

export interface CommandsFile {
  version: 1;
  commands: SavedCommand[];
}

export type RunRecord = { trigger: 'manual' | 'schedule'; startedAt: number; ownerPid: number } & (
  | { status: 'running'; stopRequested?: boolean }
  | { status: 'succeeded'; finishedAt: number }
  | { status: 'failed'; finishedAt: number; reason: 'exitCode'; exitCode: number }
  | { status: 'failed'; finishedAt: number; reason: 'signal'; signal: string }
  | { status: 'failed'; finishedAt: number; reason: 'timeLimit'; minutes: number }
  | { status: 'failed'; finishedAt: number; reason: 'startError'; message: string }
  | { status: 'stopped'; finishedAt: number; reason: 'user' | 'windowClosed' }
);

export interface StateEntry {
  lastOccurrence?: number;
  run?: RunRecord;
}

export interface StateFile {
  version: 1;
  commands: Record<string, StateEntry>;
}

export type StoreStatus = 'ready' | 'unreadable' | 'newer';

export interface CommandDraft {
  title: string;
  commandsText: string;
  shell: ShellId;
  cwd: string;
  timeLimit: string;
  scheduleEnabled: boolean;
  scheduleKind: 'interval' | 'daily';
  every: string;
  unit: 'minutes' | 'hours';
  time: string;
  days: number[];
  runMissed: boolean;
  onSuccess: Actions;
  onFailure: Actions;
}

export type FieldKey = 'title' | 'commandsText' | 'cwd' | 'timeLimit' | 'every' | 'time' | 'days';
export type FieldErrors = Partial<Record<FieldKey, string>>;
export type CommandFields = Omit<SavedCommand, 'id' | 'revision'>;
export type DraftResult = { ok: true; fields: CommandFields } | { ok: false; errors: FieldErrors };
export type ParsedCommands =
  | { status: 'ready'; file: CommandsFile }
  | { status: 'unreadable'; reason: string }
  | { status: 'newer' };

export const SHELL_IDS: readonly ShellId[] = ['powershell', 'pwsh', 'cmd', 'sh', 'bash', 'zsh'];
export const ALL_DAYS: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

const SHELL_LABELS: Record<ShellId, string> = {
  powershell: 'Windows PowerShell',
  pwsh: 'PowerShell 7 (pwsh)',
  cmd: 'Command Prompt (cmd)',
  sh: 'sh',
  bash: 'bash',
  zsh: 'zsh',
};

const MAX_EVERY = { minutes: 1440, hours: 168 };
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export function shellLabel(id: ShellId): string {
  return SHELL_LABELS[id];
}

/** Commands in the order of the list. */
export function byTitle(commands: readonly SavedCommand[]): SavedCommand[] {
  return [...commands].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
}

export function shellsFor(platform: string): { id: ShellId; label: string }[] {
  const ids: ShellId[] = platform === 'win32' ? ['powershell', 'pwsh', 'cmd'] : ['sh', 'bash', 'zsh', 'pwsh'];
  return ids.map((id) => ({ id, label: shellLabel(id) }));
}

export function defaultShell(platform: string, loginShell: string): ShellId {
  if (platform === 'win32') return 'powershell';
  const name = loginShell.split('/').pop();
  return name === 'bash' || name === 'zsh' || name === 'sh' ? name : 'sh';
}

export function defaultDraft(platform: string, loginShell: string): CommandDraft {
  return {
    title: '',
    commandsText: '',
    shell: defaultShell(platform, loginShell),
    cwd: '',
    timeLimit: '',
    scheduleEnabled: false,
    scheduleKind: 'interval',
    every: '1',
    unit: 'hours',
    time: '09:00',
    days: [...ALL_DAYS],
    runMissed: false,
    onSuccess: { vscodeNotification: false, systemNotification: false, sound: false },
    onFailure: { vscodeNotification: true, systemNotification: false, sound: false },
  };
}

export function toDraft(cmd: SavedCommand): CommandDraft {
  return {
    title: cmd.title,
    commandsText: cmd.lines.join('\n'),
    shell: cmd.shell,
    cwd: cmd.cwd,
    timeLimit: cmd.timeLimitMinutes === null ? '' : String(cmd.timeLimitMinutes),
    scheduleEnabled: cmd.schedule.enabled,
    scheduleKind: cmd.schedule.kind,
    every: String(cmd.schedule.every),
    unit: cmd.schedule.unit,
    time: cmd.schedule.time,
    days: [...cmd.schedule.days],
    runMissed: cmd.runMissed,
    onSuccess: { ...cmd.onSuccess },
    onFailure: { ...cmd.onFailure },
  };
}

function wholeNumber(text: string): number | null {
  const trimmed = text.trim();
  return /^\d{1,6}$/.test(trimmed) ? Number(trimmed) : null;
}

function inRange(value: number | null, min: number, max: number): value is number {
  return value !== null && value >= min && value <= max;
}

function isFullPath(cwd: string, platform: string): boolean {
  if (cwd === '~' || cwd.startsWith('~/') || (platform === 'win32' && cwd.startsWith('~\\'))) return true;
  if (platform === 'win32') return /^[a-zA-Z]:[\\/]/.test(cwd) || /^\\\\[^\\]+\\[^\\]+/.test(cwd);
  return cwd.startsWith('/');
}

export function validateDraft(draft: CommandDraft, platform: string): DraftResult {
  const errors: FieldErrors = {};
  const title = draft.title.trim();
  if (!title) errors.title = 'Enter a title.';

  const lines = draft.commandsText.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) errors.commandsText = 'Enter at least one command.';

  const cwd = draft.cwd.trim();
  if (cwd && !isFullPath(cwd, platform)) {
    errors.cwd = platform === 'win32' ? 'Enter a full path, such as C:\\Projects\\app.' : 'Enter a full path, such as ~/projects/app.';
  }

  const limit = wholeNumber(draft.timeLimit);
  if (draft.timeLimit.trim() !== '' && !inRange(limit, 1, 1440)) {
    errors.timeLimit = 'Enter a whole number from 1 to 1440, or leave it empty.';
  }

  // Only the active part of an enabled schedule is checked: disabled controls cannot be corrected,
  // so values there that do not pass are stored as the defaults instead.
  const every = wholeNumber(draft.every);
  const everyValid = inRange(every, 1, MAX_EVERY[draft.unit]);
  const timeValid = TIME_PATTERN.test(draft.time);
  const days = [...new Set(draft.days)].sort((a, b) => a - b);
  if (draft.scheduleEnabled && draft.scheduleKind === 'interval' && !everyValid) {
    errors.every = `Enter a whole number from 1 to ${MAX_EVERY[draft.unit]}.`;
  }
  if (draft.scheduleEnabled && draft.scheduleKind === 'daily') {
    if (!timeValid) errors.time = 'Enter a time.';
    if (days.length === 0) errors.days = 'Choose at least one day.';
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    fields: {
      title,
      lines,
      shell: draft.shell,
      cwd,
      timeLimitMinutes: limit,
      schedule: {
        enabled: draft.scheduleEnabled,
        kind: draft.scheduleKind,
        every: everyValid ? every : 1,
        unit: draft.unit,
        time: timeValid ? draft.time : '09:00',
        days: days.length > 0 ? days : [...ALL_DAYS],
        since: 0,
      },
      runMissed: draft.runMissed,
      onSuccess: { ...draft.onSuccess },
      onFailure: { ...draft.onFailure },
    },
  };
}

export function sameDraft(a: CommandDraft, b: CommandDraft): boolean {
  const days = (d: CommandDraft) => [...d.days].sort((x, y) => x - y).join(',');
  const sameActions = (x: Actions, y: Actions) =>
    x.vscodeNotification === y.vscodeNotification && x.systemNotification === y.systemNotification && x.sound === y.sound;
  return (
    a.title === b.title &&
    a.commandsText === b.commandsText &&
    a.shell === b.shell &&
    a.cwd === b.cwd &&
    a.timeLimit === b.timeLimit &&
    a.scheduleEnabled === b.scheduleEnabled &&
    a.scheduleKind === b.scheduleKind &&
    a.every === b.every &&
    a.unit === b.unit &&
    a.time === b.time &&
    days(a) === days(b) &&
    a.runMissed === b.runMissed &&
    sameActions(a.onSuccess, b.onSuccess) &&
    sameActions(a.onFailure, b.onFailure)
  );
}

/** What a command page holds about its command. */
export interface PageCopy {
  isNew: boolean;
  /** What the form shows, which may hold unsaved changes. */
  draft: CommandDraft;
  /** The stored version the page last took in, or the defaults for a new command. */
  savedDraft: CommandDraft;
  /** The stored schedule anchor, or null while the page has no stored version. */
  since: number | null;
  revision: number | null;
  deleted: boolean;
  /** The stored version changed while the draft had unsaved changes. */
  conflict: boolean;
}

/** The stored version of a command that a page last took in. A null revision means the page holds no stored version. */
export type StoredVersion = Pick<PageCopy, 'savedDraft' | 'since' | 'revision'>;

/** Whether `cmd` is that stored version. Any difference counts, also one that kept the revision, such as a hand edit. */
export function sameVersion(version: StoredVersion, cmd: SavedCommand): boolean {
  return cmd.revision === version.revision && cmd.schedule.since === version.since && sameDraft(toDraft(cmd), version.savedDraft);
}

export type StoredChange = 'none' | 'refreshed' | 'conflict' | 'deleted';

/**
 * Brings a page up to date with its stored command, or with its absence. The stored version replaces a draft without
 * unsaved changes; a draft with unsaved changes is kept, and the change becomes a conflict.
 */
export function followStored(page: PageCopy, cmd: SavedCommand | undefined): StoredChange {
  if (!cmd) {
    if (page.isNew || page.deleted) return 'none';
    Object.assign(page, { deleted: true, conflict: false, revision: null, since: null });
    return 'deleted';
  }
  if (!page.isNew && !page.deleted && sameVersion(page, cmd)) return 'none';
  const stored = toDraft(cmd);
  const keep = !sameDraft(page.draft, page.savedDraft) && !sameDraft(page.draft, stored);
  Object.assign(page, { isNew: false, deleted: false, savedDraft: stored, since: cmd.schedule.since, revision: cmd.revision, conflict: keep });
  if (keep) return 'conflict';
  page.draft = stored;
  return 'refreshed';
}

export function scheduleChanged(a: Schedule, b: Schedule): boolean {
  return (
    a.enabled !== b.enabled ||
    a.kind !== b.kind ||
    a.every !== b.every ||
    a.unit !== b.unit ||
    a.time !== b.time ||
    a.days.join(',') !== b.days.join(',')
  );
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isBoolean = (v: unknown) => typeof v === 'boolean';
const isString = (v: unknown) => typeof v === 'string';
const isInteger = (v: unknown) => Number.isInteger(v);
const isActions = (v: unknown) =>
  isObject(v) && isBoolean(v.vscodeNotification) && isBoolean(v.systemNotification) && isBoolean(v.sound);

/** Checks the shape of a draft that comes from outside the extension host. */
export function isDraft(value: unknown): value is CommandDraft {
  return (
    isObject(value) &&
    isString(value.title) &&
    isString(value.commandsText) &&
    SHELL_IDS.includes(value.shell as ShellId) &&
    isString(value.cwd) &&
    isString(value.timeLimit) &&
    isBoolean(value.scheduleEnabled) &&
    (value.scheduleKind === 'interval' || value.scheduleKind === 'daily') &&
    isString(value.every) &&
    (value.unit === 'minutes' || value.unit === 'hours') &&
    isString(value.time) &&
    Array.isArray(value.days) &&
    value.days.every((d) => isInteger(d) && d >= 0 && d <= 6) &&
    isBoolean(value.runMissed) &&
    isActions(value.onSuccess) &&
    isActions(value.onFailure)
  );
}

function structuralProblem(raw: Record<string, unknown>): string | null {
  const schedule = isObject(raw.schedule) ? raw.schedule : {};
  const checks: [string, boolean][] = [
    ['id', typeof raw.id === 'string' && raw.id !== ''],
    ['title', isString(raw.title)],
    ['lines', Array.isArray(raw.lines) && raw.lines.every(isString)],
    ['shell', SHELL_IDS.includes(raw.shell as ShellId)],
    ['cwd', isString(raw.cwd)],
    ['timeLimitMinutes', raw.timeLimitMinutes === null || isInteger(raw.timeLimitMinutes)],
    ['schedule', isObject(raw.schedule)],
    ['schedule.enabled', isBoolean(schedule.enabled)],
    ['schedule.kind', schedule.kind === 'interval' || schedule.kind === 'daily'],
    ['schedule.every', isInteger(schedule.every)],
    ['schedule.unit', schedule.unit === 'minutes' || schedule.unit === 'hours'],
    ['schedule.time', isString(schedule.time)],
    ['schedule.days', Array.isArray(schedule.days) && schedule.days.every((d) => isInteger(d) && d >= 0 && d <= 6)],
    ['schedule.since', Number.isFinite(schedule.since)],
    ['runMissed', isBoolean(raw.runMissed)],
    ['onSuccess', isActions(raw.onSuccess)],
    ['onFailure', isActions(raw.onFailure)],
    ['revision', isInteger(raw.revision) && (raw.revision as number) >= 1],
  ];
  const failed = checks.find(([, ok]) => !ok);
  return failed ? `the "${failed[0]}" field is missing or invalid.` : null;
}

export function parseCommandsFile(text: string, platform: string): ParsedCommands {
  const unreadable = (reason: string): ParsedCommands => ({ status: 'unreadable', reason });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return unreadable(`Invalid JSON: ${(error as Error).message}`);
  }
  if (!isObject(data)) return unreadable('The file must contain a JSON object.');
  if (typeof data.version !== 'number') return unreadable('The "version" field is missing or invalid.');
  if (data.version > 1) return { status: 'newer' };
  if (data.version !== 1) return unreadable('The "version" field must be 1.');
  if (!Array.isArray(data.commands)) return unreadable('The "commands" field must be a list.');

  const ids = new Set<string>();
  const commands: SavedCommand[] = [];
  for (const [index, raw] of data.commands.entries()) {
    const name = isObject(raw) && isString(raw.title) ? `Command "${raw.title}"` : `Command ${index + 1}`;
    if (!isObject(raw)) return unreadable(`${name}: it must be a JSON object.`);
    const problem = structuralProblem(raw);
    if (problem) return unreadable(`${name}: ${problem}`);
    const stored = raw as unknown as SavedCommand;
    if (ids.has(stored.id)) return unreadable(`${name}: another command has the same id.`);
    ids.add(stored.id);
    const checked = validateDraft(toDraft(stored), platform);
    if (!checked.ok) return unreadable(`${name}: ${Object.values(checked.errors)[0]}`);
    commands.push({
      id: stored.id,
      ...checked.fields,
      schedule: { ...checked.fields.schedule, since: stored.schedule.since },
      revision: stored.revision,
    });
  }
  return { status: 'ready', file: { version: 1, commands } };
}
