import { detailSentence, displayOutput, formatDateTime, outcomeSentence, plural, runState } from "../format";
import type { HostMessage, InitMessage, PersistedState, RunView, UpdateMessage, WebviewMessage } from "../messages";
import { type Actions, type CommandDraft, type FieldErrors, type FieldKey, type Schedule, type ShellId, type StoreStatus, sameDraft, scheduleChanged, shellLabel, validateDraft } from "../model";
import { nextOccurrence } from "../schedule";

/** A place in the output of the run that started at `run`. */
type Reading = { run: number; top: number };

/**
 * What the page keeps with `setState`: what the host restores after a reload, how far each scrolling part of the page
 * was scrolled, where the user was reading the output, and which settings section is open.
 */
type SavedState = PersistedState & { scroll?: Record<string, number>; reading?: Reading; open?: string };

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewMessage): void;
  getState(): SavedState | undefined;
  setState(state: SavedState): void;
};

interface PageState extends PersistedState {
  platform: string;
  locale: string;
  storeStatus: StoreStatus;
  run: RunView | null;
  output: string;
  saving: boolean;
  /** The draft sent with the save in progress. */
  pendingSave?: CommandDraft;
  justSaved: boolean;
  saveError: string;
  runPending: boolean;
  runRefused: boolean;
  /** Fields the user changed since the page opened or was last saved. */
  edited: Set<FieldKey>;
  /** Fields whose errors are shown: changed and then left. */
  touched: Set<FieldKey>;
  showAllErrors: boolean;
  /** Errors from the extension host, such as a folder that cannot be used; cleared when the field changes. */
  hostErrors: FieldErrors;
}

const vscode = acquireVsCodeApi();
const FIELD_ORDER: FieldKey[] = ["title", "commandsText", "cwd", "timeLimit", "every", "time", "days"];
const ACTION_KEYS: (keyof Actions)[] = ["vscodeNotification", "systemNotification", "sound"];
const SCROLL_SLACK_PX = 4;
const SCROLL_SAVE_MS = 200;

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
/** What scrolls on its own: everything below the header in a narrow editor, each column in a wide one. */
const scrollers: Record<string, HTMLElement> = {
  main: document.querySelector("main") as HTMLElement,
  primary: byId("primary"),
  settings: byId("settings"),
};
const el = {
  run: byId<HTMLButtonElement>("run"),
  stop: byId<HTMLButtonElement>("stop"),
  save: byId<HTMLButtonElement>("save"),
  delete: byId<HTMLButtonElement>("delete"),
  saveState: byId<HTMLSpanElement>("save-state"),
  runHint: byId<HTMLSpanElement>("run-hint"),
  saveError: byId<HTMLParagraphElement>("save-error"),
  banner: byId<HTMLDivElement>("banner"),
  bannerText: byId<HTMLSpanElement>("banner-text"),
  bannerAction: byId<HTMLButtonElement>("banner-action"),
  lastRun: byId<HTMLElement>("last-run"),
  runStatus: byId<HTMLParagraphElement>("run-status"),
  runDetail: byId<HTMLParagraphElement>("run-detail"),
  outputEmpty: byId<HTMLParagraphElement>("output-empty"),
  output: byId<HTMLPreElement>("output"),
  title: byId<HTMLInputElement>("title"),
  commandsText: byId<HTMLTextAreaElement>("commandsText"),
  gutter: byId<HTMLDivElement>("gutter"),
  cmdHelp: byId<HTMLParagraphElement>("commandsText-cmd-help"),
  shell: byId<HTMLSelectElement>("shell"),
  cwd: byId<HTMLInputElement>("cwd"),
  browse: byId<HTMLButtonElement>("browse"),
  timeLimit: byId<HTMLInputElement>("timeLimit"),
  scheduleEnabled: byId<HTMLInputElement>("scheduleEnabled"),
  scheduleOff: byId<HTMLParagraphElement>("schedule-off"),
  scheduleDetails: byId<HTMLDivElement>("schedule-details"),
  kindInterval: byId<HTMLInputElement>("kind-interval"),
  kindDaily: byId<HTMLInputElement>("kind-daily"),
  every: byId<HTMLInputElement>("every"),
  unit: byId<HTMLSelectElement>("unit"),
  time: byId<HTMLInputElement>("time"),
  days: byId<HTMLDivElement>("days"),
  runMissed: byId<HTMLInputElement>("runMissed"),
  scheduleNext: byId<HTMLParagraphElement>("schedule-next"),
};
const dayBoxes = [...el.days.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
const actionBox = (group: "onSuccess" | "onFailure", key: keyof Actions) => byId<HTMLInputElement>(`${group}-${key}`);
const fieldInputs: Record<FieldKey, HTMLElement> = {
  title: el.title,
  commandsText: el.commandsText,
  cwd: el.cwd,
  timeLimit: el.timeLimit,
  every: el.every,
  time: el.time,
  days: el.days,
};
/** Header controls that can disappear or turn off while they have focus. */
const headerControls: HTMLElement[] = [el.run, el.stop, el.save, el.delete, el.banner, el.bannerAction];
/** The settings sections. Each one opens and closes with the button in its heading, and at most one is open. */
const folds = [...document.querySelectorAll<HTMLElement>(".fold")];
const foldPart = <T extends HTMLElement>(fold: HTMLElement, selector: string) => fold.querySelector(selector) as T;

let page: PageState | undefined;
let elapsedTimer: number | undefined;
/** Where the user is reading the output. Without it, the output box is at its end and scrolls to new output. */
let reading: Reading | undefined;

const isDirty = (p: PageState) => !sameDraft(p.draft, p.savedDraft);
const isRunning = (p: PageState) => p.run?.status === "running" && p.run.live !== "dead";
const atBottom = (node: HTMLElement) => node.scrollTop + node.clientHeight >= node.scrollHeight - SCROLL_SLACK_PX;
const canFocus = (node: HTMLElement) => !(node instanceof HTMLButtonElement && node.disabled) && node.getClientRects().length > 0;

/** Live regions announce every change of their text, so text is set only when it differs. */
function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** A button that is busy keeps its focus, unlike a disabled one. */
function setBusy(button: HTMLButtonElement, busy: boolean): void {
  if (busy) button.setAttribute("aria-disabled", "true");
  else button.removeAttribute("aria-disabled");
}

const isBusy = (button: HTMLButtonElement) => button.getAttribute("aria-disabled") === "true";

/** When a focused header control disappears or turns off, focus moves to the control that replaced it or the nearest one. */
function keepFocus(before: Element | null): void {
  if (!(before instanceof HTMLElement) || !headerControls.includes(before) || canFocus(before)) return;
  const partner = before === el.run ? el.stop : before === el.stop ? el.run : undefined;
  [partner, el.save, el.run, el.stop].find((node) => node && canFocus(node))?.focus();
}

/** Scrolls the output to its end while it follows new output. */
function followToEnd(): void {
  if (!reading) el.output.scrollTop = el.output.scrollHeight;
}

/**
 * Opens the settings section `id` and closes the others, or closes them all when `id` is undefined. A section that
 * opens with an animation clips its content until the animation ends, so that nothing spills over the sections below.
 */
function openFold(id: string | undefined, animate: boolean): void {
  for (const fold of folds) {
    const open = fold.id === id;
    if (fold.classList.contains("open") === open) continue;
    const body = foldPart(fold, ".fold-body");
    fold.classList.toggle("instant", !animate);
    fold.classList.toggle("moving", open && animate && parseFloat(getComputedStyle(body).transitionDuration) > 0);
    fold.classList.toggle("open", open);
    foldPart(fold, ".fold-toggle").setAttribute("aria-expanded", String(open));
    if (!animate) {
      void body.offsetHeight;
      fold.classList.remove("instant");
    }
  }
}

const openFoldId = () => folds.find((fold) => fold.classList.contains("open"))?.id;

/** The numbers in the gutter beside the commands, one for each line. */
const lineNumbers = (text: string) => Array.from({ length: text.split("\n").length }, (_, i) => i + 1).join("\n");

function fieldOf(target: EventTarget | null): FieldKey | undefined {
  if (!(target instanceof HTMLElement)) return undefined;
  if (el.days.contains(target)) return "days";
  return FIELD_ORDER.find((key) => fieldInputs[key] === target);
}

function readForm(current: CommandDraft): CommandDraft {
  const actions = (group: "onSuccess" | "onFailure") => Object.fromEntries(ACTION_KEYS.map((key) => [key, actionBox(group, key).checked])) as unknown as Actions;
  return {
    title: el.title.value,
    commandsText: el.commandsText.value,
    shell: (el.shell.value || current.shell) as ShellId,
    cwd: el.cwd.value,
    timeLimit: el.timeLimit.value,
    scheduleEnabled: el.scheduleEnabled.checked,
    scheduleKind: el.kindDaily.checked ? "daily" : "interval",
    every: el.every.value,
    unit: el.unit.value === "minutes" ? "minutes" : "hours",
    time: el.time.value,
    days: dayBoxes
      .filter((box) => box.checked)
      .map((box) => Number(box.value))
      .sort((a, b) => a - b),
    runMissed: el.runMissed.checked,
    onSuccess: actions("onSuccess"),
    onFailure: actions("onFailure"),
  };
}

function ensureShellOption(shell: ShellId, label = shellLabel(shell)): void {
  if ([...el.shell.options].some((option) => option.value === shell)) return;
  const option = document.createElement("option");
  option.value = shell;
  option.textContent = label;
  el.shell.append(option);
}

/** Puts the draft into the form. Only for drafts that come from outside, never while typing. */
function fillForm(p: PageState): void {
  const d = p.draft;
  ensureShellOption(d.shell);
  el.title.value = d.title;
  el.commandsText.value = d.commandsText;
  el.shell.value = d.shell;
  el.cwd.value = d.cwd;
  el.timeLimit.value = d.timeLimit;
  el.scheduleEnabled.checked = d.scheduleEnabled;
  el.kindInterval.checked = d.scheduleKind === "interval";
  el.kindDaily.checked = d.scheduleKind === "daily";
  el.every.value = d.every;
  el.unit.value = d.unit;
  el.time.value = d.time;
  for (const box of dayBoxes) box.checked = d.days.includes(Number(box.value));
  el.runMissed.checked = d.runMissed;
  for (const group of ["onSuccess", "onFailure"] as const) {
    for (const key of ACTION_KEYS) actionBox(group, key).checked = d[group][key];
  }
}

function setOutput(p: PageState, raw: string): void {
  if (!raw.startsWith(p.output)) reading = undefined;
  p.output = raw;
  el.output.textContent = displayOutput(raw);
}

/** Brings the last run into view, with the output scrolled to its end. */
function revealOutput(): void {
  reading = undefined;
  followToEnd();
  el.lastRun.scrollIntoView({ block: "nearest" });
  if (page) persist(page);
}

/** The schedule a draft describes, or null while its schedule fields do not pass validation. */
function scheduleOf(p: PageState, d: CommandDraft): Schedule | null {
  const checked = validateDraft({ ...d, title: "x", commandsText: "x", cwd: "", timeLimit: "" }, p.platform);
  return checked.ok ? checked.fields.schedule : null;
}

function nextRunText(p: PageState): string {
  if (p.deleted || !p.draft.scheduleEnabled) return "";
  const schedule = scheduleOf(p, p.draft);
  if (!schedule) return "";
  const saved = scheduleOf(p, p.savedDraft);
  const now = Date.now();
  const since = p.since !== null && saved && !scheduleChanged(saved, schedule) ? p.since : now;
  const next = nextOccurrence({ ...schedule, since }, now);
  return next === null ? "" : `Next run: ${formatDateTime(next, p.locale)}.`;
}

function runHint(p: PageState, dirty: boolean): string {
  if (p.storeStatus !== "ready") return "The data file cannot be read, so commands cannot run.";
  if (p.isNew) return "Save the command before you run it.";
  if (p.deleted) return "This command was deleted. Save it to run it again.";
  if (dirty) return "Save your changes before you run it.";
  return "";
}

type Banner = { text: string; action?: { label: string; message: WebviewMessage } };

function banner(p: PageState): Banner | undefined {
  if (p.storeStatus === "unreadable") {
    return {
      text: "Shellmark cannot read its data file, so changes cannot be saved. Fix the file, then try again.",
      action: { label: "Open Data File", message: { type: "openDataFile" } },
    };
  }
  if (p.storeStatus === "newer") {
    return { text: "The data file was saved by a newer version of Shellmark. Update this extension to save changes." };
  }
  if (p.deleted && !p.isNew) return { text: "This command was deleted in another window. Save to keep it, or close this page." };
  if (p.conflict) {
    return {
      text: "This command was changed in another window. Save again to replace that version with yours.",
      action: { label: "Discard My Changes", message: { type: "discard" } },
    };
  }
  return undefined;
}

let bannerMessage: WebviewMessage | undefined;

function visibleErrors(p: PageState): FieldErrors {
  const checked = validateDraft(p.draft, p.platform);
  const errors: FieldErrors = { ...(checked.ok ? {} : checked.errors) };
  for (const key of FIELD_ORDER) {
    if (!p.showAllErrors && !p.touched.has(key)) delete errors[key];
  }
  return { ...errors, ...p.hostErrors };
}

function renderErrors(p: PageState): void {
  const errors = visibleErrors(p);
  for (const key of FIELD_ORDER) {
    const message = errors[key];
    const node = byId<HTMLParagraphElement>(`${key}-error`);
    setText(node, message ?? "");
    node.hidden = !message;
    if (message) fieldInputs[key].setAttribute("aria-invalid", "true");
    else fieldInputs[key].removeAttribute("aria-invalid");
  }
  for (const fold of folds) {
    const count = FIELD_ORDER.filter((key) => errors[key] && fold.contains(fieldInputs[key])).length;
    setText(foldPart(fold, ".fold-errors"), count > 0 ? plural(count, "error") : "");
  }
}

/** Focuses the first field with an error, which opens its section and brings it into view. */
function focusFirstError(p: PageState): void {
  const errors = visibleErrors(p);
  const first = FIELD_ORDER.find((key) => errors[key]);
  const target = first === "days" ? dayBoxes.find((box) => !box.disabled) : first ? fieldInputs[first] : undefined;
  const fold = target?.closest<HTMLElement>(".fold");
  if (fold && fold.id !== openFoldId()) {
    openFold(fold.id, true);
    persist(p);
  }
  target?.focus();
}

function renderRunStatus(p: PageState): void {
  setText(el.runStatus, p.runRefused ? "This command is already running." : p.run ? outcomeSentence(p.run, p.run.live, Date.now()) : "This command has not run yet.");
}

function render(p: PageState): void {
  const focused = document.activeElement;
  const dirty = isDirty(p);
  const ready = p.storeStatus === "ready";
  const running = isRunning(p);

  const hint = runHint(p, dirty);
  el.run.hidden = running;
  el.run.disabled = hint !== "";
  setBusy(el.run, p.runPending);
  el.stop.hidden = !running;
  setBusy(el.stop, running && p.run?.status === "running" && p.run.stopRequested === true);
  setText(el.runHint, running ? "" : hint);
  el.save.disabled = !ready;
  setBusy(el.save, p.saving);
  el.delete.hidden = p.isNew || p.deleted;
  el.delete.disabled = !ready;
  setText(el.saveState, dirty ? "Unsaved changes." : p.justSaved ? "Saved." : "");
  setText(el.saveError, p.saveError);
  el.saveError.hidden = p.saveError === "";

  const shown = banner(p);
  el.banner.hidden = !shown;
  setText(el.bannerText, shown?.text ?? "");
  el.bannerAction.hidden = !shown?.action;
  setText(el.bannerAction, shown?.action?.label ?? "");
  bannerMessage = shown?.action?.message;

  el.lastRun.hidden = p.isNew;
  renderRunStatus(p);
  el.runStatus.setAttribute("aria-busy", String(running));
  el.runStatus.dataset.state = p.runRefused ? "running" : runState(p.run, p.run?.live);
  setText(el.runDetail, p.run ? detailSentence(p.run, p.locale) : "");
  el.runDetail.hidden = !p.run;
  el.output.hidden = !p.run || p.output === "";
  el.outputEmpty.hidden = !p.run || p.output !== "" || running;
  followToEnd();
  if (running && elapsedTimer === undefined) {
    elapsedTimer = window.setInterval(() => page && renderRunStatus(page), 1000);
  } else if (!running && elapsedTimer !== undefined) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = undefined;
  }

  const d = p.draft;
  setText(el.gutter, lineNumbers(d.commandsText));
  const cmd = d.shell === "cmd";
  el.cmdHelp.hidden = !cmd;
  el.commandsText.setAttribute("aria-describedby", cmd ? "commandsText-help commandsText-cmd-help commandsText-error" : "commandsText-help commandsText-error");
  el.scheduleDetails.hidden = !d.scheduleEnabled;
  el.scheduleOff.hidden = d.scheduleEnabled;
  if (el.scheduleDetails.hidden && el.scheduleDetails.contains(focused)) el.scheduleEnabled.focus();
  el.every.disabled = el.unit.disabled = d.scheduleKind !== "interval";
  el.time.disabled = d.scheduleKind !== "daily";
  for (const box of dayBoxes) box.disabled = el.time.disabled;
  setText(el.scheduleNext, nextRunText(p));

  renderErrors(p);
  keepFocus(focused);
}

function persist(p: PageState): void {
  const { id, isNew, draft, savedDraft, since, revision, deleted, conflict } = p;
  const scroll = Object.fromEntries(Object.entries(scrollers).map(([key, node]) => [key, node.scrollTop]));
  vscode.setState({ id, isNew, draft, savedDraft, since, revision, deleted, conflict, scroll, reading, open: openFoldId() });
}

/** Tells the host about the current draft and keeps it for a reload. */
function report(p: PageState, conflict = false): void {
  vscode.postMessage(conflict ? { type: "draft", draft: p.draft, conflict: true } : { type: "draft", draft: p.draft });
  persist(p);
}

function save(p: PageState): void {
  if (p.saving || p.storeStatus !== "ready") return;
  p.showAllErrors = true;
  if (!validateDraft(p.draft, p.platform).ok) {
    render(p);
    focusFirstError(p);
    return;
  }
  p.saving = true;
  p.saveError = "";
  p.pendingSave = p.draft;
  vscode.postMessage({ type: "save", draft: p.draft });
  render(p);
}

function init(message: InitMessage): void {
  page = {
    id: message.id,
    platform: message.platform,
    locale: message.locale,
    isNew: message.isNew,
    draft: message.draft,
    savedDraft: message.savedDraft,
    since: message.since,
    revision: message.revision,
    deleted: message.deleted,
    conflict: message.conflict,
    storeStatus: message.storeStatus,
    run: message.run,
    output: "",
    saving: false,
    justSaved: false,
    saveError: "",
    runPending: false,
    runRefused: false,
    edited: new Set(),
    touched: new Set(),
    showAllErrors: false,
    hostErrors: {},
  };
  el.shell.replaceChildren();
  for (const shell of message.shells) ensureShellOption(shell.id, shell.label);
  fillForm(page);
  setOutput(page, message.output);
  render(page);
  const saved = vscode.getState();
  openFold(saved?.open, false);
  reading = saved?.reading?.run === message.run?.startedAt ? saved?.reading : undefined;
  for (const [key, node] of Object.entries(scrollers)) node.scrollTop = saved?.scroll?.[key] ?? 0;
  el.output.scrollTop = reading?.top ?? el.output.scrollHeight;
  persist(page);
  if (page.isNew) el.title.focus({ preventScroll: true });
}

function update(p: PageState, message: UpdateMessage): void {
  if (message.storeStatus !== undefined) p.storeStatus = message.storeStatus;
  if (message.deleted !== undefined) {
    p.deleted = message.deleted;
    if (p.deleted) Object.assign(p, { conflict: false, justSaved: false });
  }
  if (message.revision !== undefined) p.revision = message.revision;
  if (message.since !== undefined) p.since = message.since;
  let collided = false;
  if (message.draft) {
    const keep = message.conflict === true || (isDirty(p) && !sameDraft(p.draft, message.draft));
    collided = keep && !message.conflict;
    p.savedDraft = message.draft;
    p.isNew = false;
    p.conflict = keep;
    if (!keep) {
      p.draft = message.draft;
      p.hostErrors = {};
      fillForm(p);
    }
  }
  if (message.run !== undefined) {
    p.run = message.run;
    p.runPending = false;
    p.runRefused = false;
  }
  if (message.runRefused) {
    p.runRefused = true;
    p.runPending = false;
  }
  if (message.output !== undefined) setOutput(p, message.output);
  render(p);
  if (collided) report(p, true);
  else if (message.draft || message.revision !== undefined || message.deleted !== undefined || message.since !== undefined) persist(p);
}

window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  if (message.type === "init") {
    init(message);
    return;
  }
  const p = page;
  if (!p) return;
  switch (message.type) {
    case "update":
      update(p, message);
      return;
    case "saved":
      p.saving = false;
      Object.assign(p, {
        savedDraft: message.draft,
        since: message.since,
        revision: message.revision,
        isNew: false,
        deleted: false,
        conflict: false,
        justSaved: true,
        showAllErrors: false,
        hostErrors: {},
      });
      p.edited.clear();
      p.touched.clear();
      if (p.pendingSave && sameDraft(p.pendingSave, p.draft)) {
        p.draft = message.draft;
        fillForm(p);
      }
      p.pendingSave = undefined;
      render(p);
      report(p);
      return;
    case "saveResult":
      p.saving = false;
      p.pendingSave = undefined;
      if (message.errors) p.showAllErrors = true;
      if (message.message) p.saveError = `Could not save: ${message.message}`;
      if (message.conflict === "changed") p.conflict = true;
      if (message.conflict === "deleted") Object.assign(p, { deleted: true, conflict: false, justSaved: false });
      render(p);
      persist(p);
      if (message.errors) focusFirstError(p);
      else if (message.conflict) el.banner.focus();
      return;
    case "folderPicked":
      if (message.path !== undefined) {
        el.cwd.value = message.path;
        delete p.hostErrors.cwd;
        edited(p, "cwd");
      } else if (message.error) {
        p.hostErrors.cwd = message.error;
        render(p);
      }
      return;
    case "requestSave":
      save(p);
      return;
    case "revealOutput":
      revealOutput();
      return;
    case "deleteCanceled":
      el.delete.focus();
      return;
  }
});

function edited(p: PageState, field: FieldKey | undefined): void {
  p.draft = readForm(p.draft);
  p.justSaved = false;
  p.saveError = "";
  if (field) {
    delete p.hostErrors[field];
    p.edited.add(field);
  }
  render(p);
  report(p);
}

document.addEventListener("input", (event) => page && edited(page, fieldOf(event.target)));
document.addEventListener("change", (event) => {
  const field = fieldOf(event.target);
  if (page && field) page.touched.add(field);
  if (page) edited(page, field);
});
document.addEventListener("focusout", (event) => {
  const field = fieldOf(event.target);
  if (!page || !field || !page.edited.has(field)) return;
  page.touched.add(field);
  renderErrors(page);
});
let scrollSaveTimer: number | undefined;
function persistSoon(): void {
  window.clearTimeout(scrollSaveTimer);
  scrollSaveTimer = window.setTimeout(() => page && persist(page), SCROLL_SAVE_MS);
}
for (const node of Object.values(scrollers)) node.addEventListener("scroll", persistSoon);
el.output.addEventListener("scroll", () => {
  if (el.output.hidden || !page?.run) return;
  reading = atBottom(el.output) ? undefined : { run: page.run.startedAt, top: el.output.scrollTop };
  persistSoon();
});

el.run.addEventListener("click", () => {
  if (!page || isBusy(el.run)) return;
  page.runPending = true;
  page.runRefused = false;
  vscode.postMessage({ type: "run" });
  render(page);
  revealOutput();
});
el.stop.addEventListener("click", () => {
  if (!isBusy(el.stop)) vscode.postMessage({ type: "stop" });
});
for (const fold of folds) {
  const body = foldPart(fold, ".fold-body");
  const settled = (event: TransitionEvent) => {
    if (event.target === body && event.propertyName === "grid-template-rows") fold.classList.remove("moving");
  };
  body.addEventListener("transitionend", settled);
  body.addEventListener("transitioncancel", settled);
  foldPart(fold, ".fold-toggle").addEventListener("click", () => {
    openFold(fold.id === openFoldId() ? undefined : fold.id, true);
    if (page) persist(page);
  });
}
el.scheduleEnabled.addEventListener("change", () => {
  if (el.scheduleEnabled.checked) openFold("schedule", true);
});
el.save.addEventListener("click", () => page && save(page));
el.delete.addEventListener("click", () => vscode.postMessage({ type: "delete" }));
el.browse.addEventListener("click", () => vscode.postMessage({ type: "browse" }));
el.bannerAction.addEventListener("click", () => {
  const message = bannerMessage;
  if (!page || !message) return;
  if (message.type === "discard") {
    Object.assign(page, { draft: page.savedDraft, conflict: false, hostErrors: {} });
    fillForm(page);
    render(page);
    persist(page);
  }
  vscode.postMessage(message);
});

vscode.postMessage({ type: "ready" });
