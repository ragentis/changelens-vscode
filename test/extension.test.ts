import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { activate, deactivate } from "../src/extension";
import { must } from "./helpers/assert";
import { deferred } from "./helpers/async";
import * as editor from "./helpers/vscode";

/**
 * The composition root. These tests cover the decisions it makes — what status the window reports,
 * when the panel follows the active editor, and how a failing disk is announced — rather than the
 * wiring, which is only `subscriptions.push`.
 */

// Real Git would spawn a child in the temp workspace, which then cannot be removed on Windows.
vi.mock("../src/tracking/git", () => ({
  resolveGitHead: (folder: string) => Promise.resolve(`${folder}/.git/HEAD`),
  resolveGitReflog: (folder: string) => Promise.resolve(`${folder}/.git/logs/HEAD`),
}));

vi.mock("../src/tracking/gitMovement", () => ({
  describeMovement: () => Promise.resolve({ kind: "unavailable" }),
  changedPaths: () => Promise.resolve(new Map()),
  pathsMatchingCommit: () => Promise.resolve([]),
}));

let root: string;
let workspace: string;
let storage: string;
let context: ReturnType<typeof editor.createExtensionContext>;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "changelens-extension-"));
  workspace = path.join(root, "workspace");
  storage = path.join(root, "storage");
  await fs.mkdir(workspace, { recursive: true });
  editor.reset();
  editor.setWorkspaceFolders([workspace]);
  context = editor.createExtensionContext(storage);
});

afterEach(async () => {
  // `deactivate` drains the handlers still in flight; removing the workspace under them would make
  // every later test fail for the wrong reason.
  await deactivate();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const subscription of context.subscriptions) {
    subscription.dispose();
  }
  await fs.rm(root, { recursive: true, force: true });
});

function fsPath(name: string): string {
  return path.join(workspace, name);
}

async function write(name: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(fsPath(name)), { recursive: true });
  await fs.writeFile(fsPath(name), text, "utf8");
}

/**
 * Rewrites a file and has the extension notice it through Refresh rather than the watcher, whose
 * debounce would make every assertion a race. The watcher's own wiring is covered separately.
 */
async function agentWrote(name: string, text: string): Promise<void> {
  await write(name, text);
  await editor.run("changelens.refresh");
}

async function accept(name: string, text: string): Promise<void> {
  await agentWrote(name, text);
  await editor.run("changelens.acceptFile", editor.Uri.file(fsPath(name)));
}

/** The last value pushed for a context key, which is what the `when` clauses read. */
function contextKey(name: string): unknown {
  const set = editor.state.executed.filter(
    (call) => call.command === "setContext" && call.args[0] === name,
  );
  return set.at(-1)?.args[1];
}

const treeView = () => must(editor.state.treeViews.at(-1), "the changes view");
type Provider = editor.TreeViewOptions["treeDataProvider"];

/** Fetches every row the way VS Code does after a refresh: children first, then each row's item. */
function draw(provider: Provider, parent?: unknown): void {
  const children = provider.getChildren(parent);
  for (const child of children) {
    provider.getTreeItem(child);
  }
  for (const child of children) {
    draw(provider, child);
  }
}
const output = () => must(editor.state.outputChannels.at(-1), "the output channel");
const warnings = () => editor.state.shown.filter((shown) => shown.kind === "warning");

test("a window with no folder open says so and registers nothing", async () => {
  editor.setWorkspaceFolders([]);

  await activate(context);

  // Nothing here will ever be captured, so the welcome view has to explain itself rather than sit
  // on a spinner forever.
  expect(contextKey("changelens.status")).toBe("noFolder");
  expect(editor.state.commands.size).toBe(0);
});

test("a window with nowhere to persist is treated the same way", async () => {
  await activate(editor.createExtensionContext(undefined));

  expect(contextKey("changelens.status")).toBe("noFolder");
  expect(editor.state.commands.size).toBe(0);
});

test("a successful activation ends ready, with the commands in place", async () => {
  await write("a.ts", "one\n");

  await activate(context);

  expect(contextKey("changelens.status")).toBe("ready");
  expect(contextKey("changelens.hasChanges")).toBe(false);
  expect(editor.state.commands.has("changelens.acceptFile")).toBe(true);
});

test("every review scheme is mounted read-only", async () => {
  await write("a.ts", "one\n");

  await activate(context);

  // Read-only is not decoration. Without it VS Code lets the review be typed into and offers
  // Save As on Ctrl+S, because it decides writability from the provider registered for the scheme.
  for (const scheme of ["changelens-base", "changelens-current", "changelens-review"]) {
    const registered = must(
      editor.state.fileSystemProviders.get(scheme),
      `the ${scheme} file system`,
    );
    expect(registered.options?.isReadonly).toBe(true);
  }
});

test("an activation that cannot capture reports failed instead of throwing", async () => {
  await write("a.ts", "one\n");
  // A file where the blob directory has to go, so no baseline content can be stored at all.
  await fs.mkdir(path.join(storage, "baselines"), { recursive: true });
  await fs.writeFile(path.join(storage, "baselines", "blobs"), "x");

  // Rethrowing would stack VS Code's own activation failure on top of the message the capture has
  // already put in front of the user.
  await expect(activate(context)).resolves.toBeUndefined();

  expect(contextKey("changelens.status")).toBe("failed");
  expect(output().lines.join("\n")).toContain("The baseline could not be captured.");
});

test("a pending change is published to the welcome view", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  expect(contextKey("changelens.hasChanges")).toBe(false);

  await write("a.ts", "one\ntwo\n");
  editor
    .watchersFor("**/*")
    .at(-1)
    ?.fire("change", editor.Uri.file(fsPath("a.ts")));
  await vi.waitUntil(() => contextKey("changelens.hasChanges") === true);

  expect(contextKey("changelens.hasChanges")).toBe(true);
});

test("the panel follows the active editor once the file is under review", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");

  editor.setActiveEditor(editor.openDocument(fsPath("a.ts"), "one\ntwo\n"));

  const [reveal] = treeView().revealed.slice(-1);
  // Selection follows the editor; focus must not, or it would leave the file being typed in.
  expect(reveal?.options).toEqual({ select: true, focus: false });
});

test("a show VS Code has already drawn from the current model is left alone", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");
  vi.useFakeTimers();

  let rebuilt = 0;
  const provider = treeView().options.treeDataProvider;
  provider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  // On the first show VS Code builds the tree and fetches the rows itself, before it reports the
  // view visible. A refresh sent then cancels the fetches still in flight, and those folders are
  // drawn empty.
  treeView().setVisible(false);
  draw(provider);
  treeView().setVisible(true);
  vi.advanceTimersByTime(1_000);

  expect(rebuilt).toBe(0);
  expect(output().lines.at(-2)).toBe(
    "[debug] The changes panel was shown with 1 file already drawn.",
  );
  expect(output().lines.at(-1)).toBe("[debug] The changes panel drew 1 file.");
});

test("a refresh VS Code drew with a folder's rows missing is sent again", async () => {
  await write("src/a.ts", "one\n");
  await activate(context);
  await agentWrote("src/a.ts", "one\ntwo\n");
  vi.useFakeTimers();

  let rebuilt = 0;
  const provider = treeView().options.treeDataProvider;
  provider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  editor.state.windowStateChanged.fire({ focused: true });
  expect(rebuilt).toBe(1);

  // VS Code fetched the top level, then abandoned the folder's fetch: the folder is drawn empty,
  // which is what the user sees after a window sat idle. The provider cannot tell until VS Code
  // has stopped asking.
  const [folder] = provider.getChildren();
  provider.getTreeItem(folder);
  vi.advanceTimersByTime(200);
  expect(rebuilt).toBe(1);
  vi.advanceTimersByTime(100);
  expect(rebuilt).toBe(2);
  expect(output().lines.at(-1)).toBe(
    "[warning] The changes panel drew 1 file without the rows of src, so it was rebuilt from the model (1 of 3).",
  );

  // The repeated refresh is checked the same way, and a full drawing ends it.
  draw(provider);
  vi.advanceTimersByTime(600);
  expect(rebuilt).toBe(2);
  expect(output().lines.at(-1)).toBe("[debug] The changes panel drew 1 file.");
});

test("a panel still short after three rebuilds is left alone until the next refresh", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");
  vi.useFakeTimers();

  let rebuilt = 0;
  treeView().options.treeDataProvider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  // VS Code never asks for the rows of any of them, so each is judged at the deadline.
  editor.state.windowStateChanged.fire({ focused: true });
  vi.advanceTimersByTime(2_900);
  expect(rebuilt).toBe(1);
  vi.advanceTimersByTime(100);
  expect(rebuilt).toBe(2);
  vi.advanceTimersByTime(9_000);

  expect(rebuilt).toBe(4);
  expect(output().lines.slice(-4)).toEqual([
    "[warning] The changes panel drew 1 file without the rows of the top level, so it was rebuilt from the model (1 of 3).",
    "[warning] The changes panel drew 1 file without the rows of the top level, so it was rebuilt from the model (2 of 3).",
    "[warning] The changes panel drew 1 file without the rows of the top level, so it was rebuilt from the model (3 of 3).",
    "[warning] The changes panel still has no rows for the top level after 3 rebuilds, so it is left as drawn until the next refresh.",
  ]);

  vi.advanceTimersByTime(5_000);
  expect(rebuilt).toBe(4);
});

test("a focus rebuild replaces every row and restores the selection once they are drawn", async () => {
  await write("src/a.ts", "one\n");
  await activate(context);
  await agentWrote("src/a.ts", "one\ntwo\n");
  vi.useFakeTimers();
  const provider = treeView().options.treeDataProvider;
  const [folder] = provider.getChildren();
  const idBefore = provider.getTreeItem(folder).id;
  treeView().selection = [folder];

  editor.state.windowStateChanged.fire({ focused: true });

  // VS Code matches rows by id; a row it cannot match is drawn afresh rather than reused with
  // whatever state its old node was left in.
  const [rebuilt] = provider.getChildren();
  expect(provider.getTreeItem(rebuilt).id).not.toBe(idBefore);
  expect(treeView().revealed).toEqual([]);

  draw(provider);
  vi.advanceTimersByTime(600);
  const [reveal] = treeView().revealed.slice(-1);
  expect(reveal?.node).toBe(rebuilt);
  expect(reveal?.options).toEqual({ select: true, focus: false });
});

test("a refresh is not judged before VS Code has asked for its rows", async () => {
  await write("src/a.ts", "one\n");
  await activate(context);
  await agentWrote("src/a.ts", "one\ntwo\n");
  const provider = treeView().options.treeDataProvider;
  draw(provider);
  vi.useFakeTimers();

  let rebuilt = 0;
  provider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  // VS Code applies refreshes one at a time, each after the previous one has fetched every row,
  // so the rows of this one can go unasked for well past the quiet period without being lost.
  editor.state.windowStateChanged.fire({ focused: true });
  vi.advanceTimersByTime(1_000);
  expect(rebuilt).toBe(1);

  draw(provider);
  vi.advanceTimersByTime(600);
  expect(rebuilt).toBe(1);
  expect(output().lines.at(-1)).toBe("[debug] The changes panel drew 1 file.");
});

test("a file opened while the rebuilt rows are drawn wins over the remembered selection", async () => {
  await write("src/a.ts", "one\n");
  await write("src/b.ts", "one\n");
  await activate(context);
  await agentWrote("src/a.ts", "one\ntwo\n");
  await agentWrote("src/b.ts", "one\ntwo\n");
  vi.useFakeTimers();
  const provider = treeView().options.treeDataProvider;
  const [folder] = provider.getChildren();
  const [a] = provider.getChildren(folder);
  treeView().selection = [a];

  editor.state.windowStateChanged.fire({ focused: true });
  editor.setActiveEditor(editor.openDocument(fsPath("src/b.ts"), "one\ntwo\n"));
  const revealed = treeView().revealed.length;

  // Restoring the row remembered at the rebuild would move the selection off the file the user
  // has just opened, while its editor stays active.
  draw(provider);
  vi.advanceTimersByTime(600);
  expect(treeView().revealed).toHaveLength(revealed);
  const [, b] = provider.getChildren(provider.getChildren()[0]);
  expect(treeView().revealed.at(-1)?.node).toBe(b);
});

test("a row clicked while the rebuilt rows are drawn wins over the remembered selection", async () => {
  await write("src/a.ts", "one\n");
  await write("src/b.ts", "one\n");
  await activate(context);
  await agentWrote("src/a.ts", "one\ntwo\n");
  await agentWrote("src/b.ts", "one\ntwo\n");
  vi.useFakeTimers();
  const provider = treeView().options.treeDataProvider;
  const [folder] = provider.getChildren();
  const [a] = provider.getChildren(folder);
  treeView().selection = [a];

  editor.state.windowStateChanged.fire({ focused: true });
  // The rebuild drops the selection on VS Code's side before the user picks another row.
  treeView().select([]);
  const [rebuiltFolder] = provider.getChildren();
  treeView().select([rebuiltFolder]);

  draw(provider);
  vi.advanceTimersByTime(600);
  expect(treeView().revealed).toEqual([]);
});

test("a show reveals the active file only once the rebuilt rows are drawn", async () => {
  await write("src/a.ts", "one\n");
  await activate(context);
  await agentWrote("src/a.ts", "one\ntwo\n");
  editor.setActiveEditor(editor.openDocument(fsPath("src/a.ts"), "one\ntwo\n"));
  const revealed = treeView().revealed.length;
  const provider = treeView().options.treeDataProvider;
  draw(provider);

  treeView().setVisible(false);
  await agentWrote("src/a.ts", "one\ntwo\nthree\n");
  vi.useFakeTimers();
  treeView().setVisible(true);
  vi.advanceTimersByTime(300);
  expect(output().lines.at(-1)).toBe(
    "[debug] The changes panel was shown and rebuilt with 1 file, as VS Code had no rows for the top level.",
  );

  // A reveal sent while VS Code is still fetching the rebuilt rows would cancel the fetches.
  expect(treeView().revealed).toHaveLength(revealed);
  draw(provider);
  vi.advanceTimersByTime(600);
  expect(treeView().revealed).toHaveLength(revealed + 1);
});

test("the first show waits for VS Code's own fetches before it judges the panel", async () => {
  await write("src/a.ts", "one\n");
  await activate(context);
  await agentWrote("src/a.ts", "one\ntwo\n");
  vi.useFakeTimers();

  let rebuilt = 0;
  const provider = treeView().options.treeDataProvider;
  provider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  // Nothing has asked for rows yet: VS Code builds the tree itself on the first show, starting
  // after it reports the view visible. A rebuild sent before then cancels its fetches.
  treeView().setVisible(false);
  treeView().setVisible(true);
  vi.advanceTimersByTime(1_000);
  expect(rebuilt).toBe(0);

  draw(provider);
  vi.advanceTimersByTime(600);
  expect(rebuilt).toBe(0);
  expect(output().lines.at(-2)).toBe(
    "[debug] The changes panel was shown with 1 file already drawn.",
  );
});

test("a first show VS Code never draws is rebuilt at the deadline", async () => {
  await write("src/a.ts", "one\n");
  await activate(context);
  await agentWrote("src/a.ts", "one\ntwo\n");
  vi.useFakeTimers();

  let rebuilt = 0;
  treeView().options.treeDataProvider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  treeView().setVisible(false);
  treeView().setVisible(true);
  vi.advanceTimersByTime(2_900);
  expect(rebuilt).toBe(0);
  vi.advanceTimersByTime(100);
  expect(rebuilt).toBe(1);
});

test("a show waits for VS Code to stop fetching before it rebuilds stale rows", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");

  let rebuilt = 0;
  const provider = treeView().options.treeDataProvider;
  provider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  treeView().setVisible(false);
  const [staleRow] = provider.getChildren();
  await agentWrote("a.ts", "one\ntwo\nthree\n");
  vi.useFakeTimers();

  treeView().setVisible(true);
  expect(rebuilt).toBe(0);

  // Still drawing the stale rows, so the wait starts over.
  vi.advanceTimersByTime(200);
  provider.getTreeItem(staleRow);
  vi.advanceTimersByTime(200);
  expect(rebuilt).toBe(0);

  vi.advanceTimersByTime(200);
  expect(rebuilt).toBe(1);
  expect(output().lines.at(-1)).toBe(
    "[debug] The changes panel was shown and rebuilt with 1 file, as VS Code had no rows for the top level.",
  );
});

test("a hidden panel is never pulled open by the editor moving", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");

  treeView().setVisible(false);
  const before = treeView().revealed.length;
  editor.setActiveEditor(editor.openDocument(fsPath("a.ts"), "one\ntwo\n"));

  // `reveal` opens the view when it is hidden, which would drag the sidebar over whatever the user
  // is doing.
  expect(treeView().revealed).toHaveLength(before);
});

test("the panel is rebuilt from the model each time it is shown", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");

  let rebuilt = 0;
  treeView().options.treeDataProvider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  draw(treeView().options.treeDataProvider);
  treeView().setVisible(false);
  expect(rebuilt).toBe(0);

  // VS Code holds a hidden view's refreshes and applies them on show, where they have overlapped
  // with the show's own repaint and left rows undrawn. So a hidden panel sends none, and the show
  // sends exactly one, built from the model as it is then.
  await agentWrote("a.ts", "one\ntwo\nthree\n");
  expect(rebuilt).toBe(0);
  vi.useFakeTimers();

  treeView().setVisible(true);
  vi.advanceTimersByTime(300);
  expect(rebuilt).toBe(1);
  // A panel that still draws too few rows after this needs the log to say the rebuild ran.
  expect(output().lines.at(-1)).toBe(
    "[debug] The changes panel was shown and rebuilt with 1 file, as VS Code had no rows for the top level.",
  );
});

test("a panel left on screen is rebuilt when the window regains focus", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");

  let rebuilt = 0;
  treeView().options.treeDataProvider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });

  editor.state.windowStateChanged.fire({ focused: false });
  expect(rebuilt).toBe(0);

  // The panel never left the screen, so no show follows to repaint a refresh lost while idle.
  editor.state.windowStateChanged.fire({ focused: true });
  expect(rebuilt).toBe(1);
  expect(output().lines.at(-1)).toBe(
    "[debug] The window regained focus and the changes panel was rebuilt with 1 file.",
  );

  treeView().setVisible(false);
  editor.state.windowStateChanged.fire({ focused: true });
  expect(rebuilt).toBe(1);
});

test("a row VS Code cannot find rebuilds the panel and is logged", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");

  let rebuilt = 0;
  treeView().options.treeDataProvider.onDidChangeTreeData?.(() => {
    rebuilt += 1;
  });
  treeView().revealFailure = new Error("Data tree node not found: 0/0:a.ts");

  editor.setActiveEditor(editor.openDocument(fsPath("a.ts"), "one\ntwo\n"));
  await vi.waitUntil(() => rebuilt === 1);

  // The row was taken from the model, so the rejection is the only sign the drawn panel fell behind.
  const logged = must(output().lines.at(-1), "the log line");
  expect(logged).toContain("[warning] The changes panel had no row for a.ts");
  expect(logged).toContain("Data tree node not found");

  // The file is still the active one, so once the rebuilt rows are drawn it is revealed again.
  treeView().revealFailure = undefined;
  const provider = treeView().options.treeDataProvider;
  draw(provider);
  await vi.waitUntil(() => treeView().revealed.length === 2, { timeout: 2_000 });
  const [row] = provider.getChildren();
  expect(treeView().revealed.at(-1)?.node).toBe(row);
});

test("autoReveal off keeps the panel where the user left it", async () => {
  editor.state.configuration.set("changelens.autoReveal", false);
  await write("a.ts", "one\n");
  await activate(context);
  await agentWrote("a.ts", "one\ntwo\n");

  editor.setActiveEditor(editor.openDocument(fsPath("a.ts"), "one\ntwo\n"));

  expect(treeView().revealed).toEqual([]);
});

test("the view mode is published once at startup and again only when it changes", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  expect(contextKey("changelens.viewMode")).toBe("tree");
  const published = editor.state.executed.filter(
    (call) => call.command === "setContext" && call.args[0] === "changelens.viewMode",
  ).length;

  await editor.run("changelens.viewAsList");

  expect(contextKey("changelens.viewMode")).toBe("list");
  expect(
    editor.state.executed.filter(
      (call) => call.command === "setContext" && call.args[0] === "changelens.viewMode",
    ),
  ).toHaveLength(published + 1);
});

test("a failing disk is announced once a minute, but logged every time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await write("a.ts", "one\n");
  await write("b.ts", "two\n");
  // A directory where the index has to be written fails the rename on every platform.
  await fs.mkdir(path.join(storage, "baselines", "index.json"), { recursive: true });
  await fs.writeFile(path.join(storage, "baselines", "index.json", "blocker"), "x");

  await activate(context);
  const logged = output().lines.length;
  expect(warnings()).toHaveLength(1);

  // Accepting persists, so a dying disk keeps producing failures the user has to know about — but
  // it must not turn into a dialog per file.
  await accept("a.ts", "one\nchanged\n");
  expect(warnings()).toHaveLength(1);
  expect(output().lines.length).toBeGreaterThan(logged);

  vi.setSystemTime(Date.now() + 61_000);
  await accept("b.ts", "two\nchanged\n");

  expect(warnings().length).toBeGreaterThan(1);
});

test("taking the warning's offer opens the log it was written to", async () => {
  await write("a.ts", "one\n");
  await fs.mkdir(path.join(storage, "baselines", "index.json"), { recursive: true });
  await fs.writeFile(path.join(storage, "baselines", "index.json", "blocker"), "x");
  editor.state.answer = (_message, items) => items.find((item) => item === "Show Log");

  await activate(context);
  // The dialog is answered outside the activation chain, so its follow-up lands a turn later.
  await vi.waitUntil(() => output().shown > 0);

  expect(must(editor.state.shown.at(-1), "the warning").items).toEqual(["Show Log"]);
  expect(output().shown).toBe(1);
});

test("a first scan that fails is logged without taking activation down", async () => {
  await write("a.ts", "one\n");
  const findFiles = editor.workspace.findFiles.bind(editor.workspace);
  let scans = 0;
  vi.spyOn(editor.workspace, "findFiles").mockImplementation(async (include, exclude) => {
    scans += 1;
    // The capture goes first and has to succeed; the detached pass behind it is the one under test.
    if (scans > 1) {
      throw new Error("the workspace went away");
    }
    return findFiles(include, exclude);
  });

  await activate(context);

  // Nobody awaits that pass, so a failure in it would otherwise be silent.
  expect(contextKey("changelens.status")).toBe("ready");
  await vi.waitUntil(() =>
    output().lines.some((line) => line.includes("The first scan for external changes")),
  );
});

test("deactivating waits for the work still in flight before it flushes", async () => {
  await write("a.ts", "one\n");
  await activate(context);
  await write("a.ts", "one\ntwo\n");

  // Park the pass inside its read of the workspace, where it has changed nothing yet.
  const held = deferred();
  const readFile = editor.workspace.fs.readFile.bind(editor.workspace.fs);
  vi.spyOn(editor.workspace.fs, "readFile").mockImplementation(async (target) => {
    await held.promise;
    return readFile(target);
  });

  // Detached, the way the watcher dispatches it: nobody but `deactivate` is waiting on this.
  const inFlight = editor.run("changelens.refresh");
  let closed = false;
  const closing = deactivate().then(() => void (closed = true));
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Flushing here would persist the state the parked pass is about to replace.
  expect(closed).toBe(false);

  held.resolve();
  await closing;
  await inFlight;

  expect(closed).toBe(true);
  const index = await fs.readFile(path.join(storage, "baselines", "index.json"), "utf8");
  expect(index).toContain("a.ts");
});

test("deactivating twice is harmless, since the second call has nothing left to close", async () => {
  await write("a.ts", "one\n");
  await activate(context);

  await deactivate();
  await expect(deactivate()).resolves.toBeUndefined();
});
