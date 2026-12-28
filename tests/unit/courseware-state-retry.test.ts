import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

type Sample = [owner: string, lesson: string, conversation: string, instance: string, value: number];
type Lab = Window & {
  start: (owner: string, lesson: string, initial: number) => void;
  resultCode: string;
  isCard: boolean;
  writes: Sample[];
  finish?: (status: number) => void;
};

test("card edits remain recoverable without repeated denied writes or crossing contexts", async (t) => {
  const html = await readFile("tests/fixtures/courseware/slider.html", "utf8");
  const manifest = html.match(/<script id="courseware-manifest" type="application\/json">([\s\S]*?)<\/script>/)![1];
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { CoursewarePlayer } from "./components/portal/CoursewarePlayer";
      const root = createRoot(document.querySelector("#root"));
      const reference = { id: "r", versionId: "v", releaseId: "release", inputs: {}, manifest: ${manifest} };
      window.isCard = true;
      window.writes = [];
      window.fetch = async (input, request) => {
        const owner = new Headers(request.headers).get("X-LG-Expected-User");
        if (request.method !== "PUT") {
          const lesson = new URL(input, location.href).searchParams.get("lessonId");
          return Response.json({ url: "/api/courseware/files/" + owner + "/" + lesson + "/index.html" });
        }
        const { lessonId, conversationId, instanceId, state } = JSON.parse(request.body);
        window.writes.push([owner, lessonId, conversationId, instanceId, state.inputs.initialSharks]);
        const code = window.resultCode === "hold" ? await new Promise(r => window.finish = r) : Number(window.resultCode);
        return Response.json({ ok: code === 200 }, { status: code });
      };
      window.start = (owner, lesson, initial) => {
        const restored = { inputs: { initialSharks: initial }, outputs: { tunaRate: 20 * (0.5 - 0.01 * initial) }, actions: [] };
        root.render(<CoursewarePlayer ownerId={owner} locale="en-GB" courseId="c" lessonId={lesson}
          conversationId={"chat-" + lesson} reference={reference} initialOpen restored={restored}
          card={window.isCard ? { instanceId: "card", initialInputs: {}, reference } : undefined}
          onState={state => document.body.dataset.observed = String(state.inputs.initialSharks)}/>);
      };
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", outdir: ".",
    loader: { ".module.css": "local-css" }, define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function scenario(status: number | "hold", isCard = true) {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({
      contentType: "text/html", body: route.request().url().includes("/files/") ? html : '<main id="root"></main>',
    }));
    await page.goto("http://card.test/");
    await page.clock.install({ time: new Date("2025-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2025-01-01T00:00:01Z"));
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js"))!.text });
    const tick = (ms: number) => page.clock.runFor(ms);
    const writes = () => page.evaluate(() => (window as unknown as Lab).writes);
    const respond = (next: number | "hold") => page.evaluate(code => { (window as unknown as Lab).resultCode = String(code); }, next);
    const observe = (value: number) => page.locator('body[data-observed="' + value + '"]').waitFor({ state: "attached", timeout: 5000 });
    const start = (owner: string, lesson: string, value: number) =>
      page.evaluate(([o, l, v]) => (window as unknown as Lab).start(o, l, v), [owner, lesson, value] as const);
    const slider = page.frameLocator("iframe").locator("#sharks");
    async function edit(value: number) {
      await slider.evaluate((element: HTMLInputElement, next) => {
        element.value = String(next);
        element.dispatchEvent(new Event("input"));
      }, value);
      await observe(value);
    }
    await page.evaluate(enabled => { (window as unknown as Lab).isCard = enabled; }, isCard);
    await respond(status);
    await start("A", "one", 30);
    await observe(30);
    return { page, tick, writes, respond, start, slider, edit, observe };
  }

  await t.test("success writes once and pagehide flushes the next edit once", async sub => {
    const { page, tick, writes, edit } = await scenario(200);
    sub.after(() => page.close());
    await edit(45);
    await tick(5000);
    assert.deepEqual(await writes(), [["A", "one", "chat-one", "card", 45]]);
    await edit(50);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    assert.equal((await writes()).length, 2);
    await tick(5000);
    assert.deepEqual((await writes()).map(row => row[4]), [45, 50]);
  });

  await t.test("standalone exercise stays local", async sub => {
    const { page, tick, writes, edit } = await scenario(200, false);
    sub.after(() => page.close());
    await edit(45);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await tick(5000);
    assert.deepEqual(await writes(), []);
  });

  await t.test("pagehide during a denied write cannot queue another unauthorized request", async sub => {
    const { page, tick, writes, respond, edit, slider } = await scenario("hold");
    sub.after(() => page.close());
    await edit(45);
    await tick(1000);
    await edit(60);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await respond(200);
    await page.evaluate(() => (window as unknown as Lab).finish!(403));
    await tick(5000);
    assert.deepEqual((await writes()).map(row => row[4]), [45]);
    assert.equal(await slider.inputValue(), "60");
    assert.equal(await page.getByRole("alert").count(), 1);
  });

  for (const code of [401, 403, 404, 409, 503]) {
    await t.test("PUT " + code + " stops automatically and explicit retry saves the newest value", async sub => {
      const { page, edit, tick, writes, respond, slider } = await scenario(code);
      sub.after(() => page.close());
      await edit(45);
      await tick(15000);
      const count = (await writes()).length;
      assert.ok(code === 503 ? count > 1 && count < 6 : count === 1, "attempts: " + count);
      await edit(50);
      await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      await tick(15000);
      assert.equal((await writes()).length, count);
      assert.equal(await slider.inputValue(), "50");
      await respond(200);
      await page.getByRole("alert").getByRole("button", { name: "Retry" }).evaluate((button: HTMLElement) => button.click());
      await tick(5000);
      assert.equal((await writes()).length, count + 1);
      assert.deepEqual((await writes()).at(-1), ["A", "one", "chat-one", "card", 50]);
      await page.getByRole("alert").waitFor({ state: "hidden", timeout: 3000 });
    });
  }

  await t.test("a delayed transient failure coalesces to the latest input and recovers", async sub => {
    const { page, tick, writes, respond, edit } = await scenario("hold");
    sub.after(() => page.close());
    await edit(45);
    await tick(1000);
    await edit(60);
    await respond(200);
    await page.evaluate(() => (window as unknown as Lab).finish!(503));
    await tick(15000);
    assert.deepEqual((await writes()).map(row => row[4]), [45, 60]);
    assert.equal(await page.getByRole("alert").count(), 0);
  });

  for (const [owner, lesson] of [["B", "one"], ["A", "two"]]) {
    await t.test("late failure cannot leak into " + owner + "/" + lesson, async sub => {
      const { page, tick, writes, respond, edit, start, slider } = await scenario("hold");
      sub.after(() => page.close());
      await edit(45);
      await tick(1000);
      await start(owner, lesson, 35);
      await page.frameLocator('iframe[src*="/' + owner + '/' + lesson + '/"]').locator("#sharksOut").getByText(/^\d+$/).waitFor({ timeout: 5000 });
      await respond(200);
      await page.evaluate(() => (window as unknown as Lab).finish!(503));
      await tick(5000);
      assert.equal(await slider.inputValue(), "35");
      await edit(55);
      await tick(5000);
      assert.deepEqual(await writes(), [["A", "one", "chat-one", "card", 45], [owner, lesson, "chat-" + lesson, "card", 55]]);
    });
  }
});
