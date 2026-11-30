import * as path from "node:path";
import * as vscode from "vscode";
import { dirPrefix, normalizeKey } from "../core/paths";
import { rebaseBaseline } from "../core/rebase";
import { detectEol, splitLines, textDigest } from "../core/text";
import type { BaselineStore } from "../storage";
import type { WorkspaceFilter } from "../tracking/filter";
import type { BaselineCapture } from "./baselineCapture";
import { documentText, openDocument } from "./documents";
import type { FileStateReader } from "./fileState";
import type { BufferState, DeferredEvent, FileWorkQueue } from "./fileWork";
import type { ModelContext } from "./modelContext";
import type { PendingDeriver } from "./pendingDeriver";
import type { TrackedFiles } from "./trackedFiles";

function rebasePath(from: string, target: string, to: string): string {
  const relative = path.relative(from, target);
  return relative === "" ? to : path.join(to, relative);
}

type Move = { oldUri: vscode.Uri; newUri: vscode.Uri };

/** What one editor operation adopted, split by whether the file had a review standing. */
interface Adoptions {
  entered: vscode.Uri[];
  pending: vscode.Uri[];
}

function noAdoptions(): Adoptions {
  return { entered: [], pending: [] };
}

/**
 * Routes external disk changes into review and folds editor-owned edits and file operations into
 * the baseline.
 */
export class FileEvents {
  private readonly store: BaselineStore;
  private readonly reader: FileStateReader;
  private readonly tracked: TrackedFiles;
  private readonly filter: WorkspaceFilter;
  private readonly work: FileWorkQueue;

  constructor(
    private readonly context: ModelContext,
    private readonly deriver: PendingDeriver,
    private readonly capture: BaselineCapture,
  ) {
    this.store = context.store;
    this.reader = context.reader;
    this.tracked = context.tracked;
    this.filter = context.filter;
    this.work = context.work;
  }

  // ── changes from outside the editor ──────────────────────────────────────

  /** Treats non-editor disk writes as external changes. */
  handleDiskWrite(uri: vscode.Uri): Promise<void> {
    if (!this.filter.isTracked(uri) || this.work.defer(uri)) {
      return Promise.resolve();
    }

    const key = normalizeKey(uri.fsPath);

    return this.work.enqueue(key, async () => {
      const state = await this.reader.read(uri, true);
      // A folder cannot be read, and VS Code sends no event for what it brought with it.
      if (state.kind === "unreadable" && (await this.isDirectory(uri))) {
        await this.settleFolder(uri);
        return;
      }

      if (state.kind === "text") {
        const digest = textDigest(state.text);
        const seen = this.tracked.disk(key);
        // The BOM counts: comparing content alone could leave a stale BOM in the baseline.
        if (seen && seen.digest === digest && seen.hadBom === state.disk?.hadBom) {
          return;
        }
        this.tracked.setDisk(key, { digest, hadBom: state.disk?.hadBom });
      }

      const doc = openDocument(uri);
      if (doc && doc.isDirty) {
        // Unsaved buffer wins until the user resolves the conflict; do not touch the file.
        return;
      }
      await this.deriver.recompute(uri);
    });
  }

  handleDiskDelete(uri: vscode.Uri): Promise<void> {
    if (this.work.defer(uri)) {
      return Promise.resolve();
    }
    return this.settleMissing(uri, false);
  }

  /** Settles a path that is gone, whether it was a tracked file or a folder holding some. */
  private settleMissing(uri: vscode.Uri, silent: boolean): Promise<void> {
    const key = normalizeKey(uri.fsPath);
    if (this.store.has(key) || this.tracked.pending(key)) {
      return this.work.enqueue(key, async () => {
        this.tracked.forgetContent(key);
        await this.deriver.recompute(uri, silent);
      });
    }

    // A deleted folder has no record of its own and VS Code may send no event for the files it
    // took with it, so its tracked descendants have to be settled from here.
    return this.settleDeletedFolder(uri);
  }

  /**
   * Re-derives what a vanished path contained. The scope check keeps an excluded tree, whose
   * contents cannot be tracked anyway, from walking every baseline on every delete event.
   */
  private settleDeletedFolder(uri: vscode.Uri): Promise<void> {
    if (!this.filter.isTracked(uri)) {
      return Promise.resolve();
    }

    const keys = this.keysUnder(uri.fsPath);
    if (keys.length === 0) {
      return Promise.resolve();
    }

    return this.joinedOperation(async () => {
      for (const key of keys) {
        const target = this.pathOf(key);
        if (target === undefined) {
          continue;
        }

        await this.work.enqueue(key, async () => {
          this.tracked.forgetContent(key);
          await this.deriver.recompute(vscode.Uri.file(target), true);
        });
      }
      this.context.fire();
    });
  }

  /** Reviews everything a folder brought with it; an external create is not an editor operation. */
  private async settleFolder(uri: vscode.Uri): Promise<void> {
    for (const target of await this.expand(uri)) {
      await this.queuedRecompute(target);
    }
    this.context.fire();
  }

  private async isDirectory(uri: vscode.Uri): Promise<boolean> {
    const stated = await this.reader.stat(uri);
    return stated.kind === "stat" && stated.isDirectory;
  }

  // ── changes the user makes in the editor ─────────────────────────────────

  /** Folds VS Code buffer edits into the baseline instead of reporting them as hunks. */
  handleBufferChange(doc: vscode.TextDocument): Promise<void> {
    if (!this.filter.isTracked(doc.uri)) {
      return Promise.resolve();
    }

    // Text and dirty state are read together, now. A buffer that is clean here was saved before
    // this event, so `handleSave` is already queued ahead. Read when the work runs, a save landing
    // while it waited would make typed text look like a reload.
    const buffer: BufferState = {
      text: documentText(doc),
      state: doc.isDirty ? "dirty" : "clean",
    };
    if (this.work.deferBuffer(doc.uri, buffer)) {
      return Promise.resolve();
    }

    const key = normalizeKey(doc.uri.fsPath);

    return this.work.enqueue(key, async () => {
      if (await this.foldBuffer(key, doc.uri, buffer)) {
        await this.deriver.recompute(doc.uri);
      }
    });
  }

  /**
   * Folds one reported buffer state; the result says whether anything moved. A save folds any edit
   * still waiting in the buffer debounce first. Disk must move last, or `assimilateBuffer` would
   * mistake the user's edit for already-known disk content.
   */
  private async foldBuffer(key: string, uri: vscode.Uri, buffer: BufferState): Promise<boolean> {
    const moved = await this.assimilateBuffer(key, uri, buffer.text, buffer.state === "clean");
    if (buffer.state === "saved") {
      // VS Code preserves the existing BOM on save, so the last disk reading remains valid.
      this.tracked.setDisk(key, {
        digest: textDigest(buffer.text),
        hadBom: this.tracked.disk(key)?.hadBom,
      });
      this.tracked.clearEditedFrom(key);
    }
    return moved;
  }

  /**
   * Folds a user buffer edit into the baseline, or folds discarded edits back out of it. The
   * result says whether anything moved, which lets save avoid a duplicate recompute.
   *
   * A dirty buffer was typed in. A `clean` one has either discarded the unsaved edits it held,
   * or was reloaded by VS Code after an external write. A reloaded text the last disk reading does
   * not know belongs to a write whose own event has not arrived; it is a change to review, so it
   * is recorded as the disk text rather than rebased into the baseline as if it had been typed.
   */
  private async assimilateBuffer(
    key: string,
    uri: vscode.Uri,
    next: string,
    clean = false,
  ): Promise<boolean> {
    let prev = this.tracked.current(key);

    const editedFrom = clean ? this.tracked.editedFrom(key) : undefined;
    if (editedFrom !== undefined) {
      this.tracked.clearEditedFrom(key);
      if (prev !== undefined) {
        await this.rebaseOverBufferEdit(key, uri, prev, editedFrom);
      }
      // VS Code discards by reloading the file. A buffer still holding its discarded text is one
      // it could not reload, as over a deleted file, and says nothing new about disk.
      if (next === prev) {
        return true;
      }
      // Whatever separates the reloaded text from where the edits began was written externally.
      prev = editedFrom;
    } else if (prev === next) {
      return false;
    }

    if (prev !== undefined && prev !== next) {
      if (clean) {
        const digest = textDigest(next);
        if (digest !== this.tracked.disk(key)?.digest) {
          this.tracked.setDisk(key, { digest, hadBom: this.tracked.disk(key)?.hadBom });
        }
      } else {
        await this.rebaseOverBufferEdit(key, uri, prev, next);
        this.tracked.setEditedFromIfUnknown(key, prev);
      }
    }

    this.tracked.setCurrent(key, next);
    return true;
  }

  /** Rebases the user's edit onto the baseline, leaving only changes they did not make. */
  private async rebaseOverBufferEdit(
    key: string,
    uri: vscode.Uri,
    prev: string,
    next: string,
  ): Promise<void> {
    const baseline = await this.store.readBaseline(key);
    if (baseline.kind !== "text") {
      return;
    }

    const eol = detectEol(baseline.text);
    const rebased = rebaseBaseline(
      splitLines(baseline.text),
      splitLines(prev),
      splitLines(next),
    ).join(eol);
    if (rebased === baseline.text) {
      return;
    }

    // Buffer rebases must not bypass the blob size limit. Keeping the old baseline reports
    // `tooLarge` until the content shrinks instead of storing forbidden content.
    if (this.filter.exceedsMaxSize(rebased)) {
      return;
    }

    await this.store.setText(uri.fsPath, rebased, baseline.hadBom);
  }

  handleSave(doc: vscode.TextDocument): Promise<void> {
    if (!this.filter.isTracked(doc.uri)) {
      return Promise.resolve();
    }

    // Snapshot now: later keystrokes waiting behind this save have not reached disk.
    const buffer: BufferState = { text: documentText(doc), state: "saved" };
    if (this.work.deferBuffer(doc.uri, buffer)) {
      return Promise.resolve();
    }

    const key = normalizeKey(doc.uri.fsPath);

    return this.work.enqueue(key, async () => {
      if (await this.foldBuffer(key, doc.uri, buffer)) {
        await this.deriver.recompute(doc.uri);
      }
    });
  }

  /** A clean open only records content already in hand, so it needs no queue. */
  handleDocumentOpened(doc: vscode.TextDocument): Promise<void> {
    if (!this.filter.isTracked(doc.uri)) {
      return Promise.resolve();
    }

    const key = normalizeKey(doc.uri.fsPath);
    const text = documentText(doc);

    // Unsaved text no buffer event reported: restored by hot exit, or typed before the watcher
    // started listening.
    if (doc.isDirty && this.tracked.editedFrom(key) === undefined) {
      if (this.work.deferBuffer(doc.uri, { text, state: "dirty" })) {
        return Promise.resolve();
      }
      return this.work.enqueue(key, () => this.settleUnsavedOpen(key, doc.uri, text));
    }

    this.tracked.setCurrentIfUnknown(key, text);
    if (!doc.isDirty && this.tracked.disk(key) === undefined) {
      this.tracked.setDisk(key, { digest: textDigest(text), hadBom: undefined });
    }
    return Promise.resolve();
  }

  /**
   * What separates a dirty buffer from its file was typed in the editor, so it is folded while the
   * baseline still matches the file. A baseline that differs from the file is left alone: it
   * already holds the edits, a pending change, or a revert left unsaved, and nothing says which.
   * Folding into it could duplicate lines, and folding back out of it could accept a change.
   */
  private async settleUnsavedOpen(key: string, uri: vscode.Uri, text: string): Promise<void> {
    const state = await this.reader.read(uri, true);
    if (state.kind === "text") {
      this.tracked.setDisk(key, { digest: textDigest(state.text), hadBom: state.disk?.hadBom });

      const baseline = await this.store.readBaseline(key);
      if (baseline.kind === "text" && baseline.text === state.text) {
        await this.rebaseOverBufferEdit(key, uri, state.text, text);
        this.tracked.setEditedFromIfUnknown(key, state.text);
      }
    }

    this.tracked.setCurrent(key, text);
    await this.deriver.recompute(uri);
  }

  /**
   * Disk is all that is left once a buffer closes. A dirty one that was discarded leaves its edits
   * folded into the baseline, and may have been standing in for a deletion, or sitting on top of
   * an external write that was left unreviewed because the buffer outranked it.
   *
   * The buffer change that discarded the edits is still waiting in its debounce, so the discard
   * is settled here rather than reported as a change until that fires. VS Code keeps a closed
   * document readable and never dirty.
   */
  handleDocumentClosed(doc: vscode.TextDocument): Promise<void> {
    if (!this.filter.isTracked(doc.uri)) {
      return Promise.resolve();
    }

    const buffer: BufferState = { text: documentText(doc), state: "clean" };
    if (this.work.deferBuffer(doc.uri, buffer)) {
      return Promise.resolve();
    }

    const key = normalizeKey(doc.uri.fsPath);

    return this.work.enqueue(key, async () => {
      await this.foldBuffer(key, doc.uri, buffer);
      await this.deriver.recompute(doc.uri);
    });
  }

  // ── file operations the editor performs ──────────────────────────────────

  /**
   * Per-file queues cover each item, not the folder walk between them. Joining the whole handler
   * keeps `drain` from flushing the index halfway through an editor operation.
   */
  private joinedOperation(work: () => Promise<void>): Promise<void> {
    return this.work.join(work());
  }

  /** Adopts or forgets editor file operations instead of reporting them as external changes. */
  handleEditorCreate(uris: readonly vscode.Uri[]): Promise<void> {
    return this.joinedOperation(async () => {
      const adoptions = noAdoptions();
      for (const uri of uris) {
        if (!this.filter.isTracked(uri) || this.work.defer(uri, "adopt")) {
          continue;
        }

        await this.adopt(uri, adoptions);
      }
      this.logAdoptions("Created in VS Code", adoptions);
      this.context.fire();
    });
  }

  handleEditorDelete(uris: readonly vscode.Uri[]): Promise<void> {
    return this.joinedOperation(async () => {
      for (const uri of uris) {
        if (this.work.defer(uri, "forget")) {
          continue;
        }

        await this.work.enqueue(normalizeKey(uri.fsPath), () => this.forget(uri));
      }
      this.context.fire();
    });
  }

  handleEditorRename(moves: readonly Move[]): Promise<void> {
    return this.joinedOperation(async () => {
      const adoptions = noAdoptions();
      for (const move of moves) {
        // Both sides have to be parked; `||` would short-circuit and drop the destination.
        const parkedOld = this.work.defer(move.oldUri, "forget");
        const parkedNew = this.work.defer(move.newUri, "adopt");
        if (parkedOld || parkedNew) {
          continue;
        }

        await this.carryMove(move, adoptions);
      }
      this.logAdoptions("Moved or renamed in VS Code", adoptions);
      this.context.fire();
    });
  }

  /** Moves every baseline and record under `oldUri`, then settles whatever else the move landed on. */
  private async carryMove(move: Move, adoptions: Adoptions): Promise<void> {
    const carried = new Set<string>();
    for (const key of this.keysUnder(move.oldUri.fsPath)) {
      const from = this.pathOf(key);
      if (from === undefined) {
        continue;
      }

      const to = rebasePath(move.oldUri.fsPath, from, move.newUri.fsPath);
      carried.add(normalizeKey(to));
      // Queue on the source key: an in-flight buffer rebase writes the old path, so moving first
      // would resurrect that entry and leave a phantom deletion.
      await this.work.enqueue(key, async () => {
        this.store.rename(key, to);
        this.tracked.rename(key, normalizeKey(to));
        await this.deriver.recompute(vscode.Uri.file(to), true);
      });
    }

    await this.settleDestination(move.newUri, carried, adoptions);
  }

  /**
   * Adopts uncarried destinations without a baseline as user-created. The decision stays per file
   * because a folder can mix new files with carried changes that must remain pending.
   */
  private async settleDestination(
    uri: vscode.Uri,
    carried: Set<string>,
    adoptions: Adoptions,
  ): Promise<void> {
    const targets = await this.expand(uri);
    if (targets.length === 0) {
      // Recompute a destination that disappeared between the rename and this handler.
      await this.queuedRecompute(uri);
      return;
    }

    for (const target of targets) {
      const key = normalizeKey(target.fsPath);
      if (carried.has(key)) {
        continue;
      }

      // Never adopt over a baseline: that would silently accept an overwritten tracked file.
      if (this.filter.isTracked(target) && !this.store.has(key)) {
        await this.adoptFile(target, adoptions);
        continue;
      }
      await this.queuedRecompute(target);
    }
  }

  /** Adds a created path to the baseline, including folder contents. */
  private async adopt(uri: vscode.Uri, adoptions: Adoptions): Promise<void> {
    for (const target of await this.expand(uri)) {
      await this.adoptFile(target, adoptions);
    }
  }

  /**
   * Adopts one file after the caller's scope check. Checking the limit here covers create, rename,
   * and deferred replay after the original handler has returned.
   */
  private adoptFile(uri: vscode.Uri, adoptions: Adoptions): Promise<void> {
    const key = normalizeKey(uri.fsPath);
    return this.work.enqueue(key, async () => {
      (this.tracked.pending(key) ? adoptions.pending : adoptions.entered).push(uri);
      await this.capture.storeBaselineFrom(uri);
      this.tracked.removePending(key);
      this.context.warnIfCrowded();
    });
  }

  private logAdoptions(operation: string, adoptions: Adoptions): void {
    this.context.logFiles(`${operation}; files entered the baseline`, adoptions.entered, "debug");
    this.context.logFiles(`${operation}; pending files entered the baseline`, adoptions.pending);
  }

  /** Expands a created or moved folder because VS Code emits one event for the whole tree. */
  private async expand(uri: vscode.Uri): Promise<vscode.Uri[]> {
    const stated = await this.reader.stat(uri);
    if (stated.kind !== "stat") {
      return [];
    }

    if (!stated.isDirectory) {
      return [uri];
    }

    const prefix = dirPrefix(uri.fsPath);
    return (await this.context.listWorkspaceFiles()).filter((target) =>
      normalizeKey(target.fsPath).startsWith(prefix),
    );
  }

  // ── replay & shared lookups ──────────────────────────────────────────────

  /** Re-raises an event a capture parked, against the baseline the capture finished building. */
  async replay(event: DeferredEvent): Promise<void> {
    if (event.kind === "forget") {
      this.forget(event.uri);
      return;
    }

    if (event.kind === "adopt" && this.filter.isTracked(event.uri)) {
      const adoptions = noAdoptions();
      await this.adopt(event.uri, adoptions);
      this.logAdoptions("Created or moved in VS Code during a capture", adoptions);
      return;
    }

    const buffers = event.buffers;
    if (buffers) {
      const key = normalizeKey(event.uri.fsPath);
      await this.work.enqueue(key, async () => {
        for (const buffer of buffers) {
          await this.foldBuffer(key, event.uri, buffer);
        }
      });
    }

    // A parked event says only which path moved. A folder that arrived or vanished meanwhile
    // raised no event for its contents, so those are settled here as the live handlers would.
    const stated = await this.reader.stat(event.uri);
    if (stated.kind === "missing") {
      await this.settleMissing(event.uri, true);
    } else if (stated.kind === "stat" && stated.isDirectory) {
      await this.settleFolder(event.uri);
    } else {
      await this.queuedRecompute(event.uri);
    }
  }

  /** A silent recompute taking its turn behind whatever else is already queued for the file. */
  private queuedRecompute(uri: vscode.Uri): Promise<void> {
    return this.work.enqueue(normalizeKey(uri.fsPath), () => this.deriver.recompute(uri, true));
  }

  /**
   * Returns every key at or below `fsPath`. VS Code emits one event for a renamed or deleted
   * folder, so its descendants must be resolved here.
   */
  private keysUnder(fsPath: string): string[] {
    const root = normalizeKey(fsPath);
    const prefix = dirPrefix(fsPath);
    const keys = new Set([...this.store.keys(), ...this.tracked.keys()]);
    return [...keys].filter((key) => key === root || key.startsWith(prefix));
  }

  /** Returns the recorded path with its original editor-provided casing. */
  private pathOf(key: string): string | undefined {
    return this.store.entry(key)?.path ?? this.tracked.pending(key)?.uri.fsPath;
  }

  /** Drops every trace of a path, and of anything inside it when the path is a folder. */
  private forget(uri: vscode.Uri): void {
    for (const key of this.keysUnder(uri.fsPath)) {
      this.store.delete(key);
      this.tracked.delete(key);
    }
  }
}
