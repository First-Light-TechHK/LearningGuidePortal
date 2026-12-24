import assert from "node:assert/strict";
import {test} from "node:test";
import {build} from "esbuild";
import {chromium} from "playwright";
import {readFile, mkdir, writeFile} from "node:fs/promises";

test("isolated inline exhibit links preserve reading position and scope", async () => {
  const nextStubs: Record<string, string> = {
    "next/navigation": `export function useRouter() {
      return { refresh() {}, push(href) { window.destination = href; } };
    }`,
    "next/link": `import React from "react";
      export default function Link({ prefetch, ...props }) { return <a {...props} />; }`,
    "next/dynamic": `import React from "react";
      export default function dynamic(factory) {
        const Component = React.lazy(() => factory().then(defaultExport => ({ default: defaultExport })));
        return props => <React.Suspense fallback={null}><Component {...props} /></React.Suspense>;
      }`,
    "next/image": `import React from "react";
      export default function Image({ fill, unoptimized, ...props }) {
        return <img {...props} style={{ ...(fill ? { position: "absolute", inset: 0 } : {}), ...props.style }} />;
      }`,
  };
  const bundle = await build({
    stdin: {
      contents: `import React from "react";
        import { createRoot } from "react-dom/client";
        import { flushSync } from "react-dom";
        import { TextExhibitContent } from "./components/portal/TextExhibitContent";
        const root = createRoot(document.getElementById("root"));
        window.mount = props => flushSync(() => root.render(<TextExhibitContent {...props} />));`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    outfile: "exhibit.js",
    platform: "browser",
    external: ["/portal/*"],
    jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "next-stubs",
      setup(builder) {
        builder.onResolve({ filter: /^next\/(image|dynamic|link|navigation)$/ }, args => ({
          path: args.path, namespace: "next-stub",
        }));
        builder.onLoad({ filter: /.*/, namespace: "next-stub" }, args => ({
          resolveDir: process.cwd(), loader: "tsx", contents: nextStubs[args.path],
        }));
        builder.onResolve({ filter: /CoursePdfPreview$/ }, args => ({
          path: args.path, namespace: "pdf-stub",
        }));
        builder.onLoad({ filter: /.*/, namespace: "pdf-stub" }, () => ({
          contents: "export const CoursePdfPreview = () => null",
        }));
      },
    }],
  });
  const browser = await chromium.launch();
  await mkdir("test-results/inline-exhibit", {recursive:true});
  const log: string[] = [];
  try {
    const page = await browser.newPage({viewport:{width:900,height:650}});
    const hand = await readFile("public/portal/course-detail/hand-tap.svg");
    const diagram = await readFile("public/courses/modeling-life/lesson1-exhibit-1.png");
    let releaseImage!: () => void;
    const pendingImage = new Promise<void>(resolve => { releaseImage = resolve; });
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/slow.png") return pendingImage.then(() => route.fulfill({contentType:"image/png", body:diagram}));
      if (path === "/failed.png") return route.fulfill({status:404});
      if (path === "/portal/course-detail/hand-tap.svg") return route.fulfill({contentType:"image/svg+xml", body:hand});
      if (path === "/diagram.png") return route.fulfill({contentType:"image/png", body:diagram});
      if (new URL(route.request().url()).pathname.endsWith(".png")) return route.fulfill({
        contentType:"image/png", body:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR6kAAAAASUVORK5CYII=","base64")
      });
      return route.fulfill({contentType:"text/html",body:'<div id="root"></div>'});
    });
    await page.goto("http://inline-exhibit.test");
    await page.addStyleTag({content:await readFile("app/portal-design.css","utf8")});
    await page.addStyleTag({content:await readFile("components/portal/lesson-authoring.css","utf8")});
    await page.addStyleTag({content:bundle.outputFiles.find(file=>file.path.endsWith("css"))!.text});
    await page.addScriptTag({content:bundle.outputFiles.find(file=>file.path.endsWith("js"))!.text});
    const nodes = [{id:"node-1",title:"Diagram",type:"image",url:"/diagram.png",triggerTime:0}];
    const comparisonStyle = await page.addStyleTag({content:".la-prose p { margin: 8px 0; } .la-prose img { max-width: 420px; }"});
    await page.evaluate(p => (window as unknown as {mount:(p:unknown)=>void}).mount(p), {
      locale:"zh-CN", exhibitMode:"authored", nodes,
      html:'<p>延迟加载</p><p><img src="/slow.png" data-exhibit-card="node-1"></p><p>加载失败</p><p><img src="/failed.png" data-exhibit-card="node-1"></p><p>正常加载</p><p><img src="/diagram.png" data-exhibit-card="node-1"></p>'
    });
    const slow = page.locator('.lesson-exhibit-image:has(img[src="/slow.png"])');
    const failed = page.locator('.lesson-exhibit-image:has(img[src="/failed.png"])');
    await page.locator('.lesson-exhibit-image:has(img[src="/diagram.png"]) .lesson-exhibit-badge').waitFor();
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>('img[src="/failed.png"]')?.complete);
    assert.equal(await slow.locator("img").evaluate(img => (img as HTMLImageElement).complete), false);
    assert.equal(await slow.locator(".lesson-exhibit-badge").count(), 0);
    assert.equal(await failed.locator(".lesson-exhibit-badge").count(), 0);
    await page.screenshot({path:"test-results/inline-exhibit/pending.png"});
    releaseImage();
    await slow.locator(".lesson-exhibit-badge").waitFor();
    assert.equal(await slow.locator(".lesson-exhibit-badge").textContent(), "探索更多");
    await page.screenshot({path:"test-results/inline-exhibit/loaded.png"});
    await comparisonStyle.evaluate(style => { style.parentNode?.removeChild(style); });
    const mount = async (locale: string) => page.evaluate(p => (window as unknown as {mount:(p:unknown)=>void}).mount(p), {
      locale, exhibitMode:"authored", nodes,
      html:'<p>Introduction</p>'.repeat(35)+'<p><a href="https://outside.test/article"><span data-exhibit-card="node-1">'+(locale==="zh-CN"?"图文":"Read diagram")+'</span></a> <img alt="Picture" width="480" src="/diagram.png" data-exhibit-card="node-1"> <img alt="Ordinary" src="/ordinary.png"> <span data-exhibit-card="missing">Missing</span></p><div data-exhibit-card="node-1"></div>'
    });
    for (const locale of ["en-GB","zh-CN"]) {
      await mount(locale);
      const text = page.getByRole("button",{name:locale==="zh-CN"?"图文":"Read diagram"});
      await text.scrollIntoViewIfNeeded();
      const before = await page.evaluate(()=>window.scrollY);
      await text.click();
      await page.getByRole("dialog").waitFor();
      assert.equal(page.url(), "http://inline-exhibit.test/", "linked text must not navigate to its enclosing URL");
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("dialog").count(),0);
      const after = await page.evaluate(()=>window.scrollY);
      assert.ok(Math.abs(after-before)<5, `scroll changed ${before} to ${after}`);
      log.push(locale+" text opens and closes at original scroll position");
      const image = page.getByRole("button",{name:/Picture/});
      const badge = page.locator(".lesson-exhibit-badge");
      await badge.waitFor();
      assert.equal(await badge.count(), 1);
      assert.equal(await badge.textContent(), locale === "zh-CN" ? "探索更多" : "Explore more");
      const style = await badge.evaluate(el => {
        const css = getComputedStyle(el);
        return { radius: css.borderRadius, shadow: css.boxShadow, icon: getComputedStyle(el, "::before").backgroundImage };
      });
      assert.equal(style.radius, "999px");
      assert.notEqual(style.shadow, "none");
      assert.match(style.icon, /hand-tap\.svg/);
      await page.locator(".lesson-exhibit-image").screenshot({path:`test-results/inline-exhibit/${locale}.png`});
      await image.click({position:{x:10,y:10}});
      await page.getByRole("dialog").waitFor();
      await page.keyboard.press("Escape");
      const box = await badge.boundingBox();
      assert.ok(box);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.getByRole("dialog").waitFor();
      await page.getByRole("dialog").getByRole("button",{name:locale==="zh-CN"?"关闭":"Close"}).click();
      assert.equal(await page.getByRole("dialog").count(),0);
      assert.equal(await page.getByRole("img",{name:"Ordinary"}).getAttribute("role"),null);
      assert.equal(await page.getByText("Missing").getAttribute("role"),null);
      assert.equal(await page.getByRole("button",{name:"Diagram",exact:true}).count(),1);
      log.push(locale+" image, plain image, missing link and legacy marker checked");
    }
  } finally {
    await writeFile("test-results/inline-exhibit/interaction.log",log.join("\n"));
    await browser.close();
  }
});
