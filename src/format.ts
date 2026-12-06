import type { RunRecord, Schedule } from "./model";

export type Live = "mine" | "other" | "dead";

export type RunState = "running" | "succeeded" | "failed" | "stopped" | "none";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0];
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function formatTime(hhmm: string, locale: string): string {
  const [hours, minutes] = hhmm.split(":").map(Number);
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(new Date(2000, 0, 1, hours, minutes));
}

export function formatDateTime(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms));
}

export function formatDuration(ms: number): string {
  const total = Math.floor(ms / 1000);
  if (total < 1) return "less than a second";
  if (total < 60) return plural(total, "second");
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return seconds ? `${plural(minutes, "minute")} ${plural(seconds, "second")}` : plural(minutes, "minute");
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return minutes ? `${plural(hours, "hour")} ${plural(minutes, "minute")}` : plural(hours, "hour");
}

export function scheduleSummary(schedule: Schedule, locale: string): string {
  if (!schedule.enabled) return "Manual";
  if (schedule.kind === "interval") {
    const unit = schedule.unit === "hours" ? "hour" : "minute";
    return schedule.every === 1 ? `Every ${unit}` : `Every ${schedule.every} ${unit}s`;
  }
  const time = formatTime(schedule.time, locale);
  const days = MONDAY_FIRST.filter((day) => schedule.days.includes(day));
  const key = days.join(",");
  if (days.length === 7) return `Every day at ${time}`;
  if (key === "1,2,3,4,5") return `Weekdays at ${time}`;
  if (key === "6,0") return `Weekends at ${time}`;
  return `${days.map((day) => DAY_NAMES[day]).join(", ")} at ${time}`;
}

/** The state of a command's last run, as the list and the command page show it. */
export function runState(run: RunRecord | null | undefined, live: Live | undefined): RunState {
  if (!run) return "none";
  if (run.status === "running") return live === "dead" ? "stopped" : "running";
  return run.status;
}

export function signedExitCode(code: number): number {
  return code | 0;
}

/** Without `now`, a running run is described without its duration, for text that is not refreshed. */
export function outcomeSentence(run: RunRecord, live: Live, now?: number): string {
  switch (run.status) {
    case "running": {
      if (live === "dead") return "Interrupted because the window running it quit unexpectedly.";
      if (run.stopRequested) return "Stopping.";
      const where = live === "mine" ? "Running" : "Running in another window";
      return now === undefined ? `${where}.` : `${where} for ${formatDuration(now - run.startedAt)}.`;
    }
    case "succeeded":
      return "Succeeded.";
    case "stopped":
      return run.reason === "user" ? "Stopped." : "Stopped because the window running it closed.";
    case "failed":
      switch (run.reason) {
        case "exitCode":
          return `Failed with exit code ${run.exitCode}.`;
        case "signal":
          return `Failed: the process was ended by ${run.signal}.`;
        case "timeLimit":
          return `Failed: it ran longer than its ${run.minutes}-minute limit and was stopped.`;
        case "startError":
          return `Failed to start: ${run.message}`;
      }
  }
}

export function detailSentence(run: RunRecord, locale: string): string {
  const who = run.trigger === "manual" ? "by you" : "by the schedule";
  const took = run.status === "running" ? "" : ` Took ${formatDuration(run.finishedAt - run.startedAt)}.`;
  return `Started ${formatDateTime(run.startedAt, locale)} ${who}.${took}`;
}

export function safeForNotification(title: string): string {
  return title.replaceAll("](", "] (");
}

/** VS Code shows `$(name)` in a Quick Pick item as an icon. A backslash before it keeps the text. */
export function escapeIcons(text: string): string {
  return text.replace(/\$\([A-Za-z0-9-]+(?:~[A-Za-z]+)?\)/g, "\\$&");
}

export function toastMessage(title: string, run: RunRecord): string {
  const sentence = outcomeSentence(run, "mine");
  return `"${safeForNotification(title)}" ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`;
}

export function displayOutput(raw: string): string {
  return raw
    .replace(ANSI, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const text = line.replace(/\r+$/, "");
      return text.slice(text.lastIndexOf("\r") + 1);
    })
    .join("\n");
}
