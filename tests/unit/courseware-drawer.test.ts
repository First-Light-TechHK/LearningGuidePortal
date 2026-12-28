import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

type Lab = Window & { writes: number[]; saved: number; resume: () => void };

test("reopening the Tutor drawer keeps edits and prevents an older save from winning", async t => {
  const html = await readFile("tests/fixtures/courseware/slider.html", "utf8");
  const manifest = html.match(/<script id="courseware-manifest" type="application\/json">([\s\S]*?)<\/script>/)![1];
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { PreviewLessonView } from "./components/portal/PreviewLessonView";
      const reference = { id: "r", releaseId: "R", versionId: "v", inputs: {}, manifest: ${manifest} };
      const courseware = { instanceId: "card", initialInputs: {}, reference };
      let snapshot = { inputs: { initialSharks: 30 }, outputs: { tunaRate: 20 * (0.5 - 0.01 * 30) }, actions: [] };
      window.saved = 30;
      window.writes = [];
      window.fetch = async (url, options = {}) => {
        if (url.startsWith("/api/ai-tutor?")) return Response.json({ conversation: {
          id: "chat", messages: [{ id: "reply", role: "assistant", content: "Try it", courseware }],
          coursewareStates: { card: snapshot }
        }});
        if (url.startsWith("/api/courseware?")) {
          if (location.search === "?withdrawn" && window.writes.length)
            return Response.json({ code: "COURSEWARE_WITHDRAWN" }, { status: 410 });
          return Response.json({ url: "/api/courseware/files/frame/index.html" });
        }
        if (url === "/api/courseware" && options.method === "PUT") {
          const {state} = JSON.parse(options.body);
          window.writes.push(state.inputs.initialSharks);
          if (window.writes.length === 1) {
            if (location.search === "?deny") return new Response(null, { status: 403 });
            await new Promise(resolve => window.resume = resolve);
            if (location.search === "?withdrawn") return new Response(null, { status: 503 });
          }
          snapshot = state;
          window.saved = state.inputs.initialSharks;
        }
        return Response.json({ ok: true, data: {} });
      };
      createRoot(document.querySelector("#root")).render(<PreviewLessonView locale="en-GB" bookmarkOwnerId="A"
        courseId="demo" courseTitle="Demo" description="" entitled tutorOnline preferredMode="text"
        lesson={{ id:"one", title:"Lesson", contents:[{ id:"t", title:"Example", type:"text", html:"<p>Hello</p>" }] }}
        outline={[{ id:"one", number:"01", title:"Lesson", href:"/lesson", modes:["text"] }]}/>);
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", outfile: "drawer.js",
    loader: { ".css": "local-css", ".woff2": "dataurl" }, external: ["/portal/*"],
    plugins: [{ name: "shell", setup(b) {
      b.onResolve({ filter: /^next\/|Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "shell" }));
      b.onLoad({ filter: /.*/, namespace: "shell" }, ({ path }) => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        path.endsWith("Preview") ? "export const CourseModelPreview=()=>null, CoursePdfPreview=()=>null"
          : path === "next/navigation" ? "export const useRouter=()=>({refresh(){},push(){}}),usePathname=()=>location.pathname"
          : "export default ()=>()=>null" }));
    } }],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const kind of ["deny", "delayed", "withdrawn"]) await t.test(kind, async sub => {
    const page = await browser.newPage();
    sub.after(() => page.close());
    await page.route("**/*", route => route.fulfill({ contentType: "text/html",
      body: route.request().url().includes("/files/") ? html : '<main id="root"></main>' }));
    await page.goto("http://lesson.test/lesson?" + kind);
    await page.clock.install({ time: new Date("2025-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2025-01-01T00:00:01Z"));
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js"))!.text });
    const frame = page.frameLocator("dialog iframe");
    const slider = frame.locator("#sharks");
    const alert = page.getByRole("alert");
    const open = async () => {
      await page.getByRole("button", { name: "Ask AI Tutor" }).dispatchEvent("click");
      await frame.locator("#sharksOut").getByText(/^\d+$/).waitFor();
    };
    const edit = async (value: number) => {
      await slider.evaluate((el: HTMLInputElement, n) => {
        el.value = String(n);
        el.dispatchEvent(new Event("input"));
      }, value);
      await frame.locator("#sharksOut").getByText(String(value), { exact: true }).waitFor();
      await page.clock.runFor(1000);
    };
    await open();
    await edit(45);
    if (kind === "deny") await alert.waitFor();
    if (kind === "withdrawn") await edit(60);
    await page.keyboard.press("Escape");
    await slider.waitFor({ state: "detached" });
    if (kind === "withdrawn") {
      await page.getByRole("button", { name: "Ask AI Tutor" }).dispatchEvent("click");
      await alert.waitFor();
      await page.evaluate(() => (window as unknown as Lab).resume());
      await page.clock.runFor(5000);
      assert.deepEqual(await page.evaluate(() => (window as unknown as Lab).writes), [45]);
      assert.equal(await page.locator("dialog iframe").count(), 0);
      return;
    }
    await open();
    assert.equal(await slider.inputValue(), "45");
    await edit(60);
    if (kind === "deny") await alert.getByRole("button").dispatchEvent("click");
    else await page.evaluate(() => (window as unknown as Lab).resume());
    await page.clock.runFor(2000);
    const saved = await page.evaluate(() => {
      const lab = window as unknown as Lab;
      return [lab.saved, lab.writes];
    });
    assert.deepEqual(saved, [60, [45, 60]]);
    assert.equal(await alert.count(), 0);
  });
});
