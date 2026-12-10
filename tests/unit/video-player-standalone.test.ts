import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("a plain page controls and recovers real video through the public player", { timeout: 65000 }, async t => {
  const bytes = await readFile("tests/fixtures/media/flower.webm");
  const requests: string[] = [];
  let unblock: (() => void) | undefined;
  let closeUnmount!: () => void;
  const unmountSocketClosed = new Promise<void>(resolve => { closeUnmount = resolve; });
  const originalResponses = new Set<ServerResponse>();
  let oldSourceOffline = false;
  const server = createServer((req, res) => {
    const url = req.url || "/";
    if (!url.includes(".webm")) return res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><main></main>");
    requests.push(url);
    if (oldSourceOffline && url === "/clip.webm?token=first") return res.writeHead(502).end();
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] || 0);
    const end = range?.[2] ? Number(range[2]) : bytes.length - 1;
    res.writeHead(range ? 206 : 200, {
      "Content-Type": "video/webm", "Accept-Ranges": "bytes", "Cache-Control": "no-store",
      "Content-Length": end - start + 1,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {}),
    });
    if (url === "/clip.webm?token=first" && start < (bytes.length >> 1)) {
      res.write(bytes.subarray(start, Math.max(start, Math.min(end + 1, bytes.length >> 1))));
      originalResponses.add(res);
      res.on("close", () => originalResponses.delete(res));
      return;
    }
    if (url === "/pending.webm" || url === "/unmount.webm") {
      if (url === "/unmount.webm") res.once("close", closeUnmount);
      res.flushHeaders();
      unblock = () => res.end(bytes.subarray(start, end + 1));
      return;
    }
    res.end(bytes.subarray(start, end + 1));
  });
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React, {useRef, useState} from "react";
      import {createRoot} from "react-dom/client";
      import {VideoPlayer} from "./components/video-player/VideoPlayer";
      function Page() {
        const [source, setSource] = useState({src:"/clip.webm?token=first", sourceKey:"clip"});
        const player = useRef(null);
        const [peer, setPeer] = useState(false);
        window.setSource = setSource;
        window.setPeer = setPeer;
        window.operations ||= [];
        window.seek = seconds => player.current.seek(seconds);
        return <>
          <section id="primary">{source && <VideoPlayer {...source} ref={player} onTimeUpdate={event => window.operations.push(event.currentTarget.currentTime)}/>}</section>
          {peer && <section id="peer"><VideoPlayer src="/peer.webm" loop muted/></section>}
        </>;
      }
      createRoot(document.querySelector("main")).render(<Page/>);
    ` },
    bundle: true, write: false, outfile: "player.js", platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.addScriptTag({ content: "window.__name=value=>value" });
    const stylesheet = bundle.outputFiles.find(output => output.path.endsWith(".css"));
    if (stylesheet) await page.addStyleTag({ content: stylesheet.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(output => output.path.endsWith(".js"))!.text });
    const video = page.locator("#primary video");
    const progress = () => video.evaluate(node => (node as HTMLVideoElement).currentTime);
    const setSource = (source: { src: string; sourceKey?: string } | null) => page.evaluate(value => {
      (window as unknown as { setSource: (source: typeof value) => void }).setSource(value);
    }, source);

    await t.test("mid-stream stall reloads the refreshed URL while keeping the video and playhead", async () => {
      const firstMedia = await video.elementHandle();
      await video.evaluate(node => { (node as HTMLVideoElement).muted = true; });
      await page.getByRole("button", { name: "Play", exact: true }).click();
      await page.waitForFunction(() => {
        const clip = document.querySelector("video")!;
        return clip.currentTime > 0.5 && !clip.paused;
      });
      await setSource({ src: "/clip.webm?token=fresh", sourceKey: "clip" });
      await page.locator("video[aria-busy=true]").waitFor({ timeout: 4500 });
      assert.equal(await firstMedia?.evaluate(media => media === document.querySelector("video")), true);
      assert.ok(requests.every(url => !url.includes("token=fresh")), "a new signature alone does not reload the video");
      const interruptedAt = await progress();
      oldSourceOffline = true;
      assert.ok(originalResponses.size > 0);
      for (const response of originalResponses) response.destroy();
      await page.waitForFunction(position => {
        const clip = document.querySelector("video")!;
        return clip.currentSrc.endsWith("token=fresh") && clip.currentTime > position + 0.3 && clip.getVideoPlaybackQuality().totalVideoFrames > 0;
      }, interruptedAt, { timeout: 10000 });
      await page.locator("video[aria-busy=true]").waitFor({ state: "hidden" });
      assert.ok(requests.includes("/clip.webm?token=fresh"));
    });

    await t.test("pause cancels pending playback and a late event on the old video cannot start its replacement", async () => {
      await setSource({ src: "/pending.webm" });
      await page.waitForFunction(() => document.querySelector("video")?.getAttribute("src") === "/pending.webm");
      const oldMedia = await video.elementHandle();
      await page.getByRole("button", { name: "Play", exact: true }).click();
      await page.locator("video[aria-busy=true]").waitFor();
      await page.getByRole("button", { name: "Pause", exact: true }).click();
      await page.locator("video[aria-busy=true]").waitFor({ state: "hidden" });
      unblock?.();
      await page.waitForFunction(() => document.querySelector("video")!.readyState >= 2);
      assert.equal(await progress(), 0);
      assert.equal(await video.evaluate(node => (node as HTMLVideoElement).paused), true);
      await setSource({ src: "/replacement.webm" });
      await page.waitForFunction(() => document.querySelector("video")?.getAttribute("src") === "/replacement.webm");
      await oldMedia?.evaluate(node => {
        for (const event of ["playing", "timeupdate", "ended", "error"]) node.dispatchEvent(new Event(event));
      });
      assert.equal(await progress(), 0);
      assert.equal(await video.evaluate(node => (node as HTMLVideoElement).paused), true);
      await page.getByRole("button", { name: "Play", exact: true }).click();
      await page.waitForFunction(() => document.querySelector("video")!.currentTime > .4);
      await page.waitForFunction(() => document.querySelector("video")!.readyState === 4);
      const requestsAfterPlayback = requests.filter(url => url === "/replacement.webm").length;
      await page.evaluate(() => (window as unknown as { seek: (second: number) => void }).seek(1.5));
      await page.waitForFunction(() => document.querySelector("video")!.currentTime > 1.6);
      assert.equal(requests.filter(url => url === "/replacement.webm").length, requestsAfterPlayback);
    });

    await t.test("another player keeps advancing while the buffering player unmounts", async () => {
      await page.evaluate(() => (window as unknown as { setPeer: (active: boolean) => void }).setPeer(true));
      const peer = page.locator("#peer");
      await peer.getByRole("button", { name: "Play", exact: true }).click();
      await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("#peer video")!.currentTime > .15);
      const peerPosition = await peer.locator("video").evaluate(node => (node as HTMLVideoElement).currentTime);
      await setSource({ src: "/unmount.webm" });
      await page.waitForFunction(() => document.querySelector("video")?.getAttribute("src") === "/unmount.webm");
      await page.locator("#primary").getByRole("button", { name: "Play", exact: true }).click();
      await page.locator("#primary video[aria-busy=true]").waitFor();
      const previous = requests.filter(url => url === "/unmount.webm").length;
      await page.clock.install();
      await setSource(null);
      await video.waitFor({ state: "detached" });
      await unmountSocketClosed;
      await page.clock.fastForward(11000);
      assert.equal(requests.filter(url => url === "/unmount.webm").length, previous);
      await page.waitForFunction(position => {
        const peerVideo = document.querySelector<HTMLVideoElement>("#peer video")!;
        return peerVideo.currentTime > position + .3 && !peerVideo.paused;
      }, peerPosition);
      assert.equal(await peer.locator("video[aria-busy=true]").count(), 0);
    });
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});
