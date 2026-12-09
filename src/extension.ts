import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { type Delivery, type NotificationOptions, playSound, showSystemNotification } from "./alerts";
import { EditorManager } from "./editor";
import { outcomeSentence, safeForNotification, toastMessage } from "./format";
import { type RunRecord, type SavedCommand, isObject } from "./model";
import { RunController, commandForActions } from "./runs";
import { Store, dataDirFromEnv } from "./store";
import { TerminalRuns, commandItems, folderFor } from "./terminal";
import { CommandTree } from "./tree";

const TICK_MS = 2000;

let shutdown: (() => Promise<void>) | undefined;

function loginShell(): string {
  try {
    return os.userInfo().shell ?? "";
  } catch {
    return "";
  }
}

function windowsAppId(): string | undefined {
  try {
    const product = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, "product.json"), "utf8"));
    return typeof product.win32AppUserModelId === "string" ? product.win32AppUserModelId : undefined;
  } catch {
    return undefined;
  }
}

async function appendToLog(file: string, message: string): Promise<void> {
  const current = await fs.promises.readFile(file, "utf8").catch(() => "");
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  await fs.promises.appendFile(file, `${separator}[Shellmark] ${message}\n`);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const store = new Store(dataDirFromEnv());
  await store.refresh();
  const controller = new RunController(store);
  const locale = vscode.env.language;
  const tree = new CommandTree(store, controller, locale);
  const warned = new Set<string>();
  const warnOnce = (key: string, show: () => void) => {
    if (warned.has(key)) return;
    warned.add(key);
    show();
  };

  /** Resolves true when the command was deleted. */
  const confirmDelete = async (id: string): Promise<boolean> => {
    const cmd = store.snapshot.commands.find((c) => c.id === id);
    if (!cmd) return false;
    const running = controller.isRunning(id);
    const detail = "Its schedule and last run output are deleted too. This cannot be undone." + (running ? " The current run will be stopped." : "");
    const choice = await vscode.window.showWarningMessage(`Delete "${cmd.title}"?`, { modal: true, detail }, "Delete");
    if (choice !== "Delete") return false;
    try {
      if (running) await controller.stop(id);
      await store.deleteCommand(id);
      editors.closeDeleted(id);
      return true;
    } catch (error) {
      void vscode.window.showErrorMessage((error as Error).message);
      return false;
    }
  };

  const editors = new EditorManager(context.extensionUri, store, controller, {
    platform: process.platform,
    locale,
    loginShell: loginShell(),
    confirmDelete,
  });

  const showLoadError = () => {
    void vscode.window.showErrorMessage(`Shellmark could not read ${store.commandsFile}: ${store.snapshot.reason}`, "Open Data File").then((choice) => choice && vscode.commands.executeCommand("shellmark.openDataFile"));
  };

  const showStoreStatus = () => {
    const { status, reason } = store.snapshot;
    void vscode.commands.executeCommand("setContext", "shellmark.storeStatus", status);
    if (status === "ready") return;
    warnOnce(`load:${status}:${reason}`, showLoadError);
  };

  const notificationOptions = (): NotificationOptions => ({
    appName: "Shellmark",
    editorName: vscode.env.appName,
    windowsAppId: process.platform === "win32" ? windowsAppId() : undefined,
  });

  /** A run in a terminal has no output on the command page, so nothing is added there. */
  const report = async (cmd: SavedCommand, kind: "notification" | "sound", delivery: Delivery, inTerminal: boolean) => {
    if (delivery.ok) return;
    const what = kind === "notification" ? "show a system notification" : "play a sound";
    const message = (title: string) => `Could not ${what} for "${title}": ${delivery.reason}`;
    if (!inTerminal) await appendToLog(store.logPath(cmd.id), message(cmd.title)).catch(() => undefined);
    warnOnce(`${kind}:${delivery.reason}`, () => void vscode.window.showWarningMessage(message(safeForNotification(cmd.title))));
  };

  /** A run in a terminal keeps its output there, so its VS Code notification has no Show Output button. */
  const runActions = async (cmd: SavedCommand, record: RunRecord, inTerminal = false) => {
    if (record.status !== "succeeded" && record.status !== "failed") return;
    const succeeded = record.status === "succeeded";
    const actions = succeeded ? cmd.onSuccess : cmd.onFailure;
    if (actions.vscodeNotification) {
      const text = toastMessage(cmd.title, record);
      const buttons = inTerminal ? [] : ["Show Output"];
      const shown = succeeded ? vscode.window.showInformationMessage(text, ...buttons) : vscode.window.showErrorMessage(text, ...buttons);
      void shown.then((choice) => choice && editors.showOutput(cmd.id));
    }
    const deliveries: Promise<void>[] = [];
    if (actions.systemNotification) {
      const sentence = outcomeSentence(record, "mine");
      deliveries.push(showSystemNotification(cmd.title, sentence, notificationOptions()).then((d) => report(cmd, "notification", d, inTerminal)));
    }
    if (actions.sound) {
      const sound = path.join(context.extensionPath, "media", succeeded ? "success.wav" : "failure.wav");
      deliveries.push(playSound(sound).then((d) => report(cmd, "sound", d, inTerminal)));
    }
    await Promise.all(deliveries);
  };

  showStoreStatus();
  store.on("change", () => {
    showStoreStatus();
    tree.refresh();
    editors.syncAll();
  });
  controller.on("changed", () => {
    tree.refresh();
    editors.syncAll();
  });
  controller.on("output", (id: string) => editors.outputChanged(id));
  controller.on("finished", (cmd: SavedCommand, record: RunRecord) => {
    runActions(cmd, record).catch((error: Error) => console.error(`Shellmark: ${error.message}`));
  });
  const terminalRuns = new TerminalRuns((started, record) => {
    const finished = async () => {
      await store.refresh();
      const cmd = commandForActions(store.snapshot, started);
      if (cmd) await runActions(cmd, record, true);
    };
    finished().catch((error: Error) => console.error(`Shellmark: ${error.message}`));
  });

  /** The Explorer passes the item. For empty space in a workspace with several folders it passes none, and the user picks one. */
  const folderToRunIn = async (arg: unknown): Promise<string | undefined> => {
    const uri = arg instanceof vscode.Uri ? arg : (await vscode.window.showWorkspaceFolderPick({ placeHolder: "Choose the folder to run a saved command in" }))?.uri;
    if (!uri) return undefined;
    if (uri.scheme !== "file") throw new Error("Choose a folder on this computer.");
    return folderFor(uri.fsPath);
  };

  const runHere = async (arg: unknown) => {
    if (!vscode.workspace.isTrusted) throw new Error("Run Saved Command Here is not available in Restricted Mode.");
    const folder = await folderToRunIn(arg);
    if (!folder) return;
    await store.refresh();
    const { status, commands } = store.snapshot;
    if (status !== "ready") {
      showLoadError();
      return;
    }
    if (commands.length === 0) {
      const choice = await vscode.window.showInformationMessage("There are no saved commands yet.", "New Command");
      if (choice) editors.open();
      return;
    }
    const folderName = path.basename(folder) || folder;
    const picked = await vscode.window.showQuickPick(commandItems(commands), {
      title: `Run a saved command in ${folderName}`,
      placeHolder: folder,
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked) return;
    if (!(await terminalRuns.start(picked.command, folder))) {
      const title = safeForNotification(picked.command.title);
      void vscode.window.showInformationMessage(`"${title}" is already running in ${safeForNotification(folderName)}.`);
    }
  };

  const targetId = (arg: unknown): string | undefined => {
    if (typeof arg === "string") return arg;
    return isObject(arg) && typeof arg.id === "string" ? arg.id : undefined;
  };

  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await store.refresh();
      await controller.tick(Date.now(), vscode.window.state.focused);
      editors.syncAll();
      const runsElsewhere = Object.values(store.snapshot.state.commands).some((entry) => entry.run?.status === "running" && entry.run.ownerPid !== controller.pid);
      if (runsElsewhere) tree.refresh();
    } catch (error) {
      console.error(`Shellmark: ${(error as Error).message}`);
    } finally {
      ticking = false;
    }
  };
  const timer = setInterval(() => void tick(), TICK_MS);

  context.subscriptions.push(
    vscode.window.createTreeView("shellmark.list", { treeDataProvider: tree, dragAndDropController: tree }),
    { dispose: () => clearInterval(timer) },
    vscode.window.onDidChangeWindowState(() => void tick()),
    vscode.window.registerWebviewPanelSerializer("shellmark.editor", editors),
    vscode.commands.registerCommand("shellmark.new", () => editors.open()),
    vscode.commands.registerCommand("shellmark.edit", (arg?: unknown) => {
      const id = targetId(arg);
      if (id) editors.open(id);
    }),
    vscode.commands.registerCommand("shellmark.delete", async (arg?: unknown) => {
      const id = targetId(arg);
      if (id) await confirmDelete(id);
    }),
    vscode.commands.registerCommand("shellmark.moveUp", async (arg?: unknown) => {
      const id = targetId(arg);
      if (id) await tree.moveBy(id, -1);
    }),
    vscode.commands.registerCommand("shellmark.moveDown", async (arg?: unknown) => {
      const id = targetId(arg);
      if (id) await tree.moveBy(id, 1);
    }),
    vscode.commands.registerCommand("shellmark.openDataFile", async () => {
      try {
        await store.ensureCommandsFile();
        await vscode.window.showTextDocument(vscode.Uri.file(store.commandsFile));
      } catch (error) {
        void vscode.window.showErrorMessage((error as Error).message);
      }
    }),
    vscode.commands.registerCommand("shellmark.saveEditor", () => editors.requestSave()),
    vscode.commands.registerCommand("shellmark.runHere", (arg?: unknown) => runHere(arg).catch((error: Error) => void vscode.window.showErrorMessage(safeForNotification(error.message)))),
    terminalRuns,
  );

  shutdown = async () => {
    clearInterval(timer);
    editors.deactivating = true;
    await controller.stopAll("windowClosed");
  };
}

export async function deactivate(): Promise<void> {
  await shutdown?.();
}
