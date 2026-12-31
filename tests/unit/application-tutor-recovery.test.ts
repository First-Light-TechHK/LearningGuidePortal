import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";

test("Application Tutor reconciles interrupted and detached sends without replaying them", async () => {
  const bundle = await build({
    stdin: {
      contents: `import { createRoot } from "react-dom/client";
        import { ApplicationTutor } from "./components/portal/ApplicationTutor";
        const root = createRoot(document.getElementById("root"));
        let key = 0;
        window.mount = () => root.render(<ApplicationTutor key={++key} endpoint="/tutor?questionId=q1" evaluationId="e1" locale="en-GB"/>);`,
      loader: "tsx", resolveDir: process.cwd(),
    },
    bundle: true, write: false, outdir: "test-output", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const turns = [{ id: "opening", message: "", text: "Where did you start?" }];
    const writes: string[] = [], reads: string[] = [];
    let release!: () => void, started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let hold: Promise<void> | undefined, notify!: () => void;
    let openingCount = 0, legacy = false, late = "";
    const chat = () => ({ version: turns.length, turns, finished: false });
    await page.route("http://localhost/**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname !== "/tutor") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      assert.equal(url.searchParams.get("questionId"), "q1");
      if (request.method() === "GET") {
        assert.equal(url.searchParams.get("evaluationId"), "e1");
        const eventId = url.searchParams.get("eventId")!;
        reads.push(eventId);
        if (legacy) return route.fulfill({ json: { ok: true, recorded: false,
          data: { version: turns.length, status: "unavailable", turns: [turns[0]] } } });
        if (late === eventId && reads.filter(id => id === eventId).length === 2)
          turns.push({ id: eventId, message: "late", text: "Saved on another instance" });
        return route.fulfill({ json: { ok: true, data: chat(), recorded: turns.some(turn => turn.id === eventId) } });
      }
      const op = request.postDataJSON();
      if (op.action === "start") {
        openingCount++;
        return route.fulfill({ json: { ok: true, data: chat() } });
      }
      assert.equal(op.action, "send");
      writes.push(op.eventId);
      if (op.message === "detached") { started(); await held; }
      if (hold) {
        notify();
        await hold;
        if (op.message === "late") late = op.eventId;
        return route.abort("failed");
      }
      if (op.message === "conflict") {
        turns.push({ id: "other", message: "other tab", text: "Newer turn" });
        return route.fulfill({ status: 409, json: { ok: false } });
      }
      if (op.message !== "not saved") turns.push({ id: op.eventId, message: op.message, text: "Saved " + op.message });
      return route.fulfill({ contentType: "application/x-ndjson", body: JSON.stringify({ delta: "discard preview" }) + "\n" });
    });
    await page.goto("http://localhost/");
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text });
    const mount = () => page.evaluate(() => (window as unknown as { mount(): void }).mount());
    const text = (value: string) => page.getByText(value, { exact: true });
    const ask = async (value: string) => {
      await page.locator("textarea").fill(value);
      await page.locator("textarea").press("Enter");
    };
    await mount();
    await text("Where did you start?").waitFor();
    await ask("lost final frame");
    await text("Saved lost final frame").waitFor();
    assert.equal(await text("discard preview").count(), 0);
    assert.deepEqual(reads, writes);
    await ask("detached");
    await waiting;
    await mount();
    await text("Where did you start?").waitFor({ state: "detached" });
    release();
    await text("Saved detached").waitFor();
    assert.equal(reads.at(-1), writes.at(-1));
    assert.equal(writes.length, 2);
    await ask("conflict");
    await text("Newer turn").waitFor();
    assert.equal(await page.locator("textarea").inputValue(), "conflict");
    await ask("not saved");
    const retry = page.getByRole("button", { name: getMessages("en-GB").applicationAssessment.report.retry });
    await retry.waitFor();
    assert.equal(writes.length, 4);
    assert.equal(await text("discard preview").count(), 0);
    await retry.click();
    await retry.waitFor();
    assert.equal(reads.at(-1), writes[4]);
    assert.equal(writes.length, 5);
    assert.equal(writes[3], writes[4], "manual retry must reuse the original event");
    for (const message of ["late", "unrecorded question"]) {
      const sent = new Promise<void>(resolve => { notify = resolve; });
      hold = new Promise<void>(resolve => { release = resolve; });
      await ask(message);
      await sent;
      const id = writes.at(-1)!;
      await mount();
      await text("Where did you start?").waitFor({ state: "detached" });
      const stored = await page.evaluate(() => JSON.stringify(sessionStorage));
      assert.ok(stored.includes(id));
      assert.ok(!stored.includes(message));
      release();
      if (message === "late") {
        await text("Saved on another instance").waitFor();
        assert.equal(reads.filter(value => value === id).length, 2);
      } else {
        await retry.waitFor();
        assert.equal(await text("Saved on another instance").count(), 1, "retains the confirmed history");
        assert.equal(reads.filter(value => value === id).length, 3, "bounded reconciliation");
      }
    }
    assert.equal(openingCount, 1);
    assert.equal(writes.length, 7, "reopening never resends the missing message");
    legacy = true;
    const repaired = page.waitForResponse(response => response.request().method() === "POST");
    await retry.click();
    await repaired;
    await text("Where did you start?").waitFor();
    assert.equal(openingCount, 2, "a legacy opening can still be repaired by start");
    assert.equal(writes.length, 7);
  } finally {
    await browser.close();
  }
});
