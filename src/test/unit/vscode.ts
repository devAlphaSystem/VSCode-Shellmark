type Listener<T> = (value: T) => void;

class Emitter<T> {
  private readonly listeners: Listener<T>[] = [];
  readonly event = (listener: Listener<T>) => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        const index = this.listeners.indexOf(listener);
        if (index !== -1) this.listeners.splice(index, 1);
      },
    };
  };

  fire(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }
}

export { Emitter as EventEmitter };

export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };

export class ThemeColor {
  constructor(readonly id: string) {}
}

export class ThemeIcon {
  constructor(
    readonly id: string,
    readonly color?: ThemeColor,
  ) {}
}

export class TreeItem {
  id?: string;
  contextValue?: string;
  description?: string;
  iconPath?: ThemeIcon;
  command?: { command: string; title: string; arguments?: unknown[] };
  tooltip?: string;
  accessibilityInformation?: { label: string };

  constructor(
    readonly label: string,
    readonly collapsibleState: number,
  ) {}
}

export class DataTransferItem {
  constructor(readonly value: unknown) {}
}

export class DataTransfer {
  private readonly items = new Map<string, DataTransferItem>();

  get(mimeType: string): DataTransferItem | undefined {
    return this.items.get(mimeType);
  }

  set(mimeType: string, item: DataTransferItem): void {
    this.items.set(mimeType, item);
  }
}

export class Uri {
  readonly scheme = "file";

  private constructor(readonly fsPath: string) {}

  static file(fsPath: string): Uri {
    return new Uri(fsPath);
  }

  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri([base.fsPath, ...parts].join("/"));
  }

  toString(): string {
    return this.fsPath;
  }
}

export const ViewColumn = { Active: -1 };

export type Posted = { type: string } & Record<string, unknown>;

export class FakePanel {
  readonly posted: Posted[] = [];
  visible = true;
  active = true;
  disposed = false;
  private readonly received = new Emitter<unknown>();
  private readonly viewStateChanged = new Emitter<void>();
  private readonly closed = new Emitter<void>();
  readonly onDidChangeViewState = this.viewStateChanged.event;
  readonly onDidDispose = this.closed.event;
  readonly webview = {
    options: {},
    html: "",
    cspSource: "stub:",
    asWebviewUri: (uri: Uri) => uri,
    onDidReceiveMessage: this.received.event,
    postMessage: async (message: Posted) => {
      this.posted.push(message);
      return true;
    },
  };

  constructor(public title: string) {}

  reveal(): void {
    this.visible = true;
    this.viewStateChanged.fire();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closed.fire();
  }

  /** The tab goes to the background, which unloads its webview. */
  hide(): void {
    this.visible = false;
    this.viewStateChanged.fire();
  }

  /** The webview script sends a message. */
  send(message: unknown): void {
    this.received.fire(message);
  }
}

/** Every panel created, in order. */
export const panels: FakePanel[] = [];
/** Every modal prompt shown, in order. */
export const prompts: { message: string; detail?: string }[] = [];
/** The answers to the next prompts, in order. A prompt without an answer stays open. */
export const answers: string[] = [];
export const errors: string[] = [];

export function reset(): void {
  for (const list of [panels, prompts, answers, errors, executions]) list.length = 0;
}

export const window = {
  createWebviewPanel(_viewType: string, title: string): FakePanel {
    const panel = new FakePanel(title);
    panels.push(panel);
    return panel;
  },
  showWarningMessage(message: string, options: { detail?: string }): Promise<string | undefined> {
    prompts.push({ message, detail: options.detail });
    const answer = answers.shift();
    return answer === undefined ? new Promise(() => undefined) : Promise.resolve(answer);
  },
  async showErrorMessage(message: string): Promise<undefined> {
    errors.push(message);
    return undefined;
  },
  async showOpenDialog(): Promise<undefined> {
    return undefined;
  },
};

export const commands = {
  async executeCommand(): Promise<undefined> {
    return undefined;
  },
};

type ExecutionOptions = { cwd?: string; env?: Record<string, string> };

export class ProcessExecution {
  constructor(
    readonly process: string,
    readonly args: string[],
    readonly options?: ExecutionOptions,
  ) {}
}

export class ShellExecution {
  constructor(
    readonly commandLine: string,
    readonly options?: ExecutionOptions & { executable?: string; shellArgs?: string[] },
  ) {}
}

export const TaskScope = { Global: 1, Workspace: 2 };
export const TaskRevealKind = { Always: 1, Silent: 2, Never: 3 };
export const TaskPanelKind = { Shared: 1, Dedicated: 2, New: 3 };

export class Task {
  presentationOptions: Record<string, unknown> = {};

  constructor(
    readonly definition: { type: string } & Record<string, unknown>,
    readonly scope: number,
    readonly name: string,
    readonly source: string,
    readonly execution: ProcessExecution | ShellExecution,
  ) {}
}

export interface FakeExecution {
  task: Task;
}

const processStarted = new Emitter<{ execution: FakeExecution; processId: number | undefined }>();
const processEnded = new Emitter<{ execution: FakeExecution; exitCode: number | undefined }>();
const taskEnded = new Emitter<{ execution: FakeExecution }>();
const executions: FakeExecution[] = [];

export const tasks = {
  /** The tasks executed and not ended yet. */
  get taskExecutions(): readonly FakeExecution[] {
    return [...executions];
  },
  async executeTask(task: Task): Promise<FakeExecution> {
    const execution = { task };
    executions.push(execution);
    return execution;
  },
  onDidStartTaskProcess: processStarted.event,
  onDidEndTaskProcess: processEnded.event,
  onDidEndTask: taskEnded.event,
};

/** Ends a task the way VS Code reports it. A process that never started has no id and no exit code. */
export function endTask(execution: FakeExecution, processId: number | undefined, exitCode: number | undefined): void {
  processStarted.fire({ execution, processId });
  processEnded.fire({ execution, exitCode });
  executions.splice(executions.indexOf(execution), 1);
  taskEnded.fire({ execution });
}
