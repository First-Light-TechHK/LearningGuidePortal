import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  AdminCatalogueError,
  adminCatalogueConfig,
  getCourse,
  getDiscoveryBanner,
  getHomeBanners,
  getPopularCourseIds,
  listCourses,
  readCatalogueSnapshot,
  resetAdminCatalogueForTests,
} from "../../services/adminCatalogue";

const controlledKeys = ["PORTAL_COURSE_SOURCE", "ADMIN_PORTAL_BASE_URL", "ADMIN_PORTAL_API_TOKEN", "ADMIN_PORTAL_TIMEOUT_MS"] as const;
const saved = Object.fromEntries(controlledKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

function enableProjection() {
  process.env.PORTAL_COURSE_SOURCE = "admin";
  process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test/";
  process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function isKind(error: unknown, kind: AdminCatalogueError["kind"]) {
  return error instanceof AdminCatalogueError && error.kind === kind;
}

const discoveryLocalized = {
  "en-GB": { headline: "Headline EN", subheading: "Subheading EN", buttonLabel: "Start EN" },
  "zh-CN": { headline: "标题", subheading: "副标题", buttonLabel: "开始" },
};

const homeBannerSlides = {
  "en-GB": [
    { title: "Title EN 1", text: "Text EN 1", cta: "CTA EN 1", href: "/en-GB/portal/courses" },
    { title: "Title EN 2", text: "Text EN 2", cta: "CTA EN 2", href: "https://example.test/guide" },
    { title: "Title EN 3", text: "Text EN 3", cta: "CTA EN 3", href: "/en-GB/portal/study-groups" },
  ],
  "zh-CN": [
    { title: "标题 1", text: "正文 1", cta: "按钮 1", href: "/zh-CN/portal/courses" },
    { title: "标题 2", text: "正文 2", cta: "按钮 2", href: "https://example.test/zh" },
    { title: "标题 3", text: "正文 3", cta: "按钮 3", href: "/zh-CN/portal/study-groups" },
  ],
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetAdminCatalogueForTests();
  for (const key of controlledKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test("the default is store and missing credentials do not change an explicit Admin source", async () => {
  delete process.env.PORTAL_COURSE_SOURCE;
  delete process.env.ADMIN_PORTAL_BASE_URL;
  delete process.env.ADMIN_PORTAL_API_TOKEN;
  const defaults = adminCatalogueConfig();
  assert.equal(defaults.mode, "store");
  assert.equal(defaults.configured, false);

  process.env.PORTAL_COURSE_SOURCE = "admin";
  process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
  process.env.ADMIN_PORTAL_API_TOKEN = "token";
  assert.equal(adminCatalogueConfig().mode, "admin");

  delete process.env.ADMIN_PORTAL_API_TOKEN;
  assert.equal(adminCatalogueConfig().mode, "admin");
  assert.equal(adminCatalogueConfig().configured, false);
  await assert.rejects(listCourses(), error => isKind(error, "disabled"));
});

test("listCourses authenticates with X-API-Key and returns the projection rows", async () => {
  enableProjection();
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    seenHeaders = (init?.headers as Record<string, string>) || {};
    return jsonResponse({ success: true, data: [{ id: "uuid-1", slug: "modeling-life", title: "Modeling life" }] });
  }) as typeof fetch;

  const rows = await listCourses();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, "uuid-1");
  assert.match(seenUrl, /^https:\/\/admin\.sandbox\.test\/api\/portal\/v1\/courses\?limit=200&paged=1$/);
  assert.equal(seenHeaders["X-API-Key"], "service-token");
  assert.equal(seenHeaders.Accept, "application/json");
});

test("getPopularCourseIds reads the operational projection in Admin order", async () => {
  enableProjection();
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    seenHeaders = (init?.headers as Record<string, string>) || {};
    return jsonResponse({
      success: true,
      data: { published: true, courses: [{ id: "uuid-2", sortOrder: 0 }, { id: "uuid-1", sortOrder: 1 }] },
    });
  }) as typeof fetch;

  assert.deepEqual(await getPopularCourseIds(), { published: true, courseIds: ["uuid-2", "uuid-1"] });
  assert.equal(seenUrl, "https://admin.sandbox.test/api/portal/v1/popular-courses");
  assert.equal(seenHeaders["X-API-Key"], "service-token");
  assert.equal(seenHeaders.Accept, "application/json");
});

test("getPopularCourseIds reports an unpublished selection and rejects malformed projections", async () => {
  enableProjection();
  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: false, courses: [] } })) as typeof fetch;
  assert.deepEqual(await getPopularCourseIds(), { published: false, courseIds: [] });

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: "yes", courses: [] } })) as typeof fetch;
  await assert.rejects(getPopularCourseIds(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: true } })) as typeof fetch;
  await assert.rejects(getPopularCourseIds(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: true, courses: [{ id: "ok" }, { id: " " }] } })) as typeof fetch;
  await assert.rejects(getPopularCourseIds(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  await assert.rejects(getPopularCourseIds(), error => isKind(error, "http") && error instanceof AdminCatalogueError && error.status === 404);
});

test("getDiscoveryBanner reads the published localized banner with the service token", async () => {
  enableProjection();
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    seenHeaders = (init?.headers as Record<string, string>) || {};
    return jsonResponse({
      success: true,
      data: {
        published: true,
        banner: {
          courseId: " uuid-banner ",
          localized: {
            "en-GB": { headline: " Headline EN ", subheading: "Subheading EN", buttonLabel: "Start EN" },
            "zh-CN": { headline: "标题", subheading: "副标题", buttonLabel: "开始" },
          },
        },
      },
    });
  }) as typeof fetch;

  assert.deepEqual(await getDiscoveryBanner(), {
    published: true,
    banner: { courseId: "uuid-banner", localized: discoveryLocalized },
  });
  assert.equal(seenUrl, "https://admin.sandbox.test/api/portal/v1/discovery-banner");
  assert.equal(seenHeaders["X-API-Key"], "service-token");
  assert.equal(seenHeaders.Accept, "application/json");
});

test("getDiscoveryBanner keeps unpublished and banner-null projections hidden", async () => {
  enableProjection();
  globalThis.fetch = (async () => jsonResponse({
    success: true,
    data: { published: false, banner: { courseId: "uuid-banner", localized: discoveryLocalized } },
  })) as typeof fetch;
  assert.deepEqual(await getDiscoveryBanner(), { published: false, banner: null });

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: true, banner: null } })) as typeof fetch;
  assert.deepEqual(await getDiscoveryBanner(), { published: true, banner: null });
});

test("getDiscoveryBanner rejects malformed projections and classifies 404 and 401", async () => {
  enableProjection();
  const malformed: unknown[] = [
    null,
    {},
    { published: "yes", banner: null },
    { published: 1, banner: null },
    { published: true },
    { published: true, banner: "not-an-object" },
    { published: true, banner: [] },
    { published: true, banner: { localized: discoveryLocalized } },
    { published: true, banner: { courseId: " ", localized: discoveryLocalized } },
    { published: true, banner: { courseId: 42, localized: discoveryLocalized } },
    { published: true, banner: { courseId: "uuid-banner" } },
    { published: true, banner: { courseId: "uuid-banner", localized: [] } },
    { published: true, banner: { courseId: "uuid-banner", localized: { "en-GB": discoveryLocalized["en-GB"] } } },
    { published: true, banner: { courseId: "uuid-banner", localized: { ...discoveryLocalized, "zh-CN": { ...discoveryLocalized["zh-CN"], headline: "  " } } } },
    { published: true, banner: { courseId: "uuid-banner", localized: { ...discoveryLocalized, "en-GB": { ...discoveryLocalized["en-GB"], subheading: 7 } } } },
    { published: true, banner: { courseId: "uuid-banner", localized: { ...discoveryLocalized, "zh-CN": { ...discoveryLocalized["zh-CN"], buttonLabel: null } } } },
    { published: true, banner: { courseId: "uuid-banner", localized: { "en-GB": { ...discoveryLocalized["en-GB"], buttonLabel: "" }, "zh-CN": discoveryLocalized["zh-CN"] } } },
  ];
  for (const data of malformed) {
    globalThis.fetch = (async () => jsonResponse({ success: true, data })) as typeof fetch;
    await assert.rejects(getDiscoveryBanner(), error => isKind(error, "invalid"));
  }

  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  await assert.rejects(getDiscoveryBanner(), error => error instanceof AdminCatalogueError && isKind(error, "http") && error.status === 404);

  resetAdminCatalogueForTests();
  globalThis.fetch = (async () => new Response("{}", { status: 401 })) as typeof fetch;
  await assert.rejects(getDiscoveryBanner(), error => error instanceof AdminCatalogueError && isKind(error, "unauthorized") && error.status === 401);
});

test("getHomeBanners reads the published localized slides with the service token", async () => {
  enableProjection();
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    seenHeaders = (init?.headers as Record<string, string>) || {};
    return jsonResponse({
      success: true,
      data: {
        published: true,
        slides: {
          "en-GB": homeBannerSlides["en-GB"].map((slide, index) => index === 0 ? { ...slide, title: ` ${slide.title} ` } : slide),
          "zh-CN": homeBannerSlides["zh-CN"],
        },
      },
    });
  }) as typeof fetch;

  assert.deepEqual(await getHomeBanners(), {
    published: true,
    slides: {
      "en-GB": [{ ...homeBannerSlides["en-GB"][0], title: "Title EN 1" }, ...homeBannerSlides["en-GB"].slice(1)],
      "zh-CN": homeBannerSlides["zh-CN"],
    },
  });
  assert.equal(seenUrl, "https://admin.sandbox.test/api/portal/v1/home-banners");
  assert.equal(seenHeaders["X-API-Key"], "service-token");
  assert.equal(seenHeaders.Accept, "application/json");
});

test("getHomeBanners keeps unpublished and slides-null projections hidden", async () => {
  enableProjection();
  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: false, slides: homeBannerSlides } })) as typeof fetch;
  assert.deepEqual(await getHomeBanners(), { published: false, slides: null });

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: true, slides: null } })) as typeof fetch;
  assert.deepEqual(await getHomeBanners(), { published: true, slides: null });
});

test("getHomeBanners rejects malformed projections and classifies 404 and 401", async () => {
  enableProjection();
  const shortEn = homeBannerSlides["en-GB"].slice(0, 2);
  const longZh = [...homeBannerSlides["zh-CN"], homeBannerSlides["zh-CN"][0]];
  const malformed: unknown[] = [
    null,
    {},
    [],
    { published: "yes", slides: null },
    { published: 1, slides: null },
    { published: true },
    { published: true, slides: "not-an-object" },
    { published: true, slides: [] },
    { published: true, slides: { "en-GB": homeBannerSlides["en-GB"] } },
    { published: true, slides: { "zh-CN": homeBannerSlides["zh-CN"] } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": shortEn } },
    { published: true, slides: { ...homeBannerSlides, "zh-CN": longZh } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": "not-an-array" } },
    { published: true, slides: { ...homeBannerSlides, "zh-CN": {} } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": [null, ...homeBannerSlides["en-GB"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": [[], ...homeBannerSlides["en-GB"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": [{ ...homeBannerSlides["en-GB"][0], title: "  " }, ...homeBannerSlides["en-GB"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "zh-CN": [{ ...homeBannerSlides["zh-CN"][0], text: "" }, ...homeBannerSlides["zh-CN"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": [{ ...homeBannerSlides["en-GB"][0], cta: null }, ...homeBannerSlides["en-GB"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "zh-CN": [{ ...homeBannerSlides["zh-CN"][0], href: 7 }, ...homeBannerSlides["zh-CN"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": [{ ...homeBannerSlides["en-GB"][0], title: 42 }, ...homeBannerSlides["en-GB"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": [{ ...homeBannerSlides["en-GB"][0], href: "javascript:alert(1)" }, ...homeBannerSlides["en-GB"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "zh-CN": [{ ...homeBannerSlides["zh-CN"][0], href: "http://example.test" }, ...homeBannerSlides["zh-CN"].slice(1)] } },
    { published: true, slides: { ...homeBannerSlides, "en-GB": [{ ...homeBannerSlides["en-GB"][0], href: "   " }, ...homeBannerSlides["en-GB"].slice(1)] } },
  ];
  for (const data of malformed) {
    globalThis.fetch = (async () => jsonResponse({ success: true, data })) as typeof fetch;
    await assert.rejects(getHomeBanners(), error => isKind(error, "invalid"));
  }

  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  await assert.rejects(getHomeBanners(), error => error instanceof AdminCatalogueError && isKind(error, "http") && error.status === 404);

  resetAdminCatalogueForTests();
  globalThis.fetch = (async () => new Response("{}", { status: 401 })) as typeof fetch;
  await assert.rejects(getHomeBanners(), error => error instanceof AdminCatalogueError && isKind(error, "unauthorized") && error.status === 401);
});

test("401 is classified as unauthorized and cools down instead of retrying every request", async () => {
  enableProjection();
  globalThis.fetch = (async () => new Response("{}", { status: 401 })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "unauthorized"));

  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return jsonResponse({ success: true, data: [] }); }) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "unauthorized"));
  assert.equal(calls, 0, "the cooldown must short-circuit before the network");
});

test("403 stays local to a single course and does not poison catalogue or sibling reads", async () => {
  enableProjection();
  globalThis.fetch = async input => {
    const id = new URL(String(input)).pathname.split("/").at(-1);
    if (id === "b") return new Response(null, { status: 403 });
    return jsonResponse({ success: true, data: id === "courses" ? [{ id: "a" }, { id: "c" }] : { id } });
  };
  assert.equal((await getCourse("a")).id, "a");
  await assert.rejects(getCourse("b"), { kind: "http", status: 403 });
  assert.equal((await getCourse("c")).id, "c");
  assert.equal((await listCourses()).length, 2);
});

test("401 cooldown allows one recovery probe and never carries across credential changes", async t => {
  enableProjection();
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let calls = 0;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  globalThis.fetch = async () => {
    calls++;
    if (calls <= 2) return new Response(null, {status:401});
    if (calls === 3) { started.resolve(); await release.promise; }
    return jsonResponse({success:true, data:[]});
  };
  await assert.rejects(listCourses(), {kind:"unauthorized"});
  t.mock.timers.tick(30_001);
  await assert.rejects(listCourses(), {kind:"unauthorized"});
  await assert.rejects(getCourse("a"), {kind:"unauthorized"});
  assert.equal(calls, 2);
  t.mock.timers.tick(30_001);
  const probe = listCourses();
  try {
    await started.promise;
    await assert.rejects(listCourses(), {kind:"unauthorized"});
    assert.equal(calls, 3);
  } finally { release.resolve(); await probe; }
  assert.deepEqual(await listCourses(), []);
  globalThis.fetch = async () => new Response(null, {status:401});
  await assert.rejects(listCourses(), {kind:"unauthorized"});
  process.env.ADMIN_PORTAL_API_TOKEN = "new-fixture";
  globalThis.fetch = async () => jsonResponse({success:true, data:[]});
  assert.deepEqual(await listCourses(), []);
});

test("a late 401 from a retired credential cannot reopen the new credential's circuit", async () => {
  enableProjection();
  const release = Promise.withResolvers<void>();
  globalThis.fetch = async () => {
    await release.promise;
    return new Response(null, { status: 401 });
  };
  const pending = listCourses();
  process.env.ADMIN_PORTAL_API_TOKEN = "replacement-fixture";
  globalThis.fetch = async () => jsonResponse({success: true, data: []});
  assert.deepEqual(await listCourses(), []);
  release.resolve();
  await assert.rejects(pending, { kind: "unauthorized" });
  assert.deepEqual(await listCourses(), []);
});

test("cancelling a mode change stops its Admin detail check without cancelling another request", async () => {
  enableProjection();
  const signals: AbortSignal[] = [];
  globalThis.fetch = async (input, init) => {
    assert.ok(init?.signal);
    signals.push(init.signal);
    return jsonResponse({ success: true, data: { id: String(input).split("/").at(-1) } });
  };
  const first = new AbortController();
  const calls = [getCourse("course-a", false, first.signal), getCourse("course-b")];
  first.abort();
  await Promise.all(calls);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false]);
});

test("timeouts, network failures and HTTP errors are distinguished", async () => {
  enableProjection();
  globalThis.fetch = (async () => { const error = new Error("aborted"); error.name = "AbortError"; throw error; }) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "timeout"));

  globalThis.fetch = (async () => { throw new Error("boom"); }) as typeof fetch;
  await assert.rejects(getCourse("uuid-1"), error => isKind(error, "network"));

  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "http"));
});

test("an invalid JSON body, unsuccessful envelope or malformed detail is rejected", async () => {
  enableProjection();

  globalThis.fetch = (async () => new Response("not json", { status: 200 })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => jsonResponse({ success: false, error: { code: "X" } })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { slug: "no-id" } })) as typeof fetch;
  await assert.rejects(getCourse("uuid-1"), error => isKind(error, "invalid"));
});


test("reads all cursor pages and rejects repeated pages and later failures", async () => {
  enableProjection();
  const page = Array.from({ length: 200 }, (_, i) => ({ id: `id-${i}` }));
  const urls: string[] = [];
  globalThis.fetch = (async input => {
    urls.push(String(input));
    return jsonResponse({ success: true, data: urls.length === 1 ? page : [{ id: "last" }] });
  }) as typeof fetch;
  assert.equal((await listCourses()).length, 201);
  assert.match(urls[1]!, /afterId=id-199$/);
  globalThis.fetch = (async () => jsonResponse({ success: true, data: page })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "invalid"));
  let calls = 0;
  globalThis.fetch = (async () => ++calls === 1 ? jsonResponse({ success: true, data: page }) : new Response("", { status: 500 })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "http"));
});

test("snapshot pagination rejects invented or non-advancing cursors", async () => {
  enableProjection();
  const page = (courses: Array<{ id: string }>, nextAfterId: string) =>
    jsonResponse({ success: true, data: { courses, nextAfterId, completeness: "complete", unavailableIds: [] } });
  globalThis.fetch = async () => page([], "unscanned");
  await assert.rejects(readCatalogueSnapshot(), error => isKind(error, "invalid"));
  globalThis.fetch = async () => page([{ id: "a" }], "unscanned");
  await assert.rejects(readCatalogueSnapshot(), error => isKind(error, "invalid"));
  globalThis.fetch = async input => new URL(String(input)).searchParams.has("afterId")
    ? page([{ id: "a" }], "a") : page([{ id: "b" }], "b");
  await assert.rejects(readCatalogueSnapshot(), error => isKind(error, "invalid"));
});

test("versioned course detail separates malformed publication from withdrawal and a valid empty syllabus", async () => {
  enableProjection();
  const id = "9f1d122d-e2af-4d4d-8f2e-176a31ef2b01";
  const detail = { id, liveStatus: "ONLINE", publishedVersionId: "fixture-v1", sections: [] };
  function respond(data: unknown, status = 200) {
    globalThis.fetch = async input => {
      assert.equal(String(input), `https://admin.sandbox.test/api/portal/v1/courses/${id}`);
      return jsonResponse({ success: status === 200, data }, status);
    };
  }

  for (const malformed of [
    { ...detail, id: "another-course" },
    { ...detail, sections: undefined },
    { ...detail, sections: { lessons: [] } },
    { ...detail, publishedVersionId: "  " },
    { ...detail, publishedVersionId: 42 },
    { ...detail, publishedVersionId: null },
  ]) {
    respond(malformed);
    await assert.rejects(getCourse(id), { kind: "invalid" }, JSON.stringify(malformed));
  }
  for (const status of [404, 503]) {
    respond(null, status);
    await assert.rejects(getCourse(id), { kind: "http", status });
  }
  respond({ id });
  assert.deepEqual(await getCourse(id), { id });
  respond(detail);
  assert.deepEqual(await getCourse(id), detail);
});

test("versioned course detail requires an unambiguous published lesson mapping", async () => {
  enableProjection();
  const id = "course-a";
  const first = { id: "lesson-a" };
  const second = { id: "lesson-b" };
  const sections = [{ lessons: [first] }, { lessons: [second] }];
  const detail = { id, publishedVersionId: "release-a", lessonCount: 2, sections };
  function respond(data: unknown) {
    globalThis.fetch = async () => jsonResponse({ success: true, data });
  }

  for (const [label, malformedSections] of [
    ["null section", [null]],
    ["missing lessons", [{}]],
    ["non-array lessons", [{ lessons: "lesson-a" }]],
    ["null lesson", [{ lessons: [null, second] }]],
    ["array lesson", [{ lessons: [[], second] }]],
    ["missing lesson ID", [{ lessons: [{}, second] }]],
    ["blank lesson ID", [{ lessons: [{ id: " " }, second] }]],
    ["repeated lesson across sections", [{ lessons: [first] }, { lessons: [first] }]],
    ["lesson IDs that the adapter would trim to the same value", [{ lessons: [first, { id: " lesson-a " }] }]],
    ["missing advertised lesson", [{ lessons: [first] }]],
  ] as const) {
    respond({ ...detail, sections: malformedSections });
    await assert.rejects(getCourse(id), { kind: "invalid" }, label);
  }

  for (const valid of [
    detail,
    { ...detail, id: "course-b" },
    { ...detail, publishedVersionId: "release-b", lessonCount: 1, sections: [{ lessons: [first] }] },
    { ...detail, lessonCount: undefined },
    { ...detail, lessonCount: 0, sections: [{ lessons: [] }] },
    { id, sections: [{ lessons: [{ title: "Legacy lesson" }] }] },
  ]) {
    respond(valid);
    assert.deepEqual(await getCourse(valid.id), JSON.parse(JSON.stringify(valid)));
  }
});
