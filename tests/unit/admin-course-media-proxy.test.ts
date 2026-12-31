import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
import { isolate, SESSION_COOKIE } from "../io/harness";
import { adminAssetProxyUrl } from "../../lib/adminCourseAdapter";
import { locales } from "../../lib/i18n/config";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { resetAdminCourseMirrorForTests } from "../../services/adminCourseMirror";
import { AdminMediaError, proxyAdminCourseMedia } from "../../services/adminCourseMedia";

const ADMIN_ID = "4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b2";
const DETAIL = {
  id: ADMIN_ID,
  publishedVersionId: "fixture-v1",
  slug: "modeling-life",
  title: "Modeling life",
  category: "Science",
  defaultContentLanguage: "en-GB",
  sections: [
    {
      id: "all",
      title: "Lessons",
      lessons: [
        {
          id: "public-lesson",
          title: "Public",
          durationSeconds: 600,
          isPublic: true,
          contents: [
            { id: "c1", type: "video", mode: "lecture", url: `/api/portal/v1/media/${ADMIN_ID}/assets/asset-public`, nodes: [
              { id: "n1", title: "n1", type: "image", url: `/api/portal/v1/media/${ADMIN_ID}/assets/asset-node`, triggerTime: 0,
                thumbnail: `/api/portal/v1/media/${ADMIN_ID}/assets/asset-thumbnail` },
              { id: "n2", title: "n2", type: "image", url: `/api/portal/v1/media/${ADMIN_ID}/assets/asset-late`, triggerTime: 601,
                thumbnail: `/api/portal/v1/media/${ADMIN_ID}/assets/asset-late-thumbnail` },
            ] },
            { id: "text-1", type: "text", mode: "lecture", html: "<p>First point</p>", nodes: [] },
            { id: "text-2", type: "text", mode: "lecture", html: "<p>Second point</p>", nodes: [
              { id: "text-image", title: "Text image", type: "image", url: `/api/portal/v1/media/${ADMIN_ID}/assets/asset-locked-text`, triggerTime: 0 },
            ] },
          ],
          mediaByLanguage: {
            "zh-CN": { durationSeconds: 600, videoCutoffSeconds: 3, textCutoffCode: "T1", contents: [
              { id: "zh-video", type: "video", mode: "lecture", url: `/api/portal/v1/media/${ADMIN_ID}/assets/asset-zh`, nodes: [] },
            ] },
          },
        },
        {
          id: "private-lesson",
          title: "Private",
          durationSeconds: 600,
          isPublic: false,
          contents: [
            { id: "c2", type: "video", mode: "lecture", url: `/api/portal/v1/media/${ADMIN_ID}/assets/asset-private`, nodes: [] },
          ],
        },
      ],
    },
  ],
};

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; resetAdminCatalogueForTests(); resetAdminCourseMirrorForTests(); });

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

async function seedMirror(detail: unknown = DETAIL) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/portal/v1/media/")) throw new Error("media must not be fetched while seeding");
    if (url.includes("/api/portal/v1/courses?limit=")) return json({ success: true, data: [detail] });
    if (url.endsWith(`/api/portal/v1/courses/${ADMIN_ID}`)) return json({ success: true, data: detail });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const store = await import("../../services/productStore");
  await store.listPublishedCourses();
  await store.getProductCourse("modeling-life");
  return store;
}

function mediaFetch(handler: (url: string, init?: RequestInit) => Response, detail: unknown = DETAIL) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith(`/api/portal/v1/courses/${ADMIN_ID}`)) return json({ success: true, data: detail });
    if (!url.includes("/api/portal/v1/media/")) throw new Error(`unexpected fetch ${url}`);
    const parsed = new URL(url);
    const response = handler(url, init);
    if (response.ok || response.status === 416) {
      assert.equal(parsed.searchParams.get("publishedVersion"), DETAIL.publishedVersionId);
      response.headers.set("X-LG-Published-Version", DETAIL.publishedVersionId);
    }
    return response;
  }) as typeof fetch;
}

async function withAdminEnv(run: () => Promise<void>) {
  const { restore } = await isolate("lg-admin-media-");
  try {
    process.env.PORTAL_COURSE_SOURCE = "admin";
    process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
    process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
    process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "0";
    resetAdminCourseMirrorForTests();
    await run();
  } finally {
    await restore();
  }
}

test("cover is public and streams from Admin", async () => {
  await withAdminEnv(async () => {
    await seedMirror();
    let seenKey: string | null = null;
    mediaFetch((url, init) => {
      assert.equal(new URL(url).pathname, `/api/portal/v1/media/${ADMIN_ID}/cover`);
      seenKey = (init?.headers as Record<string, string>)["X-API-Key"] ?? null;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png", "content-length": "3" } });
    });

    const request = new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/cover`);
    const response = await proxyAdminCourseMedia(request, null, "cover", ADMIN_ID);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(seenKey, "service-token", "the service token stays server-side");
  });
});

test("a public-lesson asset is readable without purchase; a private asset is refused", async () => {
  await withAdminEnv(async () => {
    await seedMirror();
    mediaFetch(() => new Response(new Uint8Array([9]), { status: 200, headers: { "content-type": "video/mp4" } }));

    const publicRequest = new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/asset-public`);
    const publicResponse = await proxyAdminCourseMedia(publicRequest, null, "asset", ADMIN_ID, "asset-public");
    assert.equal(publicResponse.status, 200);

    const nodeRequest = new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/asset-node`);
    assert.equal((await proxyAdminCourseMedia(nodeRequest, null, "asset", ADMIN_ID, "asset-node")).status, 200, "nodes of the preview lesson are public too");
    assert.equal((await proxyAdminCourseMedia(nodeRequest, null, "asset", ADMIN_ID, "asset-thumbnail")).status, 200);
    await assert.rejects(proxyAdminCourseMedia(nodeRequest, null, "asset", ADMIN_ID, "asset-late-thumbnail"),
      error => error instanceof AdminMediaError && error.status === 403);

    await assert.rejects(proxyAdminCourseMedia(publicRequest, null, "asset", ADMIN_ID, "asset-locked-text"),
      error => error instanceof AdminMediaError && error.status === 403);
    const privateRequest = new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/asset-private`);
    await assert.rejects(
      proxyAdminCourseMedia(privateRequest, null, "asset", ADMIN_ID, "asset-private"),
      error => error instanceof AdminMediaError && error.status === 403,
    );
  });
});

test("preview media cannot be unlocked by comments or script references", async () => {
  await withAdminEnv(async () => {
    const asset = (id: string) => `/api/portal/v1/media/${ADMIN_ID}/assets/${id}`;
    const visible = '<span data-exhibit-card="visible">Watch</span>';
    const hidden = '<span data-exhibit-card="private">Hidden</span>';
    const detail = {
      ...DETAIL,
      sections: [{
        ...DETAIL.sections[0],
        lessons: [{
          ...DETAIL.sections[0].lessons[0],
          contents: [{
            id: "text-1", type: "text", mode: "lecture",
            html: visible + hidden,
            previewHtml: visible + `<!-- ${hidden} --><script>${hidden}</script>`,
            nodes: [
              { id: "visible", type: "video", title: "Public", url: asset("asset-visible"), triggerTime: 0 },
              { id: "private", type: "image", title: "Private", url: asset("asset-hidden"), triggerTime: 0 },
            ],
          }],
        }],
      }],
    };
    await seedMirror(detail);
    const fetched: string[] = [];
    mediaFetch(url => {
      fetched.push(url);
      return new Response(new Uint8Array([1]), { status: 200 });
    }, detail);
    const request = new Request("https://portal.test/media");
    assert.equal((await proxyAdminCourseMedia(request, null, "asset", ADMIN_ID, "asset-visible")).status, 200);
    await assert.rejects(
      proxyAdminCourseMedia(request, null, "asset", ADMIN_ID, "asset-hidden"),
      error => error instanceof AdminMediaError && error.status === 403,
    );
    assert.equal(fetched.length, 1, "the locked asset never reaches the upstream media endpoint");
  });
});

test("split text preview media is limited to its projected previewHtml contents", async () => {
  await withAdminEnv(async () => {
    const asset = (id: string) => `/api/portal/v1/media/${ADMIN_ID}/assets/${id}`;
    const text = (id: string, preview: boolean, assetId: string) => ({
      id, type: "text", mode: "lecture", title: id,
      html: `<span data-exhibit-card="${id}-node">Read</span><p>${preview ? "Public" : "Locked"}</p>`,
      previewHtml: preview ? `<span data-exhibit-card="${id}-node">Read</span><p>Public</p>` : "",
      nodes: [{ id: `${id}-node`, type: "image", title: id, url: asset(assetId), triggerTime: 0 }],
    });
    const detail = {
      ...DETAIL,
      sections: [{
        ...DETAIL.sections[0],
        lessons: [{
          ...DETAIL.sections[0].lessons[0],
          contents: [
            text("text-1", true, "asset-preview-1"),
            text("text-2", true, "asset-preview-2"),
            text("text-3", false, "asset-locked-3"),
          ],
          trial: { videoCutoffSeconds: 600, textCutoffLearningPointId: "lp-2", textCutoffCode: "T2" },
        }],
      }],
    };
    await seedMirror(detail);
    mediaFetch(() => new Response(new Uint8Array([1]), { status: 200 }), detail);
    const request = new Request("https://portal.test/media");
    assert.equal((await proxyAdminCourseMedia(request, null, "asset", ADMIN_ID, "asset-preview-1")).status, 200);
    assert.equal((await proxyAdminCourseMedia(request, null, "asset", ADMIN_ID, "asset-preview-2")).status, 200);
    await assert.rejects(
      proxyAdminCourseMedia(request, null, "asset", ADMIN_ID, "asset-locked-3"),
      error => error instanceof AdminMediaError && error.status === 403,
    );
  });
});

test("public media authorization follows the requested language variant only", async () => {
  await withAdminEnv(async () => {
    await seedMirror();
    mediaFetch(() => new Response(new Uint8Array([9]), { status: 200, headers: { "content-type": "video/mp4" } }));
    const zhRequest = new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/asset-zh?language=zh-CN`);
    assert.equal((await proxyAdminCourseMedia(zhRequest, null, "asset", ADMIN_ID, "asset-zh")).status, 200);
    const wrongLanguage = new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/asset-zh?language=en-GB`);
    await assert.rejects(
      proxyAdminCourseMedia(wrongLanguage, null, "asset", ADMIN_ID, "asset-zh"),
      error => error instanceof AdminMediaError && error.status === 403,
    );
  });
});

test("Range and 404/401 are passed through or classified", async () => {
  await withAdminEnv(async () => {
    await seedMirror();

    let forwardedRange: string | null = null;
    mediaFetch((_url, init) => {
      forwardedRange = (init?.headers as Record<string, string>).Range ?? null;
      return new Response(new Uint8Array([5]), { status: 206, headers: { "content-range": "bytes 0-0/100", "accept-ranges": "bytes", "content-type": "video/mp4" } });
    });
    const rangeRequest = new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/asset-public`, { headers: { range: "bytes=0-0" } });
    const ranged = await proxyAdminCourseMedia(rangeRequest, null, "asset", ADMIN_ID, "asset-public");
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get("content-range"), "bytes 0-0/100");
    assert.equal(forwardedRange, "bytes=0-0", "the Range header is forwarded to Admin");

    mediaFetch(() => new Response("{}", { status: 404 }));
    await assert.rejects(
      proxyAdminCourseMedia(new Request("https://portal.test/x"), null, "cover", ADMIN_ID),
      error => error instanceof AdminMediaError && error.status === 404,
    );

    mediaFetch(() => new Response("{}", { status: 401 }));
    await assert.rejects(
      proxyAdminCourseMedia(new Request("https://portal.test/x"), null, "cover", ADMIN_ID),
      error => error instanceof AdminMediaError && error.status === 502,
    );
  });
});

test("a slow video range can keep streaming after the response header deadline", async () => {
  await withAdminEnv(async () => {
    await seedMirror();
    globalThis.fetch = originalFetch;
    const server = createServer((req, res) => {
      if (req.url === `/api/portal/v1/courses/${ADMIN_ID}`) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: true, data: DETAIL }));
      }
      if (req.headers.range !== "bytes=0-3") return res.writeHead(400).end();
      res.writeHead(206, { "content-type": "video/mp4", "content-length": "4", "content-range": "bytes 0-3/10", "X-LG-Published-Version": DETAIL.publishedVersionId });
      res.write("ab");
      const timer = setTimeout(() => res.end("cd"), 650);
      res.once("close", () => clearTimeout(timer));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      process.env.ADMIN_PORTAL_BASE_URL = `http://127.0.0.1:${address.port}`;
      process.env.ADMIN_PORTAL_TIMEOUT_MS = "400";
      const request = new Request("https://portal.test/video", { headers: { range: "bytes=0-3" } });
      const response = await proxyAdminCourseMedia(request, null, "asset", ADMIN_ID, "asset-public");
      assert.equal(response.status, 206);
      assert.equal(await response.text(), "abcd");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

test("media headers still time out and cancelling playback aborts the open range", async () => {
  await withAdminEnv(async () => {
    await seedMirror();
    globalThis.fetch = originalFetch;
    const server = createServer((req, res) => {
      if (req.url === `/api/portal/v1/courses/${ADMIN_ID}`) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: true, data: DETAIL }));
      }
      if (req.headers.range) {
        res.writeHead(206, { "content-type": "video/mp4", "content-length": "4", "X-LG-Published-Version": DETAIL.publishedVersionId });
        res.write("ab");
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      process.env.ADMIN_PORTAL_BASE_URL = `http://127.0.0.1:${address.port}`;
      process.env.ADMIN_PORTAL_TIMEOUT_MS = "400";
      await assert.rejects(
        proxyAdminCourseMedia(new Request("https://portal.test/video"), null, "asset", ADMIN_ID, "asset-public"),
        error => error instanceof AdminMediaError && error.status === 502,
      );
      const controller = new AbortController();
      const request = new Request("https://portal.test/video", {
        signal: controller.signal, headers: { range: "bytes=0-3" },
      });
      const response = await proxyAdminCourseMedia(request, null, "asset", ADMIN_ID, "asset-public");
      const pending = response.text();
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

test("the proxy is disabled when the projection switch is off", async () => {
  await withAdminEnv(async () => {
    process.env.PORTAL_COURSE_SOURCE = "store";
    await assert.rejects(
      proxyAdminCourseMedia(new Request("https://portal.test/x"), null, "cover", ADMIN_ID),
      error => error instanceof AdminMediaError && error.status === 404,
    );
  });
});

async function currentPolicyFixture() {
  const store = await seedMirror();
  const { verifiedUser } = await import("./helpers/my-learning");
  const reader = await verifiedUser(store, "media-revalidation@example.test");
  const mirror = (await store.readProductData()).courses.find(course => course.adminCourseId === ADMIN_ID);
  assert.ok(mirror);
  const paths: string[] = [];
  const upstream = { detail: () => json({ success: true, data: DETAIL }) };
  globalThis.fetch = async (input, init) => {
    const { pathname, searchParams } = new URL(String(input));
    if (pathname === '/api/portal/v1/media/' + ADMIN_ID + '/cover') {
      paths.push(pathname);
      assert.equal(searchParams.get("publishedVersion"), DETAIL.publishedVersionId);
      assert.equal(searchParams.get("audience"), "enrolled");
      return new Response(init?.method === "HEAD" ? null : "cover", { headers: { "X-LG-Published-Version": DETAIL.publishedVersionId } });
    }
    paths.push(pathname);
    if (pathname === `/api/portal/v1/courses/${ADMIN_ID}`) return upstream.detail();
    if (pathname.startsWith(`/api/portal/v1/media/${ADMIN_ID}/assets/`)) return new Response("v", { status: 206, headers: { "X-LG-Published-Version": DETAIL.publishedVersionId } });
    throw new Error("unexpected request " + pathname);
  };
  const grant = async (scope: "course" | "category" | "everything", scopeId: string) => {
    await store.editProductData(data => {
      data.entitlements.push({ id: "media-" + scopeId, userId: reader.id, courseId: scope === "course" ? mirror.id : "*",
        scope, scopeId, state: "active", validTo: "2099-01-01T00:00:00Z", source: "purchase" });
    });
  };
  const read = (asset: string, anonymous = false) => proxyAdminCourseMedia(
    new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/${asset}`, { headers: { range: "bytes=0-0" } }),
    anonymous ? null : reader, "asset", ADMIN_ID, asset,
  );
  return { grant, read, paths, upstream, store, mirror, reader };
}

const mediaDenied = (status: number) => (error: unknown) => error instanceof AdminMediaError && error.status === status;

test("a Range on an unscanned page requires independent live authorization, including after withdrawal", async () => {
  await withAdminEnv(async () => {
    const { grant, store, mirror, read, paths, upstream } = await currentPolicyFixture();
    await grant("course", mirror.id);
    await store.editProductData(data => {
      data.courses.find(course => course.id === mirror.id)!.adminCatalogueUnavailable = true;
      data.adminCatalogueSnapshot = { revision: "interrupted", digest: "test", completeness: "partial", interruptedAfterId: "01" };
    });
    const detail = "/api/portal/v1/courses/" + ADMIN_ID;
    assert.equal((await read("asset-private")).status, 206);
    assert.deepEqual(paths.splice(0), [detail, "/api/portal/v1/media/" + ADMIN_ID + "/assets/asset-private"]);
    upstream.detail = () => new Response(null, { status: 503 });
    await assert.rejects(read("asset-private"), mediaDenied(502));
    upstream.detail = () => new Response(null, { status: 404 });
    await assert.rejects(read("asset-private"), mediaDenied(404));
    assert.deepEqual(paths, [detail, detail]);
  });
});

test("GET and HEAD for a later lesson survive incomplete translated mirror rows", async () => {
  await withAdminEnv(async () => {
    const { grant, store, mirror, reader } = await currentPolicyFixture();
    const route = await import("../../app/api/admin-course-media/[courseId]/assets/[assetId]/route");
    await grant("course", mirror.id);
    const { token } = await store.createSession(reader.id);
    const assetId = "asset-private";
    const calls: string[] = [];
    mediaFetch((url, init) => {
      calls.push(`${init?.method} ${new URL(url).pathname}`);
      assert.equal(new Headers(init?.headers).get("range"), "bytes=0-0");
      return new Response(init?.method === "HEAD" ? null : "v", { status: 206, headers: { "content-range": "bytes 0-0/20" } });
    });
    const cases = [
      null, {}, { contents: [null] }, { contents: [{ id: "text", type: "text", nodes: [null] }] },
      { contents: [], exploration: { readings: [] } },
      { contents: [], exploration: { exhibits: [null, {}] } },
      mirror.sections[0].lessons[0].mediaByLanguage!["zh-CN"],
    ];
    for (const variant of cases) {
      await store.editProductData(data => {
        const lesson = data.courses.find(course => course.id === mirror.id)!.sections[0].lessons[0];
        Object.assign(lesson.mediaByLanguage!, { "zh-CN": variant });
      });
      for (const method of ["GET", "HEAD"] as const) {
        const request = new Request(`https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/${assetId}?language=en-GB`, {
          method, headers: { cookie: `${SESSION_COOKIE}=${token}`, range: "bytes=0-0" },
        });
        const response = await route[method](request, { params: Promise.resolve({ courseId: ADMIN_ID, assetId }) });
        assert.equal(response.status, 206, `${method} with ${JSON.stringify(variant)}`);
        assert.equal(response.headers.get("content-range"), "bytes 0-0/20");
        assert.equal(await response.text(), method === "GET" ? "v" : "");
        assert.deepEqual(calls.splice(0), [`${method} /api/portal/v1/media/${ADMIN_ID}/assets/${assetId}`]);
      }
    }
  });
});

test("old default and localized Admin exhibit references still use the direct media path", async () => {
  await withAdminEnv(async () => {
    const { grant, store, mirror, read, paths } = await currentPolicyFixture();
    await grant("course", mirror.id);
    const asset = (id: string, language: string) =>
      adminAssetProxyUrl(ADMIN_ID, `/api/portal/v1/media/${ADMIN_ID}/assets/${id}`, language)!;
    await store.editProductData(data => {
      const lesson = data.courses.find(course => course.id === mirror.id)!.sections[0].lessons[0];
      lesson.mediaByLanguage = Object.fromEntries(locales.map(language => [language, {
        contents: [], durationSeconds: null,
        exploration: { readings: [], exhibits: [{
          lessonNumber: "01", thumbnail: asset("thumbnail-" + language, language),
          node: { id: "picture", title: "Picture", type: "image" as const, triggerTime: 0, url: asset("picture-" + language, language) },
        }] },
      }]));
    });
    for (const id of ["asset-node", "asset-thumbnail", ...locales.flatMap(language => ["picture-" + language, "thumbnail-" + language])]) {
      assert.equal((await read(id)).status, 206);
      assert.deepEqual(paths.splice(0), [`/api/portal/v1/media/${ADMIN_ID}/assets/${id}`]);
    }
  });
});

test("unusable mirror references require confirmation from live Admin detail", async () => {
  await withAdminEnv(async () => {
    const { grant, store, mirror, paths, read, upstream } = await currentPolicyFixture();
    await grant("course", mirror.id);
    const base = `/api/admin-course-media/${ADMIN_ID}/assets/`;
    await store.editProductData(data => {
      const course = data.courses.find(item => item.id === mirror.id)!;
      const lesson = course.sections[0].lessons[1];
      const video = lesson.contents![0];
      lesson.contents = [
        { ...video, active: false, url: base + "inactive" },
        { ...video, id: "foreign", url: "/api/admin-course-media/other/assets/foreign" },
        { ...video, id: "external", url: "https://example.test/assets/external" },
        { ...video, id: "incomplete", url: base + "invalid?other=1" },
        { ...video, id: "duplicate", url: base + "duplicate?language=en-GB&language=zh-CN" },
        { ...video, id: "unknown", url: base + "unknown?language=invalid" },
      ];
      // Only the live projection still contains the real private video.
      Object.assign(lesson, { mediaByLanguage: { "zh-CN": { contents: [],
        exploration: { exhibits: [{ node: {}, thumbnail: base + "orphan" }] } } } });
    });
    const detail = `/api/portal/v1/courses/${ADMIN_ID}`;
    for (const asset of ["inactive", "foreign", "external", "invalid", "duplicate", "unknown", "orphan"]) {
      await assert.rejects(read(asset), mediaDenied(404));
      assert.deepEqual(paths.splice(0), [detail]);
    }
    assert.equal((await read("asset-private")).status, 206);
    assert.deepEqual(paths.splice(0), [detail, `/api/portal/v1/media/${ADMIN_ID}/assets/asset-private`]);
    upstream.detail = () => new Response(null, { status: 503 });
    await assert.rejects(read("asset-private"), mediaDenied(502));
    assert.deepEqual(paths, [detail]);
  });
});

test("an old Range URL follows the live category, not the cached lesson or display fallback", async () => {
  await withAdminEnv(async () => {
    const { grant, read, paths, upstream, store } = await currentPolicyFixture();
    await grant("category", "Science");
    const before = (await store.readProductData()).adminCatalogueSnapshot;
    assert.equal((await read("asset-private")).status, 206);
    paths.length = 0;
    upstream.detail = () => json({ success: true, data: { ...DETAIL, category: "Society" } });
    await assert.rejects(read("asset-private"), mediaDenied(403));
    assert.deepEqual(paths, [`/api/portal/v1/courses/${ADMIN_ID}`]);
    await grant("category", "Society");
    assert.equal((await read("asset-private")).status, 206);
    await grant("category", "European Humanities");
    for (const category of ["unknown", null]) {
      upstream.detail = () => json({ success: true, data: { ...DETAIL, category } });
      await assert.rejects(read("asset-private"), mediaDenied(403));
    }
    assert.deepEqual((await store.readProductData()).adminCatalogueSnapshot, before);
    assert.equal(paths.filter(path => path.endsWith("/courses")).length, 0);
  });
});

test("turning preview off revokes old anonymous and signed-in video and exhibit URLs", async () => {
  await withAdminEnv(async () => {
    const { read, paths, upstream } = await currentPolicyFixture();
    for (const trial of [{ enabled: false, lessonIds: ["public-lesson"] }, { enabled: true, lessonIds: [] }]) {
      upstream.detail = () => json({ success: true, data: { ...DETAIL, trial } });
      await assert.rejects(read("asset-public", true), mediaDenied(403));
      await assert.rejects(read("asset-node"), mediaDenied(403));
    }
    upstream.detail = () => json({ success: true, data: { ...DETAIL, sections: [{ lessons: [{ ...DETAIL.sections[0].lessons[0], isPublic: false }] }] } });
    await assert.rejects(read("asset-public"), mediaDenied(403));
    assert.ok(paths.every(path => path === `/api/portal/v1/courses/${ADMIN_ID}`));
  });
});

test("stale media grants fail closed on missing, mismatched or unavailable live detail before any bytes", async () => {
  await withAdminEnv(async () => {
    const { grant, read, paths, upstream } = await currentPolicyFixture();
    await grant("category", "Science");
    for (const [response, status] of [
      [() => json({ success: true, data: { ...DETAIL, id: "another" } }), 502],
      [() => new Response(null, { status: 503 }), 502],
      [() => new Response(null, { status: 404 }), 404],
      [() => json({ success: true, data: { ...DETAIL, sections: [] } }), 404],
    ] as const) {
      upstream.detail = response;
      await assert.rejects(read("asset-private"), mediaDenied(status));
      await assert.rejects(read("asset-public", true), mediaDenied(status));
    }
    assert.ok(paths.every(path => path === `/api/portal/v1/courses/${ADMIN_ID}`));
  });
});

for (const scope of ["course", "everything"] as const) {
  test(`a valid ${scope} grant needs only the upstream media request, even alongside a category grant`, async () => {
    await withAdminEnv(async () => {
      const { grant, read, paths, mirror } = await currentPolicyFixture();
      await grant("category", "Science");
      await grant(scope, scope === "course" ? mirror.id : "*");
      assert.equal((await read("asset-private")).status, 206);
      assert.deepEqual(paths, [`/api/portal/v1/media/${ADMIN_ID}/assets/asset-private`]);
    });
  });
}

test("a direct preview can stream a newly published asset before the ordinary detail cache catches up", async () => {
  await withAdminEnv(async () => {
    const { read, paths, upstream } = await currentPolicyFixture();
    const updated = structuredClone(DETAIL);
    updated.sections[0].lessons[0].contents[0].url = `/api/portal/v1/media/${ADMIN_ID}/assets/replacement`;
    upstream.detail = () => json({ success: true, data: updated });
    assert.equal((await read("replacement")).status, 206);
    await assert.rejects(read("unrelated"), mediaDenied(404));
    await assert.rejects(read("asset-public"), mediaDenied(404));
    upstream.detail = () => json({ success: true, data: { ...updated, trial: { enabled: false, lessonIds: [] } } });
    await assert.rejects(read("replacement"), mediaDenied(403));
    assert.deepEqual(paths.filter(path => path.includes("/media/")), [`/api/portal/v1/media/${ADMIN_ID}/assets/replacement`]);
  });
});

test("a Hidden asset ignores the browser's audience and checks enrolled access", async () => {
  await withAdminEnv(async () => {
    const { grant, read, paths, upstream, store, mirror } = await currentPolicyFixture();
    await grant("category", "Science");
    await store.editProductData(data => {
      data.courses.find(course => course.id === mirror.id)!.adminHidden = true;
    });
    upstream.detail = () => json({ success: true, data: { ...DETAIL, liveStatus: "HIDDEN" } });
    await assert.rejects(read("asset-public"), mediaDenied(404));
    await assert.rejects(
      proxyAdminCourseMedia(new Request("https://portal.test/media?audience=enrolled"), null, "cover", ADMIN_ID),
      mediaDenied(404),
    );
    assert.deepEqual(paths, []);
    await grant("course", mirror.id);
    assert.equal((await read("asset-private")).status, 206);
    assert.deepEqual(paths, [`/api/portal/v1/courses/${ADMIN_ID}`, `/api/portal/v1/media/${ADMIN_ID}/assets/asset-private`]);
  });
});
test("a publication swap cannot reuse preview or category authorization for the same asset", async () => {
  await withAdminEnv(async () => {
    const version = "preview-v1";
    const v1 = { ...DETAIL, publishedVersionId: version };
    const store = await seedMirror(v1);
    const { verifiedUser } = await import("./helpers/my-learning");
    const viewer = await verifiedUser(store, "preview-version@example.test");
    await store.editProductData(data => {
      data.entitlements.push({ id: "science-grant", userId: viewer.id, courseId: "*", scope: "category",
        scopeId: "Science", state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z" });
    });
    for (const { user, asset } of [{ user: null, asset: "asset-public" }, { user: viewer, asset: "asset-private" }]) {
      const checked: (string | null)[] = [];
      globalThis.fetch = async input => {
        const url = new URL(String(input));
        if (url.pathname === `/api/portal/v1/courses/${ADMIN_ID}`) return json({ success: true, data: v1 });
        assert.equal(url.pathname, `/api/portal/v1/media/${ADMIN_ID}/assets/${asset}`);
        const requested = url.searchParams.get("publishedVersion");
        checked.push(requested);
        // The course is already on v2 when the media request reaches Admin.
        return requested === version ? new Response(null, { status: 412 }) : new Response("v2 bytes", { status: 206 });
      };
      const request = new Request(`https://portal.test/media?publishedVersion=client-version`, {
        headers: { Range: "bytes=0-7", "X-LG-Published-Version": "client-version" },
      });
      await assert.rejects(proxyAdminCourseMedia(request, user, "asset", ADMIN_ID, asset), mediaDenied(404));
      assert.deepEqual(checked, [version]);
    }
  });
});

test("versioned media requires Admin acknowledgement before forwarding any body", async () => {
  await withAdminEnv(async () => {
    const detail = { ...DETAIL, publishedVersionId: "v1" };
    await seedMirror(detail);
    for (const confirmation of [null, "v2"]) {
      let cancelled = false;
      globalThis.fetch = async input => {
        const url = new URL(String(input));
        if (url.pathname.endsWith(`/courses/${ADMIN_ID}`)) return json({ success: true, data: detail });
        return new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
          status: 206, headers: confirmation ? { "X-LG-Published-Version": confirmation } : {},
        });
      };
      await assert.rejects(proxyAdminCourseMedia(new Request("https://portal.test/media"), null,
        "asset", ADMIN_ID, "asset-public"), mediaDenied(502));
      assert.equal(cancelled, true);
    }
  });
});

test("stale mirror media retries once against the current detail and keeps range headers", async () => {
  await withAdminEnv(async () => {
    const { grant, mirror, reader } = await currentPolicyFixture();
    await grant("course", mirror.id);
    const current = "fixture-v2";
    const paths: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === `/api/portal/v1/courses/${ADMIN_ID}`) {
        paths.push("detail");
        return json({ success: true, data: { ...DETAIL, publishedVersionId: current } });
      }
      const version = url.searchParams.get("publishedVersion");
      paths.push(String(version));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("Range"), "bytes=0-0");
      assert.equal(headers.get("If-Range"), '"original"');
      if (version === DETAIL.publishedVersionId) return new Response(null, { status: 412 });
      assert.equal(version, current);
      return new Response(null, { status: 416, headers: {
        "Content-Range": "bytes */1", "X-LG-Published-Version": current,
      } });
    };
    for (const kind of ["asset", "cover"] as const) {
      const request = new Request("https://portal.test/media", { headers: { Range: "bytes=0-0", "If-Range": '"original"' } });
      const result = await proxyAdminCourseMedia(request, reader, kind, ADMIN_ID, "asset-private");
      assert.equal(result.status, 416);
      assert.equal(result.headers.get("Content-Range"), "bytes */1");
      assert.equal(result.headers.get("X-LG-Published-Version"), null);
      assert.deepEqual(paths.splice(0), [DETAIL.publishedVersionId, "detail", current]);
    }
  });
});

test("an older mirror can pick up the version from Admin and a missing live version fails closed", async () => {
  await withAdminEnv(async () => {
    const unversioned = { ...DETAIL, publishedVersionId: undefined };
    await seedMirror(unversioned);
    mediaFetch(() => new Response("cover"));
    const request = new Request("https://portal.test/media");
    assert.equal(await (await proxyAdminCourseMedia(request, null, "cover", ADMIN_ID)).text(), "cover");
    globalThis.fetch = async input => {
      assert.equal(new URL(String(input)).pathname, `/api/portal/v1/courses/${ADMIN_ID}`);
      return json({ success: true, data: unversioned });
    };
    await assert.rejects(proxyAdminCourseMedia(request, null, "cover", ADMIN_ID), mediaDenied(502));
  });
});

test("hidden covers require current enrolment even when an older category still matches the mirror", async () => {
  await withAdminEnv(async () => {
    const { grant, reader, mirror, paths, store, upstream } = await currentPolicyFixture();
    const cover = (method = "GET") => proxyAdminCourseMedia(
      new Request("https://portal.test/cover", { method }), reader, "cover", ADMIN_ID,
    );
    await grant("category", "Science");
    await store.editProductData(data => {
      data.courses.find(course => course.id === mirror.id)!.adminHidden = true;
      data.studyEvents.push({ id: "history", courseId: mirror.id, userId: reader.id, lessonId: "private-lesson",
        event: "open", seconds: 1, createdAt: "2025-01-01T00:00:00Z", clientEventId: "history", accessContext: "entitled" });
    });
    const detail = (category: string) => json({ success: true, data: { ...DETAIL, liveStatus: "HIDDEN", category } });
    upstream.detail = () => detail("Science");
    assert.equal(await (await cover()).text(), "cover");
    paths.length = 0;
    upstream.detail = () => detail("Society");
    for (const method of ["GET", "HEAD"]) await assert.rejects(cover(method), mediaDenied(404));
    upstream.detail = () => new Response(null, { status: 503 });
    await assert.rejects(cover(), mediaDenied(502));
    assert.ok(!paths.some(path => path.includes("/media/")));
    await grant("course", mirror.id);
    assert.equal(await (await cover()).text(), "cover");
    assert.equal((await cover("HEAD")).body, null);
  });
});

test("an abandoned Admin preview does not open the upstream body after detail lookup", async () => {
  await withAdminEnv(async () => {
    await seedMirror();
    const stopped = new AbortController();
    let detailReads = 0;
    let mediaReads = 0;
    globalThis.fetch = async input => {
      const path = new URL(String(input)).pathname;
      if (path === `/api/portal/v1/courses/${ADMIN_ID}`) {
        detailReads++;
        stopped.abort();
        return json({ success: true, data: DETAIL });
      }
      assert.equal(path, `/api/portal/v1/media/${ADMIN_ID}/assets/asset-public`);
      mediaReads++;
      return new Response("should not open");
    };
    const url = `https://portal.test/api/admin-course-media/${ADMIN_ID}/assets/asset-public`;
    await assert.rejects(proxyAdminCourseMedia(new Request(url, { signal: stopped.signal }), null,
      "asset", ADMIN_ID, "asset-public"), { status: 502 });
    assert.deepEqual({ detailReads, mediaReads }, { detailReads: 1, mediaReads: 0 });
  });
});
