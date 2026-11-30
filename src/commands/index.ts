import * as vscode from "vscode";
import type { ChangeModel, PendingFile } from "../model";
import type { BaselineStore } from "../storage";
import { revealAdjacentHunk, revealNextHunk, watchFirstHunk } from "../ui/hunkNavigation";
import { BASE_SCHEME, CURRENT_SCHEME, REVIEW_SCHEME, toReviewUri } from "../ui/schemes";
import {
  ACCEPT_ALL,
  acceptAllPrompt,
  acceptFolderPrompt,
  CAPTURE_BASELINE,
  DELETE_FILE,
  deleteAddedFile,
  FILE_GONE,
  INCOMPLETE_BASELINE,
  info,
  NO_STORED_CONTENT,
  REBASELINE_PROMPT,
  RESET_BASELINE,
  REVERT_ALL,
  REVERT_BLOCKED,
  revertAllFailed,
  revertAllPrompt,
  reviewModeChanged,
  STALE_FILE,
  STALE_HUNK,
  warn,
} from "./messages";
import {
  hunkAtCursor,
  resolveFile,
  resolveFileRow,
  resolveFolder,
  resolveReviewFileUri,
} from "./targets";

export { resolveKey } from "./targets";

type CommandHandler = Parameters<typeof vscode.commands.registerCommand>[1];

type HunkAction = (key: string, signature: string) => Promise<void>;

/**
 * Opens the current file, or the baseline for a deletion. A contentless deletion has neither
 * version available to show.
 */
async function showPendingFile(
  file: PendingFile,
  options: vscode.TextDocumentShowOptions,
): Promise<void> {
  if (file.status !== "deleted") {
    await vscode.commands.executeCommand("vscode.open", file.uri, options);
    return;
  }
  if (file.opaqueReason) {
    warn(NO_STORED_CONTENT);
    return;
  }
  const doc = await vscode.workspace.openTextDocument(toReviewUri(BASE_SCHEME, file.uri));
  await vscode.window.showTextDocument(doc, options);
}

async function onDisk(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

export function registerCommands(
  context: vscode.ExtensionContext,
  model: ChangeModel,
  store: BaselineStore,
  log?: Pick<vscode.LogOutputChannel, "debug" | "warn">,
): void {
  const register = (command: string, handler: CommandHandler) => {
    context.subscriptions.push(vscode.commands.registerCommand(command, handler));
  };

  /**
   * Blocks review actions when the baseline is incomplete: unrecorded files look added, so
   * reverting them could delete user work.
   *
   * The model checks again on its lifecycle chain because a queued capture can fail after this
   * guard passes. Commands recheck after the model returns so a late refusal reports the incomplete
   * baseline instead of a stale diff or silent success.
   */
  const requireBaseline = (): boolean => {
    if (model.reviewable) {
      return true;
    }
    void vscode.window.showWarningMessage(INCOMPLETE_BASELINE, CAPTURE_BASELINE).then((choice) => {
      if (choice === CAPTURE_BASELINE) {
        // `captureBaseline` reports its own failure; detach this retry and suppress its rethrown
        // rejection.
        void model.captureBaseline(false).catch(() => undefined);
      }
      return undefined;
    });
    return false;
  };

  // ── opening a review ─────────────────────────────────────────────────────

  register("changelens.refresh", async () => {
    await model.reloadConfig();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "ChangeLens: refreshing…" },
      () => model.reconcile(false),
    );
  });

  register("changelens.openDiff", async (arg: unknown) => {
    const file = resolveFile(model, arg);
    if (!file) {
      return;
    }
    if (file.opaqueReason) {
      await showPendingFile(file, { preview: true });
      return;
    }
    if (model.config.reviewMode === "unified") {
      const doc = await vscode.workspace.openTextDocument(toReviewUri(REVIEW_SCHEME, file.uri));
      const firstChange = file.unified?.hunks.reduce(
        (first, hunk) => Math.min(first, hunk.start),
        Number.POSITIVE_INFINITY,
      );
      const selection =
        firstChange !== undefined && Number.isFinite(firstChange)
          ? new vscode.Range(firstChange, 0, firstChange, 0)
          : undefined;
      const editor = await vscode.window.showTextDocument(
        doc,
        selection ? { preview: true, selection } : { preview: true },
      );
      if (selection && log) {
        watchFirstHunk(editor, model, file.key, selection.start.line, log);
      }
      return;
    }
    const title = `${vscode.workspace.asRelativePath(file.uri)} (ChangeLens)`;
    await vscode.commands.executeCommand(
      "vscode.diff",
      toReviewUri(BASE_SCHEME, file.uri),
      toReviewUri(CURRENT_SCHEME, file.uri),
      title,
      { preview: true },
    );
  });

  register("changelens.openFile", async (arg: unknown) => {
    const file = resolveFile(model, arg);
    if (file) {
      await showPendingFile(file, { preview: false });
      return;
    }
    const uri = resolveReviewFileUri(arg);
    if (!uri) {
      return;
    }
    if (!(await onDisk(uri))) {
      warn(FILE_GONE);
      return;
    }
    await vscode.commands.executeCommand("vscode.open", uri, { preview: false });
  });

  register("changelens.toggleReviewMode", async () => {
    const next = await model.toggleReviewMode();
    info(reviewModeChanged(next));
  });

  register("changelens.previousChange", () => revealAdjacentHunk(model, "previous"));
  register("changelens.nextChange", () => revealAdjacentHunk(model, "next"));

  // ── one block ────────────────────────────────────────────────────────────

  /** Where the block sits in the review the action was issued against, before it is acted on. */
  const hunkIndex = (key: string, signature: string): number => {
    return model.get(key)?.signatures.indexOf(signature) ?? -1;
  };

  const advance = (key: string, index: number): void => {
    if (index >= 0 && model.config.jumpToNextChange) {
      revealNextHunk(model, key, index);
    }
  };

  const acceptHunk: HunkAction = async (key, signature) => {
    if (!requireBaseline()) {
      return;
    }
    const index = hunkIndex(key, signature);
    if (!(await model.acceptHunk(key, signature))) {
      if (requireBaseline()) {
        warn(STALE_HUNK);
      }
      return;
    }
    advance(key, index);
  };

  const revertHunk: HunkAction = async (key, signature) => {
    if (!requireBaseline()) {
      return;
    }
    const index = hunkIndex(key, signature);
    if (!(await model.revertHunk(key, signature))) {
      if (requireBaseline()) {
        warn(STALE_FILE);
      }
      return;
    }
    advance(key, index);
  };

  const atCursor = async (act: HunkAction) => {
    const target = hunkAtCursor(model);
    if (!target.ok) {
      warn(target.message);
      return;
    }
    await act(target.key, target.signature);
  };

  register("changelens.acceptHunk", acceptHunk);
  register("changelens.revertHunk", revertHunk);
  register("changelens.acceptHunkAtCursor", () => atCursor(acceptHunk));
  register("changelens.revertHunkAtCursor", () => atCursor(revertHunk));

  // ── one file ─────────────────────────────────────────────────────────────

  const acceptFile = async (file: PendingFile): Promise<void> => {
    if (requireBaseline()) {
      await model.acceptFile(file.key);
      requireBaseline();
    }
  };

  const revertFile = async (file: PendingFile): Promise<void> => {
    // An added opaque file needs no previous content and can follow the confirmed delete path.
    // Other opaque states have nothing stored to restore, and a new capture would only accept them.
    if (file.opaqueReason && file.status !== "added") {
      warn(REVERT_BLOCKED[file.opaqueReason]);
      return;
    }
    if (!requireBaseline()) {
      return;
    }
    if (file.status === "added") {
      const confirm = await vscode.window.showWarningMessage(
        deleteAddedFile(file),
        { modal: true },
        DELETE_FILE,
      );
      if (confirm !== DELETE_FILE) {
        return;
      }
    }
    if (!(await model.revertFile(file.key)) && requireBaseline()) {
      warn(STALE_FILE);
    }
  };

  register("changelens.acceptFile", async (arg: unknown) => {
    const file = resolveFile(model, arg);
    if (file) {
      await acceptFile(file);
    }
  });

  register("changelens.revertFile", async (arg: unknown) => {
    const file = resolveFile(model, arg);
    if (file) {
      await revertFile(file);
    }
  });

  // ── the rows of the changes panel ────────────────────────────────────────

  /**
   * VS Code forgets its rows while it refreshes the whole tree, and a button clicked then names no
   * row. Logged so a click that did nothing can be told apart from one that was lost.
   */
  const ignoredWithoutRow = (action: string, arg: unknown): void => {
    log?.debug(`${action} arrived without a row (${JSON.stringify(arg)}) and was ignored.`);
  };

  register("changelens.acceptFileRow", async (arg: unknown) => {
    const file = resolveFileRow(model, arg);
    if (!file) {
      ignoredWithoutRow("Accept for a file", arg);
      return;
    }
    await acceptFile(file);
  });

  register("changelens.revertFileRow", async (arg: unknown) => {
    const file = resolveFileRow(model, arg);
    if (!file) {
      ignoredWithoutRow("Revert for a file", arg);
      return;
    }
    await revertFile(file);
  });

  register("changelens.acceptFolder", async (arg: unknown) => {
    const folder = resolveFolder(model, arg);
    if (!folder) {
      ignoredWithoutRow("Accept for a folder", arg);
      return;
    }
    if (folder.files.length === 0 || !requireBaseline()) {
      return;
    }
    const confirm = await vscode.window.showInformationMessage(
      acceptFolderPrompt(folder.path, folder.files.length),
      { modal: true },
      ACCEPT_ALL,
    );
    if (confirm === ACCEPT_ALL) {
      await model.acceptFiles(folder.files.map((file) => file.key));
      requireBaseline();
    }
  });

  // ── the whole review ─────────────────────────────────────────────────────

  register("changelens.acceptAll", async () => {
    const count = model.files.length;
    if (count === 0 || !requireBaseline()) {
      return;
    }
    const confirm = await vscode.window.showInformationMessage(
      acceptAllPrompt(count),
      { modal: true },
      ACCEPT_ALL,
    );
    if (confirm === ACCEPT_ALL) {
      await model.acceptAll();
      requireBaseline();
    }
  });

  register("changelens.revertAll", async () => {
    const files = model.files;
    if (files.length === 0 || !requireBaseline()) {
      return;
    }
    const { message, detail } = revertAllPrompt(files);
    const confirm = await vscode.window.showWarningMessage(
      message,
      { modal: true, detail },
      REVERT_ALL,
    );
    if (confirm !== REVERT_ALL) {
      return;
    }
    const failed = await model.revertAll();
    if (failed.length) {
      warn(revertAllFailed(failed));
    } else {
      requireBaseline();
    }
  });

  // ── view and baseline ────────────────────────────────────────────────────

  register("changelens.viewAsList", () => model.setViewMode("list"));
  register("changelens.viewAsTree", () => model.setViewMode("tree"));

  register("changelens.rebaseline", async () => {
    const confirm = await vscode.window.showWarningMessage(
      REBASELINE_PROMPT,
      { modal: true },
      RESET_BASELINE,
    );
    if (confirm !== RESET_BASELINE) {
      return;
    }
    try {
      await model.captureBaseline(false);
    } catch {
      // Capture already reports the failure and recovery action; suppress the rejection to avoid a
      // second, generic "command failed" notice.
      return;
    }
    // A reset can leave the store's largest batch of unreferenced blobs, so reclaim them now instead
    // of waiting for the next activation.
    await store.collectGarbage();
  });
}
