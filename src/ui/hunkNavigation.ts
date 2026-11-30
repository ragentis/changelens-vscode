import * as vscode from "vscode";
import type { ChangeModel } from "../model";
import { clampSpan, placeHunks } from "./hunkGeometry";
import { fileKeyOf, isReviewUri, REVIEW_SCHEME, toFileUri } from "./schemes";

/** How long the reveal waits for a review document to reload before giving up on it. */
const RELOAD_WINDOW_MS = 1000;

/** How long a newly opened review is watched for its first block leaving the screen. */
const OPEN_WATCH_MS = 2000;

/** How many of a watched review's moves the log lists before it only counts the rest. */
const LOGGED_MOVE_LIMIT = 10;

/**
 * Follows a finished block action to the block that took its place, so the next change is on
 * screen and under the cursor. Only the editor the action came from moves: another group showing
 * the same file keeps the position its reader left it in.
 *
 * `index` is where the acted block sat in the review that issued the action: blocks are ordered by
 * position, so the block now at that index is the one after it, and acting on the last block
 * settles on the last one left.
 */
export function revealNextHunk(model: ChangeModel, key: string, index: number): void {
  const editor = vscode.window.activeTextEditor;
  const file = model.get(key);
  if (!editor || fileKeyOf(editor.document.uri) !== key || !file || file.hunks.length === 0) {
    return;
  }

  const target = Math.min(index, file.hunks.length - 1);
  revealHunk(editor, model, key, target);
  // A review document reloads after the model change, and the reveal placed before it arrives is
  // scrolled away with the content it was aimed at.
  afterReload(key, () => {
    const settled = vscode.window.visibleTextEditors.find(
      (candidate) => candidate.document === editor.document,
    );
    if (settled) {
      revealHunk(settled, model, key, target);
    }
  });
}

/** Moves through Unified review blocks like the native diff editor, wrapping at either end. */
export function revealAdjacentHunk(model: ChangeModel, direction: "previous" | "next"): void {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== REVIEW_SCHEME) {
    return;
  }

  const key = fileKeyOf(editor.document.uri);
  const placements = placeHunks(model.get(key), REVIEW_SCHEME);
  if (placements.length === 0) {
    return;
  }

  const line = editor.selection.active.line;
  const found =
    direction === "next"
      ? placements.findIndex(({ block }) => block.start > line)
      : placements.findLastIndex(({ block }) => block.start < line);
  const target = found >= 0 ? found : direction === "next" ? 0 : placements.length - 1;
  revealHunk(editor, model, key, target);
}

/**
 * Logs how a review moved after VS Code opened it on `line`, its first block, when that line was
 * off screen at any point meanwhile. Some windows show lines above the block instead, for a reason
 * not yet known, and this is there to find it. A review the user clicked or typed into is not
 * logged, and the watch ends once the file's review changes: an accept or a revert moves the first
 * block on purpose.
 */
export function watchFirstHunk(
  editor: vscode.TextEditor,
  model: ChangeModel,
  key: string,
  line: number,
  log: Pick<vscode.LogOutputChannel, "warn">,
): void {
  const offScreen = (ranges: readonly vscode.Range[]): boolean =>
    !ranges.some((range) => range.start.line <= line && line <= range.end.line);

  const opened = Date.now();
  const watched = model.get(key);
  const moves = [
    `opened on lines ${lineSpans(editor.visibleRanges)} with the cursor on line ${editor.selection.active.line + 1}`,
  ];
  const note = (what: string) => moves.push(`${what} after ${Date.now() - opened} ms`);
  let wentOff = offScreen(editor.visibleRanges);
  let movedByUser = false;
  const timer = setTimeout(finish, OPEN_WATCH_MS);
  const subscriptions = [
    vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
      if (event.textEditor === editor) {
        wentOff ||= offScreen(event.visibleRanges);
        note(`showed lines ${lineSpans(event.visibleRanges)}`);
      }
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor !== editor) {
        return;
      }
      movedByUser ||=
        event.kind === vscode.TextEditorSelectionChangeKind.Mouse ||
        event.kind === vscode.TextEditorSelectionChangeKind.Keyboard;
      note(`put the cursor on line ${editor.selection.active.line + 1}`);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document === editor.document) {
        note("reloaded");
      }
    }),
    model.onDidChange(() => {
      if (model.get(key) !== watched) {
        finish();
      }
    }),
  ];

  function finish(): void {
    clearTimeout(timer);
    for (const subscription of subscriptions) {
      subscription.dispose();
    }
    if (!wentOff || movedByUser) {
      return;
    }
    const name = vscode.workspace.asRelativePath(toFileUri(editor.document.uri));
    const listed = moves.slice(0, LOGGED_MOVE_LIMIT);
    const rest = moves.length - listed.length;
    log.warn(
      `The review of ${name} did not keep its first change on line ${line + 1} on screen: it ${listed.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}.`,
    );
  }
}

function lineSpans(ranges: readonly vscode.Range[]): string {
  return ranges.map((range) => `${range.start.line + 1}–${range.end.line + 1}`).join(", ");
}

function revealHunk(
  editor: vscode.TextEditor,
  model: ChangeModel,
  key: string,
  index: number,
): void {
  const placement = placeHunks(model.get(key), editor.document.uri.scheme)[index];
  if (!placement) {
    return;
  }

  const lastLine = Math.max(editor.document.lineCount - 1, 0);
  const { first } = clampSpan(placement.block, lastLine);
  const position = new vscode.Position(first, 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(
    new vscode.Range(position, position),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport,
  );
}

/**
 * Runs `work` once a review document of `key` has reloaded. The window is what ends the wait when
 * no reload arrives: accepting a block that removed nothing leaves the document as it was, and a
 * working file has no reload to wait for in the first place.
 */
function afterReload(key: string, work: () => void): void {
  let timer: NodeJS.Timeout | undefined;
  const subscription = vscode.workspace.onDidChangeTextDocument((event) => {
    if (!isReviewUri(event.document.uri) || fileKeyOf(event.document.uri) !== key) {
      return;
    }
    clearTimeout(timer);
    subscription.dispose();
    work();
  });
  timer = setTimeout(() => {
    subscription.dispose();
  }, RELOAD_WINDOW_MS);
}
