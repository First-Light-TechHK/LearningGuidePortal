import assert from "node:assert/strict";
import fs, { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { saveGeneratedOutput } from "../../services/draftStore";
import { getSourceMaterialCounts, sourceRoot } from "../../services/sourceMaterialStore";
import { addWikiEntry, applyIncrementalWikiUpdate, deleteWikiEntry, createWikiFromDraftOutput, createWikiFromImportedSources, createWikiFromImportSourceOutput, getWikiPage, hasExistingWikiContent, readExistingWikiMarkdown, removeSourceReference, updateWikiEntry } from "../../services/wikiStore";

const ids = ["course", "knowledge"] as const;

async function localWorkspace(t: TestContext) {
  const cwd = process.cwd();
  const dir = await mkdtemp(join(tmpdir(), "authoring-"));
  t.after(async () => {
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  });
  const backend = process.env.STORAGE_BACKEND;
  process.env.STORAGE_BACKEND = "local";
  t.after(() => {
    if (backend === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = backend;
  });
  process.chdir(dir);
  return join(sourceRoot(...ids), "..");
}

test("navigation counts legal files and respects a saved empty video selection", async t => {
  await localWorkspace(t);
  const root = sourceRoot(...ids);
  assert.deepEqual(await getSourceMaterialCounts(...ids), { documentCount: 0, qaNotesCount: 0, videoCount: 0 });
  await mkdir(join(root, "files"), { recursive: true });
  await mkdir(join(root, "qa_notes"));
  for (const name of ["files/One.TXT", "files/two.pdf", "files/other.png", "qa_notes/q.docx"]) {
    await writeFile(join(root, name), "text");
  }
  const manifest = { videos: [{videoId: "abc"}], files: [], qaNotes: null };
  await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
  const expected = { documentCount: 2, qaNotesCount: 1, videoCount: 1 };
  assert.deepEqual(await getSourceMaterialCounts(...ids), expected);
  await writeFile(join(root, "videos.json"), "[]");
  assert.deepEqual(await getSourceMaterialCounts(...ids), { ...expected, videoCount: 0 });
  await writeFile(join(root, "videos.json"), "{");
  assert.deepEqual(await getSourceMaterialCounts(...ids), expected);
});

test("wiki creation keeps each response contract and import errors leave the page unchanged", async t => {
  const root = await localWorkspace(t);
  await saveGeneratedOutput(...ids, "## First\nDraft");
  await writeFile(join(root, "knowledge.json"), JSON.stringify({ title: "Knowledge title" }));
  const draft = await createWikiFromDraftOutput(...ids);
  assert.equal(draft.title, "Knowledge title");
  assert.equal(draft.status, "Draft");
  assert.deepEqual(await getWikiPage(...ids), draft);
  const imported = await createWikiFromImportedSources(...ids, [{ originalName: "one.md", content: "Body" }, { originalName: "skip.txt", content: " " }]);
  assert.equal(imported.importedSourceCount, 1);
  assert.equal(imported.importedEntryCount, 1);
  assert.match(imported.page.entries[0].content, /Body/);
  await assert.rejects(createWikiFromImportedSources(...ids, []), /No readable/);
  await assert.rejects(createWikiFromImportSourceOutput(...ids, " "), /empty/);
  assert.deepEqual(await getWikiPage(...ids), imported.page);
});

test("wiki updates target the first same-title entry and also see earlier additions in the batch", async t => {
  const root = await localWorkspace(t);
  const initial = await createWikiFromImportSourceOutput(...ids, "## A\nFirst\n## A\nSecond");
  assert.deepEqual(initial.entryTitles, ["A", "A"]);
  const delta = ["## Existing Entry: A", "More", "## Existing Entry: B", "Suggestion",
    "## New Entry: B - Suggested Update", "Continuation", "## New Entry: C", "Third",
    "## New Entry: C", "Fourth", "## Not Included", "## New Entry: X", "Ignored"].join("\n");
  const result = await applyIncrementalWikiUpdate(...ids, delta);
  assert.deepEqual([result.updatedCount, result.addedCount], [3, 2]);
  const { entries } = result.page;
  assert.deepEqual(entries.map(e => e.order), [1, 2, 3, 4]);
  assert.deepEqual(entries.map(e => e.title), ["A", "A", "B - Suggested Update", "C"]);
  assert.equal(entries[0].id, initial.page.entries[0].id);
  assert.deepEqual(entries[1], initial.page.entries[1]);
  assert.deepEqual(entries.map(e => e.content), ["First\n\n## Incremental Update\n\nMore", "Second",
    "Suggestion\n\n## Incremental Update\n\nContinuation", "Third\n\n## Incremental Update\n\nFourth"]);
  await assert.rejects(applyIncrementalWikiUpdate(...ids, "Unstructured"), /No applicable/);
  assert.deepEqual(await getWikiPage(...ids), result.page);
  const markdown = await readFile(join(root, "wiki/page.md"), "utf8");
  assert.match(markdown, /More[\s\S]*Second[\s\S]*Continuation[\s\S]*Fourth/);
  assert.doesNotMatch(markdown, /Ignored/);
});

test("M26 Wiki reads the committed empty page even when interruption leaves old Markdown", async t => {
  const root = await localWorkspace(t);
  const first = await createWikiFromImportSourceOutput(...ids, "## Removed entry\nOld material");
  const json = join(root, "wiki/page.json");
  const markdown = join(root, "wiki/page.md");
  const old = await readFile(markdown, "utf8");
  await writeFile(json, JSON.stringify({ ...first.page, entries: [] }));
  assert.deepEqual((await getWikiPage(...ids))?.entries, []);
  assert.equal(await readExistingWikiMarkdown(...ids), "# knowledge");
  assert.match(await readFile(markdown, "utf8"), /Old material/);
  assert.match(old, /Removed entry/);

  const older = ["course", "markdown-only"] as const;
  const legacyPath = join(sourceRoot(...older), "..", "wiki");
  await mkdir(legacyPath, { recursive: true });
  await writeFile(join(legacyPath, "page.md"), "# Legacy\n\nOld format");
  assert.equal(await readExistingWikiMarkdown(...older), "# Legacy\n\nOld format");
  await writeFile(join(legacyPath, "page.json"), "{");
  assert.equal(await readExistingWikiMarkdown(...older), "", "an unreadable authoritative page does not resurrect the mirror");
});

test("M26 a Wiki mirror write failure does not reject a committed update", async t => {
  const root = await localWorkspace(t);
  const first = await createWikiFromImportSourceOutput(...ids, "## First\nBefore");
  const [entry] = first.page.entries;
  const markdown = join(root, "wiki/page.md");
  const old = join(root, "wiki/previous.md");
  await rename(markdown, old);
  await mkdir(markdown);
  const accepted = await updateWikiEntry(...ids, entry.id, { content: "Committed during mirror failure" });
  assert.equal(accepted.entry.id, entry.id);
  assert.equal(accepted.entry.content, "Committed during mirror failure");
  assert.match(await readExistingWikiMarkdown(...ids), /Committed during mirror failure/);
  assert.match(await readFile(old, "utf8"), /Before/);

  await rename(markdown, join(root, "wiki/interrupted-mirror"));
  const recovered = await updateWikiEntry(...ids, entry.id, { content: "Subsequent edit" });
  assert.equal(recovered.page.entries.length, 1);
  assert.equal(recovered.entry.id, entry.id);
  assert.match(await readFile(markdown, "utf8"), /Subsequent edit/);
});


async function withWikiReadFailure<T>(pagePath: string, action: () => Promise<T>): Promise<T> {
  const read = fs.readFile;
  let faults = 0;
  fs.readFile = (async (...args: Parameters<typeof read>) => {
    if (args[0] === pagePath && faults === 0) {
      faults++;
      throw Object.assign(new Error("Synthetic Wiki read failure"), { code: "EIO" });
    }
    return read(...args);
  }) as typeof read;
  syncBuiltinESMExports();
  try {
    return await action();
  } finally {
    fs.readFile = read;
    syncBuiltinESMExports();
    assert.equal(faults, 1);
  }
}

test("M26 round 2 preserves A and B after EIO and appends C on retry", async t => {
  const root = await localWorkspace(t);
  const initial = await createWikiFromImportSourceOutput(...ids, "## A\nFirst\n## B\nSecond");
  const json = join(root, "wiki/page.json");
  const mirror = join(root, "wiki/page.md");
  const before = await Promise.all([readFile(json), readFile(mirror)]);
  const delta = "## New Entry: C\nThird";

  const attempt = await withWikiReadFailure(json, () =>
    applyIncrementalWikiUpdate(...ids, delta).then(
      () => ({ rejected: false }),
      (error: unknown) => ({ rejected: true, error })
    )
  );
  assert.deepEqual(await Promise.all([readFile(json), readFile(mirror)]), before, "both stored files retain their original bytes");
  assert.equal(attempt.rejected, true);
  assert.match(String("error" in attempt ? attempt.error : ""), /Could not read the existing wiki page/);

  const retried = await applyIncrementalWikiUpdate(...ids, delta);
  assert.equal(retried.addedCount, 1);
  assert.equal(retried.updatedCount, 0);
  assert.deepEqual(retried.page.entries.slice(0, 2), initial.page.entries);
  assert.deepEqual((await getWikiPage(...ids))?.entries.map(({ title, content }) => [title, content]), [
    ["A", "First"], ["B", "Second"], ["C", "Third"]
  ]);
  assert.equal(await readFile(mirror, "utf8"), "# knowledge\n\n## A\n\nFirst\n\n## B\n\nSecond\n\n## C\n\nThird\n");
});

test("M26 round 2 permits creation for a missing Wiki and rejects unreadable JSON", async t => {
  const root = await localWorkspace(t);
  const json = join(root, "wiki/page.json");
  const mirror = join(root, "wiki/page.md");
  const delta = "## New Entry: C\nThird";

  await assert.rejects(readFile(json), { code: "ENOENT" });
  const created = await applyIncrementalWikiUpdate(...ids, delta);
  assert.equal(created.addedCount, 1);
  assert.deepEqual(created.page.entries.map(({ title }) => title), ["C"]);

  await writeFile(json, "{");
  const previousMirror = await readFile(mirror);
  await assert.rejects(applyIncrementalWikiUpdate(...ids, "## New Entry: D\nFourth"), /Could not read the existing wiki page/);
  assert.equal(await readFile(json, "utf8"), "{");
  assert.deepEqual(await readFile(mirror), previousMirror);
});

test("M26 round 2 ordinary Wiki entry edits reject EIO without changing either file", async t => {
  const root = await localWorkspace(t);
  const url = "https://example.test/wiki-source";
  const initial = await createWikiFromImportSourceOutput(...ids, "## A\nFirst [source](" + url + ")\n## B\nSecond");
  const [a, b] = initial.page.entries;
  const json = join(root, "wiki/page.json");
  const mirror = join(root, "wiki/page.md");
  const before = await Promise.all([readFile(json), readFile(mirror)]);

  const edits = [
    () => addWikiEntry(...ids, { title: "C", content: "Third" }),
    () => updateWikiEntry(...ids, a.id, { content: "Edited" }),
    () => deleteWikiEntry(...ids, a.id),
    () => removeSourceReference(...ids, a.id, "source", url)
  ];
  for (const edit of edits) {
    await withWikiReadFailure(json, () => assert.rejects(async () => edit(), /Could not read the existing wiki page/));
    assert.deepEqual(await Promise.all([readFile(json), readFile(mirror)]), before);
  }

  const updated = await updateWikiEntry(...ids, a.id, { content: "Edited" });
  assert.equal(updated.entry.id, a.id);
  assert.deepEqual((await getWikiPage(...ids))?.entries, [updated.entry, b]);
  assert.equal(await readFile(mirror, "utf8"), "# knowledge\n\n## A\n\nEdited\n\n## B\n\nSecond\n");
});

const legacyMarkdown = "# Legacy\n\n## A\n\nFirst\n\n## B\n\nSecond\n";
const addLegacyEntry = "## New Entry: C\nThird";
const updatedLegacyMarkdown = legacyMarkdown + "\n## C\n\nThird\n";

test("M26 round 3 preserves the visible Markdown-only Wiki when appending C", async t => {
  const root = await localWorkspace(t);
  const json = join(root, "wiki/page.json");
  const mirror = join(root, "wiki/page.md");
  await mkdir(join(root, "wiki"), { recursive: true });
  await writeFile(mirror, legacyMarkdown);
  assert.equal(await hasExistingWikiContent(...ids), true);
  assert.equal(await readExistingWikiMarkdown(...ids), legacyMarkdown.trim());
  await assert.rejects(readFile(json), { code: "ENOENT" });

  const result = await applyIncrementalWikiUpdate(...ids, addLegacyEntry);
  assert.deepEqual(JSON.parse(await readFile(json, "utf8")), result.page);
  assert.equal(result.page.title, "Legacy");
  assert.deepEqual([result.updatedCount, result.addedCount], [0, 1]);
  assert.deepEqual(result.page.entries.map(({ title, content }) => [title, content]), [
    ["A", "First"], ["B", "Second"], ["C", "Third"]
  ]);
  assert.equal(await readFile(mirror, "utf8"), updatedLegacyMarkdown);
  assert.equal(await readExistingWikiMarkdown(...ids), updatedLegacyMarkdown.trim());
});

test("M26 round 3 rejects a Markdown read failure without writing and succeeds on retry", async t => {
  const root = await localWorkspace(t);
  const json = join(root, "wiki/page.json");
  const mirror = join(root, "wiki/page.md");
  await mkdir(join(root, "wiki"), { recursive: true });
  await writeFile(mirror, legacyMarkdown);

  await withWikiReadFailure(mirror, () => assert.rejects(
    applyIncrementalWikiUpdate(...ids, addLegacyEntry), /Could not read the existing wiki page/
  ));
  await assert.rejects(readFile(json), { code: "ENOENT" });
  assert.equal(await readFile(mirror, "utf8"), legacyMarkdown);
  assert.equal(await readExistingWikiMarkdown(...ids), legacyMarkdown.trim());

  const retried = await applyIncrementalWikiUpdate(...ids, addLegacyEntry);
  assert.equal(retried.addedCount, 1);
  assert.deepEqual((await getWikiPage(...ids))?.entries.map(({ title, content }) => [title, content]), [
    ["A", "First"], ["B", "Second"], ["C", "Third"]
  ]);
  assert.equal(await readFile(mirror, "utf8"), updatedLegacyMarkdown);
});

test("M26 round 3 refuses legacy Markdown if conversion would lose or misclassify content", async t => {
  const root = await localWorkspace(t);
  const json = join(root, "wiki/page.json");
  const mirror = join(root, "wiki/page.md");
  await mkdir(join(root, "wiki"), { recursive: true });

  for (const oldMarkdown of [
    "# Legacy\n\nOnly the old reader sees this preamble.\n\n## A\n\nFirst\n",
    "# Legacy\n\n## A\n\nFirst\n\n## Incremental Update\n\nStill part of A\n",
    "# Legacy\n\n## A\n\n~~~md\n\n## B\n\nStill fenced\n\n~~~\n"
  ]) {
    await writeFile(mirror, oldMarkdown);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(applyIncrementalWikiUpdate(...ids, addLegacyEntry), /Could not safely update the existing wiki page/);
      await assert.rejects(readFile(json), { code: "ENOENT" });
      assert.equal(await readFile(mirror, "utf8"), oldMarkdown);
      assert.equal(await readExistingWikiMarkdown(...ids), oldMarkdown.trim());
    }
  }
});

test("M26 round 3 keeps committed empty JSON authoritative over stale legacy Markdown", async t => {
  const root = await localWorkspace(t);
  const initial = await createWikiFromImportSourceOutput(...ids, "## Removed\nOld material");
  const json = join(root, "wiki/page.json");
  const mirror = join(root, "wiki/page.md");
  await writeFile(json, JSON.stringify({ ...initial.page, entries: [] }));
  assert.match(await readFile(mirror, "utf8"), /Old material/);

  const result = await applyIncrementalWikiUpdate(...ids, addLegacyEntry);
  assert.equal(result.addedCount, 1);
  assert.deepEqual((await getWikiPage(...ids))?.entries.map(({ title }) => title), ["C"]);
  assert.equal(await readFile(mirror, "utf8"), "# knowledge\n\n## C\n\nThird\n");
});
