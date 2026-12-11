import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium, type Page } from "playwright";

test("the player preserves the browser's stream and the user's play request through temporary failures", { timeout: 100000 }, async t => {
  const bytes = await readFile("tests/fixtures/media/flower.webm");
  const corruptMp4 = Buffer.alloc(512, 0x65);
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {VideoPlayer} from "./components/video-player/VideoPlayer";
      createRoot(document.querySelector("main")).render(<VideoPlayer src={location.pathname + (location.pathname === "/corrupt" ? ".mp4" : ".webm")} muted/>);
    ` },
    bundle: true, write: false, outfile: "player.js", platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  type Gate = { failure?: number; mode: "held" | "open" | "error"; requests: Array<{ start: number; code: number }>; pending: Map<ServerResponse, () => void> };
  const makeGate = (): Gate => ({ mode: "held", requests: [], pending: new Map() });
  const gates = new Map(["/first", "/mid", "/paused", "/offline", "/unavailable", "/forbidden", "/missing", "/corrupt"].map(path => [path, makeGate()]));
  gates.get("/corrupt")!.mode = "open";
  gates.get("/unavailable")!.mode = "error";
  gates.set("/forbidden", { ...makeGate(), mode: "error", failure: 403 });
  gates.set("/missing", { ...makeGate(), mode: "error", failure: 404 });
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    const name = path.replace(/\.(?:webm|mp4)$/, "");
    const gate = gates.get(name);
    if (!gate || path === name) return res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><main></main>");
    const mp4 = path.endsWith(".mp4");
    const payload = mp4 ? corruptMp4 : bytes;
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] || 0), end = range?.[2] ? Number(range[2]) : payload.length - 1;
    if (gate.mode === "error") {
      const failure = gate.failure ?? 503;
      gate.requests.push({ start, code: failure });
      return res.writeHead(failure, { "Cache-Control": "no-store" }).end();
    }
    gate.requests.push({ start, code: range ? 206 : 200 });
    res.writeHead(range ? 206 : 200, {
      "Content-Type": mp4 ? "video/mp4" : "video/webm", "Accept-Ranges": "bytes", "Cache-Control": "no-store",
      "Content-Length": end - start + 1,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${payload.length}` } : {}),
    });
    const cutoff = name === "/first" ? 0 : payload.length >> 1;
    if (gate.mode === "open" || (cutoff && start >= cutoff)) return res.end(payload.subarray(start, end + 1));
    const split = Math.max(start, Math.min(cutoff, end + 1));
    res.flushHeaders();
    res.write(payload.subarray(start, split));
    gate.pending.set(res, () => res.end(payload.subarray(split, end + 1)));
    res.on("close", () => gate.pending.delete(res));
  });
  const browser = await chromium.launch();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const open = async (name: string) => {
      const page = await browser.newPage();
      page.setDefaultTimeout(7000);
      await page.goto(`http://127.0.0.1:${address.port}${name}`);
      await page.addScriptTag({ content: "window.__name=value=>value" });
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css"))!.text });
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text });
      await page.getByRole("button", { name: "Play", exact: true }).click();
      return page;
    };
    const waitForPicture = (page: Page, after: number) => page.waitForFunction(position => {
      const media = document.querySelector<HTMLVideoElement>("video")!;
      return !media.paused && media.currentTime > position + .3 && media.getVideoPlaybackQuality().totalVideoFrames > 0;
    }, after, { timeout: 14000 });
    const readPosition = (page: Page) => page.locator("video").evaluate(node => (node as HTMLVideoElement).currentTime);
    const allowData = (gate: Gate) => {
      gate.mode = "open";
      for (const deliver of gate.pending.values()) deliver();
    };
    const stillWaiting = (page: Page) => page.locator("video[aria-busy=true]").waitFor();

    await t.test("HTTP 206 with an unreadable MP4 ends buffering and returns the Play control", async () => {
      const gate = gates.get("/corrupt")!;
      const page = await open("/corrupt");
      try {
        const video = page.locator("video");
        await page.waitForFunction(() => document.querySelector("video")?.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED);
        const requests = gate.requests.length;
        await page.getByRole("button", { name: "Play", exact: true }).waitFor({ timeout: 3500 });
        assert.notEqual(await video.getAttribute("aria-busy"), "true");
        assert.equal(await video.evaluate(node => (node as HTMLVideoElement).currentTime), 0);
        assert.ok(gate.requests.some(request => request.code === 206));
        await page.waitForTimeout(650);
        assert.equal(gate.requests.length, requests, "an unreadable file does not auto-reload");
      } finally { await page.close(); }
    });

    await t.test("HTTP 503 before the first frame automatically recovers from a generic source error", async () => {
      const gate = gates.get("/unavailable")!;
      const page = await open("/unavailable");
      try {
        await page.waitForFunction(() => document.querySelector("video")?.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED);
        await stillWaiting(page);
        assert.ok(gate.requests.some(request => request.code === 503));
        allowData(gate);
        await waitForPicture(page, 0);
        await page.locator("video[aria-busy=true]").waitFor({ state: "hidden" });
      } finally { await page.close(); }
    });

    for (const [path, status] of [["/forbidden", 403], ["/missing", 404]] as const) {
      await t.test(`HTTP ${status} ends buffering and leaves an explicit Play control`, async () => {
        const gate = gates.get(path)!;
        const page = await open(path);
        try {
          await page.waitForFunction(() => document.querySelector("video")?.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED);
          await page.getByRole("button", { name: "Play", exact: true }).waitFor({ timeout: 3500 });
          assert.notEqual(await page.locator("video").getAttribute("aria-busy"), "true");
          assert.ok(gate.requests.some(request => request.code === status));
          const requests = gate.requests.length;
          await page.waitForTimeout(650);
          assert.equal(gate.requests.length, requests, "a denied or missing resource does not auto-reload");
        } finally { await page.close(); }
      });
    }

    await t.test("a first frame delayed 31 seconds arrives over the original request and starts automatically", async () => {
      const gate = gates.get("/first")!;
      const page = await open("/first");
      try {
        await stillWaiting(page);
        const original = [...gate.pending.keys()][0];
        assert.ok(original);
        const started = gate.requests.length;
        await page.waitForTimeout(31000);
        assert.equal(gate.pending.has(original), true, "the original media request remains attached");
        assert.equal(gate.requests.length, started, "no speculative requests during native buffering");
        await stillWaiting(page);
        allowData(gate);
        await waitForPicture(page, 0);
        await page.locator("video[aria-busy=true]").waitFor({ state: "hidden" });
      } finally { await page.close(); }
    });

    await t.test("the browser resumes a long mid-stream wait over the same response without another Play", async () => {
      const gate = gates.get("/mid")!;
      const page = await open("/mid");
      try {
        await waitForPicture(page, 0);
        await stillWaiting(page);
        const stoppedAt = await readPosition(page);
        const original = [...gate.pending.keys()][0];
        const starts = gate.requests.filter(request => request.start === 0).length;
        await page.waitForTimeout(11000);
        assert.ok(original && gate.pending.has(original));
        assert.equal(gate.requests.filter(request => request.start === 0).length, starts);
        allowData(gate);
        await waitForPicture(page, stoppedAt);
      } finally { await page.close(); }
    });

    await t.test("a dropped socket and upstream 503 recover automatically at the interrupted playhead", async () => {
      const gate = gates.get("/offline")!;
      const page = await open("/offline");
      try {
        await waitForPicture(page, 0);
        const interruptedAt = await readPosition(page);
        await page.locator("video").evaluate(node => {
          const clip = node as HTMLVideoElement;
          clip.addEventListener("playing", () => {
            clip.dataset.resumptions = (clip.dataset.resumptions || "") + "," + clip.currentTime;
          });
        });
        gate.mode = "error";
        for (const response of gate.pending.keys()) response.destroy();
        await page.waitForFunction(() => Boolean(document.querySelector("video")?.error));
        await stillWaiting(page);
        await page.waitForTimeout(11000);
        assert.ok(gate.requests.some(request => request.code === 503));
        assert.ok(gate.requests.filter(request => request.code === 503).length <= 9, JSON.stringify(gate.requests));
        allowData(gate);
        await waitForPicture(page, interruptedAt);
        await page.locator("video[aria-busy=true]").waitFor({ state: "hidden" });
        const resumed = (await page.locator("video").getAttribute("data-resumptions") || "").split(",").slice(1).map(Number);
        assert.ok(resumed.length > 0 && resumed[0] >= interruptedAt - .1, JSON.stringify({interruptedAt, resumed}));
      } finally { await page.close(); }
    });

    await t.test("explicit Pause while buffering prevents automatic playback once bytes arrive", async () => {
      const gate = gates.get("/paused")!;
      const page = await open("/paused");
      try {
        await waitForPicture(page, 0);
        await stillWaiting(page);
        await page.getByRole("button", { name: "Pause", exact: true }).click();
        const stoppedAt = await readPosition(page);
        allowData(gate);
        await page.waitForFunction(() => document.querySelector("video")!.readyState >= 3);
        await page.waitForTimeout(500);
        assert.equal(await readPosition(page), stoppedAt);
        assert.equal(await page.locator("video").evaluate(node => (node as HTMLVideoElement).paused), true);
        assert.equal(await page.locator("video[aria-busy=true]").count(), 0);
        await page.getByRole("button", { name: "Play", exact: true }).click();
        await waitForPicture(page, stoppedAt);
      } finally { await page.close(); }
    });
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});
