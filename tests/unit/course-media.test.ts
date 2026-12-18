import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CourseMediaAsset, LessonContent } from "../../contracts/lesson-content";
import type { ProductUser } from "../../services/productStore";

const cwd = process.cwd();
const oldBackend = process.env.STORAGE_BACKEND;
const oldEnvironment = process.env.APP_ENV;
const oldAdminHosts = process.env.ADMIN_HOSTS;
const adminHost = "admin.media.test";
const learnerHost = "learner.media.test";
const adminCookie = "learning_guide_admin_session";
const learnerCookie = "learning_guide_session";
let directory: string;
let media: typeof import("../../services/courseMedia");
let store: typeof import("../../services/productStore");
let files: typeof import("../../services/fileStore");
let post: typeof import("../../app/api/backoffice/courses/[courseId]/media/route").POST;
let get: typeof import("../../app/api/course-media/[courseId]/[assetId]/route").GET;
let teacher: ProductUser, otherTeacher: ProductUser, student: ProductUser;
let teacherToken: string, teacherLearnerToken: string, otherToken: string, studentToken: string;
const courseId = "media-test-course";
const otherCourseId = "other-media-course";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const obj = Buffer.from("# Triangle\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
const input = (bytes = png, name = "diagram.png", type = "image/png") => ({ bytes, name, type });
const contents = (asset: CourseMediaAsset): LessonContent[] => [{ id: "content-1", title: "Media", type: "text", mode: "interactive", html: '<p><span data-node-id="node-1">Image</span> is available in this public excerpt. The second half is protected lesson reading material.</p>', nodes: [{ id: "node-1", title: "Image", type: "image", triggerTime: 0, url: asset.url }] }];

async function editFixture(edit: (data: Awaited<ReturnType<typeof store.ensureProductData>>) => void) {
  const data = await store.ensureProductData();
  edit(data);
  await files.atomicWriteJson(path.join(files.systemRoot(), "learning_guide", "product.json"), data);
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-course-media-"));
  process.chdir(directory); process.env.STORAGE_BACKEND = "local"; process.env.APP_ENV = "test";
  process.env.ADMIN_HOSTS = adminHost;
  store = await import("../../services/productStore");
  files = await import("../../services/fileStore");
  media = await import("../../services/courseMedia");
  post = (await import("../../app/api/backoffice/courses/[courseId]/media/route")).POST;
  get = (await import("../../app/api/course-media/[courseId]/[assetId]/route")).GET;
  const base = { email: "teacher@media.test", passwordHash: null, nickname: "Teacher", locale: "en-GB" as const, status: "active" as const, emailVerifiedAt: new Date().toISOString(), createdAt: new Date().toISOString() };
  teacher = { ...base, id: "media-teacher", role: "teacher" };
  otherTeacher = { ...base, id: "media-other-teacher", email: "other@media.test", role: "teacher" };
  student = { ...base, id: "media-student", email: "student@media.test", role: "student" };
  await editFixture(data => {
    data.users.push(teacher, otherTeacher, student);
    data.courses.push(...[courseId, otherCourseId].map(id => ({ id, slug: id, title: id, description: "Test", status: "draft" as const, authorIds: [id === courseId ? teacher.id : otherTeacher.id], sections: [{ id: "section", title: "Section", lessons: [{ id: "preview", title: "Preview", body: "", isPublic: true, durationMinutes: 5, contents: [] }, { id: "paid", title: "Paid", body: "", isPublic: false, durationMinutes: 5, contents: [] }] }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })));
  });
  teacherToken = (await store.createSession(teacher.id)).token;
  teacherLearnerToken = (await store.createSession(teacher.id)).token;
  otherToken = (await store.createSession(otherTeacher.id)).token;
  studentToken = (await store.createSession(student.id)).token;
});

after(async () => {
  process.chdir(cwd);
  if (oldBackend === undefined) delete process.env.STORAGE_BACKEND; else process.env.STORAGE_BACKEND = oldBackend;
  if (oldEnvironment === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = oldEnvironment;
  if (oldAdminHosts === undefined) delete process.env.ADMIN_HOSTS; else process.env.ADMIN_HOSTS = oldAdminHosts;
  await rm(directory, { recursive: true, force: true });
});

function fetchAsset(asset: CourseMediaAsset, token = "", headers: Record<string, string> = {}, id = asset.courseId, method = "GET", transport: { host?: string; cookieName?: string } = {}) {
  const host = transport.host || learnerHost, cookieName = transport.cookieName || learnerCookie;
  return get(new Request(`https://${host}/api/course-media/${id}/${asset.id}`, { method, headers: { host, cookie: `${cookieName}=${token}`, ...headers } }), { params: Promise.resolve({ courseId: id, assetId: asset.id }) });
}

function fetchAdminAsset(asset: CourseMediaAsset, token: string, headers: Record<string, string> = {}, id = asset.courseId, method = "GET") {
  return fetchAsset(asset, token, headers, id, method, { host: adminHost, cookieName: adminCookie });
}

async function checkMetadata(response: Promise<Response>): Promise<Response> {
  const result = await response;
  await result.body?.cancel();
  return result;
}

test("validates raster/PDF/audio/OBJ formats and refuses extension, MIME and signature spoofing", () => {
  assert.equal(media.validateCourseMediaFile(input()).fileType, "image");
  assert.equal(media.validateCourseMediaFile(input(obj, "mesh.obj", "")).fileType, "model3d");
  assert.equal(media.validateCourseMediaFile(input(Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n"), "document.pdf", "application/pdf")).fileType, "pdf");
  assert.equal(media.validateCourseMediaFile(input(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0]), "sound.mp3", "audio/mpeg")).fileType, "audio");
  for (const file of [input(Buffer.from("<script>alert(1)</script>")), input(png, "file.svg", "image/svg+xml"), input(png, "file.png", "text/html"), input(png, "../file.png"), input(png, "file.exe"), input(Buffer.from("%PDF-"), "fake.pdf", "application/pdf"), input(Buffer.from("ID3"), "fake.mp3", "audio/mpeg"), input(Buffer.concat([obj, Buffer.from("mtllib https://evil.test/a.mtl\n")]), "mesh.obj", "text/plain"), input(Buffer.from("v 0 0 0\nf 1 2 3\n"), "mesh.obj", "text/plain")]) {
    assert.throws(() => media.validateCourseMediaFile(file), media.CourseMediaError);
  }
  assert.throws(() => media.validateCourseMediaFile(input(Buffer.alloc(media.COURSE_MEDIA_MAX_BYTES + 1))), { status: 413 });
});

test("GLB validation requires a self-contained binary v2 container", () => {
  const makeGlb = (uri?: string) => {
    const json = JSON.stringify({ asset: { version: "2.0" }, meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }], bufferViews: [{ buffer: 0, byteLength: 36 }], buffers: [{ byteLength: 36, ...(uri ? { uri } : {}) }] });
    const text = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4, " "));
    const binary = Buffer.alloc(36);
    const header = Buffer.alloc(20); header.write("glTF"); header.writeUInt32LE(2, 4); header.writeUInt32LE(28 + text.length + binary.length, 8); header.writeUInt32LE(text.length, 12); header.writeUInt32LE(0x4e4f534a, 16);
    const chunk = Buffer.alloc(8); chunk.writeUInt32LE(binary.length); chunk.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([header, text, chunk, binary]);
  };
  assert.equal(media.validateCourseMediaFile(input(makeGlb(), "model.glb", "model/gltf-binary")).fileType, "model3d");
  assert.throws(() => media.validateCourseMediaFile(input(makeGlb("https://evil.test/texture"), "model.glb", "model/gltf-binary")), media.CourseMediaError);
  const broken = makeGlb(); broken.writeUInt32LE(0, 8);
  assert.throws(() => media.validateCourseMediaFile(input(broken, "model.glb", "model/gltf-binary")), media.CourseMediaError);
});

test("upload route checks admin host/cookie, teacher ownership, origin and stores one private asset", async () => {
  const invoke = (token: string, origin = `https://${adminHost}`, file = input(), host = adminHost, cookieName = adminCookie) => {
    const form = new FormData(); form.append("file", new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name); form.append("usage", "content-image");
    return post(new Request(`https://${host}/api/backoffice/courses/${courseId}/media`, { method: "POST", headers: { host, origin, cookie: `${cookieName}=${token}` }, body: form }), { params: Promise.resolve({ courseId }) });
  };
  assert.equal((await invoke("")).status, 403);
  assert.equal((await invoke(studentToken)).status, 403);
  assert.equal((await invoke(otherToken)).status, 403);
  assert.equal((await invoke(teacherToken, "https://evil.test")).status, 403);
  assert.equal((await invoke(teacherToken, "")).status, 403);
  assert.equal((await invoke(teacherToken, `https://${adminHost}`, input(Buffer.from("<html>unsafe</html>")))).status, 415);
  assert.equal((await invoke(teacherLearnerToken, `https://${adminHost}`, input(), adminHost, learnerCookie)).status, 403);
  assert.equal((await invoke(teacherLearnerToken, `https://${learnerHost}`, input(), learnerHost, learnerCookie)).status, 403);
  assert.equal((await invoke(teacherToken, `https://${learnerHost}`, input(), learnerHost, adminCookie)).status, 403);
  const response = await invoke(teacherToken);
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.ok, true);
  assert.equal(result.data.mimeType, "image/png");
  assert.match(result.data.url, /^\/api\/course-media\/media-test-course\//);
  assert.equal("uploadedBy" in result.data, false);
  const retrieved = await fetchAdminAsset(result.data, teacherToken);
  assert.equal(retrieved.status, 200);
  assert.deepEqual(Buffer.from(await retrieved.arrayBuffer()), png);
  assert.equal((await fetchAsset(result.data)).status, 404);
  assert.equal((await fetchAdminAsset(result.data, otherToken)).status, 404);
  assert.equal((await fetchAdminAsset(result.data, otherToken, {}, otherCourseId)).status, 404);
});

test("public preview allows only referenced assets of a published course; paid access never exposes unattached uploads", async () => {
  const preview = await media.uploadCourseMedia(teacher, courseId, input());
  const paid = await media.uploadCourseMedia(teacher, courseId, input());
  const orphan = await media.uploadCourseMedia(teacher, courseId, input());
  await editFixture(data => {
    const course = data.courses.find(course => course.id === courseId)!;
    course.sections[0].lessons[0].contents = contents(preview);
    course.sections[0].lessons[1].contents = contents(paid);
  });
  assert.equal((await fetchAsset(preview)).status, 404);
  await editFixture(data => { data.courses.find(course => course.id === courseId)!.status = "published"; });
  assert.equal((await checkMetadata(fetchAsset(preview))).status, 200);
  assert.equal((await checkMetadata(fetchAsset(preview, studentToken))).status, 200);
  assert.equal((await fetchAsset(paid, studentToken)).status, 404);
  await editFixture(data => {
    data.entitlements.push({ id: "media-access", userId: student.id, courseId, scope: "course", scopeId: courseId, device: "pc", source: "purchase", state: "active", validTo: new Date(Date.now() + 3600_000).toISOString() });
  });
  assert.equal((await checkMetadata(fetchAsset(paid, studentToken))).status, 200);
  assert.equal((await fetchAsset(orphan, studentToken)).status, 404);
  assert.equal((await fetchAsset(orphan)).status, 404);
  await editFixture(data => { data.entitlements.find(item => item.id === "media-access")!.validTo = new Date(0).toISOString(); });
  assert.equal((await fetchAsset(paid, studentToken)).status, 404);
  await editFixture(data => { data.courses.find(course => course.id === courseId)!.status = "draft"; });
  assert.equal((await fetchAsset(preview)).status, 404);
});

test("public HTML references are parsed after sanitisation, not substring-matched", async () => {
  const asset = await media.uploadCourseMedia(teacher, courseId, input());
  const update = (html: string) => editFixture(data => {
    const course = data.courses.find(course => course.id === courseId)!;
    course.status = "published";
    course.sections[0].lessons[0].contents = [{ id: "html", title: "HTML", type: "text", mode: "lecture", html, nodes: [] }];
  });
  await update(`<script>let url = '${asset.url}'</script><!-- <img src="${asset.url}"> --><p>${asset.url}</p>`);
  assert.equal((await fetchAsset(asset)).status, 404);
  await update(`<img src="${asset.url}" onerror="alert(1)">`);
  assert.equal((await checkMetadata(fetchAsset(asset))).status, 200);
  await update(`<img src="${asset.url.replace(courseId, otherCourseId)}">`);
  assert.equal((await fetchAsset(asset)).status, 404);
});

test("exhibit thumbnails serve through the real media API with the same publication, preview and entitlement policy", async () => {
  const id = "exhibit-thumbnail-course";
  await editFixture(data => { data.courses.push({ id, slug: id, title: "Exhibit thumbnails", description: "Test", status: "published", authorIds: [teacher.id], sections: [{ id: "thumbnail-section", title: "Section", lessons: [
    { id: "public-thumbnail", title: "Preview", body: "", isPublic: true, durationMinutes: 5, preview: { textPointCount: 1, videoLimitSeconds: 600 }, contents: [] },
    { id: "paid-thumbnail", title: "Paid", body: "", isPublic: false, durationMinutes: 5, contents: [] },
  ] }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); });
  const original = await media.uploadCourseMedia(teacher, id, input());
  const thumbnail = await media.uploadCourseMedia(teacher, id, input());
  const lockedThumbnail = await media.uploadCourseMedia(teacher, id, input());
  const unrelated = await media.uploadCourseMedia(teacher, id, input());
  const document = await media.uploadCourseMedia(teacher, id, input(obj, "mesh.obj", ""));
  const withThumbnail = (asset: CourseMediaAsset) => [{ ...contents(original)[0], nodes: [{ ...contents(original)[0].nodes[0], thumbnail: asset.url }] }];
  await editFixture(data => {
    const lessons = data.courses.find(course => course.id === id)!.sections[0].lessons;
    lessons[0].contents = withThumbnail(thumbnail);
    lessons[1].contents = withThumbnail(lockedThumbnail);
  });
  await media.assertLessonMediaReferences(id, withThumbnail(thumbnail));
  assert.equal((await checkMetadata(fetchAsset(thumbnail))).status, 200);
  await assert.rejects(media.assertLessonMediaReferences(id, withThumbnail(document)), { code: "invalid", status: 400 });
  assert.equal((await checkMetadata(fetchAsset(thumbnail, "", {}, id, "HEAD"))).headers.get("content-type"), "image/png");
  assert.equal((await checkMetadata(fetchAsset(thumbnail, "", { range: "bytes=0-7" }))).status, 206);
  assert.equal((await fetchAsset(lockedThumbnail)).status, 404);
  assert.equal((await fetchAsset(lockedThumbnail, studentToken)).status, 404);
  await editFixture(data => { data.entitlements.push({ id: "thumbnail-access", userId: student.id, courseId: id, scope: "course", scopeId: id, device: "pc", source: "purchase", state: "active", validTo: new Date(Date.now() + 3600_000).toISOString() }); });
  assert.equal((await checkMetadata(fetchAsset(lockedThumbnail, studentToken))).status, 200);
  assert.equal((await fetchAsset(unrelated, studentToken)).status, 404);
  await editFixture(data => { data.entitlements.find(item => item.id === "thumbnail-access")!.validTo = new Date(0).toISOString(); });
  assert.equal((await fetchAsset(lockedThumbnail, studentToken)).status, 404);
  await editFixture(data => { data.courses.find(course => course.id === id)!.sections[0].lessons[0].contents![0].nodes[0].active = false; });
  assert.equal((await fetchAsset(thumbnail)).status, 404);
  await editFixture(data => { const course = data.courses.find(course => course.id === id)!; course.sections[0].lessons[0].contents![0].nodes[0].active = true; course.status = "draft"; });
  assert.equal((await fetchAsset(thumbnail, studentToken)).status, 404);
});

test("asset integrity checks reject missing, cross-course and mismatched structured media", async () => {
  const asset = await media.uploadCourseMedia(teacher, courseId, input());
  await media.assertLessonMediaReferences(courseId, contents(asset));
  const missing = { ...asset, url: `/api/course-media/${courseId}/00000000-0000-4000-8000-000000000000` };
  await assert.rejects(media.assertLessonMediaReferences(courseId, contents(missing)), { status: 404 });
  await assert.rejects(media.assertLessonMediaReferences(otherCourseId, contents(asset)));
  const wrong = contents(asset); wrong[0].nodes[0].type = "audio";
  await assert.rejects(media.assertLessonMediaReferences(courseId, wrong), { status: 400 });
  const audio = await media.uploadCourseMedia(teacher, courseId, input(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0]), "audio.mp3", "audio/mpeg"));
  await assert.rejects(media.assertLessonMediaReferences(courseId, [{ id: "html", title: "HTML", type: "text", mode: "lecture", html: `<img src="${audio.url}">`, nodes: [] }]), { status: 400 });
});

test("published course cover is public only when its canonical thumbnail reference points to an image", async () => {
  const asset = await media.uploadCourseMedia(teacher, courseId, input(), "course-cover");
  const setCover = (url: string, status: "draft" | "published") => editFixture(data => {
    const course = data.courses.find(course => course.id === courseId)!;
    course.thumbnailPath = url; course.status = status;
  });
  await setCover(asset.url, "draft");
  assert.equal((await fetchAsset(asset)).status, 404);
  await setCover(asset.url, "published");
  assert.equal((await checkMetadata(fetchAsset(asset))).status, 200);
  const replacement = await media.uploadCourseMedia(teacher, courseId, input(), "course-cover");
  await editFixture(data => { data.courses.find(course => course.id === courseId)!.cover = replacement.url; });
  assert.equal((await checkMetadata(fetchAsset(replacement))).status, 200);
  assert.equal((await fetchAsset(asset)).status, 404);
  await media.assertCourseMediaReferences((await store.getProductCourse(courseId))!);
  await editFixture(data => { data.courses.find(course => course.id === courseId)!.cover = null; });
  await setCover(asset.url.replace(courseId, otherCourseId), "published");
  assert.equal((await fetchAsset(asset)).status, 404);
  await assert.rejects(media.assertCourseMediaReferences((await store.getProductCourse(courseId))!), { status: 400 });
  const audio = await media.uploadCourseMedia(teacher, courseId, input(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0]), "cover.mp3", "audio/mpeg"));
  await setCover(audio.url, "published");
  assert.equal((await fetchAsset(audio)).status, 404);
});

test("inactive content never grants learner media access, even with a live entitlement", async () => {
  const asset = await media.uploadCourseMedia(teacher, courseId, input());
  const hidden = contents(asset); hidden[0].active = false;
  await editFixture(data => {
    const course = data.courses.find(course => course.id === courseId)!;
    course.status = "published"; course.thumbnailPath = null;
    course.sections[0].lessons[0].contents = hidden;
    data.entitlements.find(item => item.id === "media-access")!.validTo = new Date(Date.now() + 3600_000).toISOString();
  });
  assert.equal((await fetchAsset(asset)).status, 404);
  assert.equal((await fetchAsset(asset, studentToken)).status, 404);
  await editFixture(data => {
    const content = data.courses.find(course => course.id === courseId)!.sections[0].lessons[0].contents![0];
    content.active = true; content.nodes[0].active = false;
  });
  assert.equal((await fetchAsset(asset)).status, 404);
  assert.equal((await checkMetadata(fetchAdminAsset(asset, teacherToken))).status, 200);
});

test("explicit test environment permits local storage but managed production fails closed", async () => {
  const environment: Record<string, string | undefined> = process.env;
  const originalNodeEnv = process.env.NODE_ENV;
  try {
    environment.NODE_ENV = "production";
    process.env.APP_ENV = "test";
    assert.ok((await media.uploadCourseMedia(teacher, courseId, input())).id);
    process.env.APP_ENV = "PROD";
    await assert.rejects(media.uploadCourseMedia(teacher, courseId, input()), { status: 503 });
  } finally {
    process.env.APP_ENV = "test";
    if (originalNodeEnv === undefined) delete environment.NODE_ENV; else environment.NODE_ENV = originalNodeEnv;
  }
});

test("media GET and HEAD use private responses with bounded RFC byte ranges", async () => {
  const asset = await media.uploadCourseMedia(teacher, courseId, input(Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]), "sound.mp3", "audio/mpeg"));
  const response = await fetchAdminAsset(asset, teacherToken, { range: "bytes=2-5" });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 2-5/8");
  assert.equal(response.headers.get("content-length"), "4");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("content-security-policy")!, /sandbox/);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0x90, 0x64, 1, 2]);
  assert.equal((await checkMetadata(fetchAdminAsset(asset, teacherToken, { range: "bytes=-3" }))).headers.get("content-range"), "bytes 5-7/8");
  assert.equal((await checkMetadata(fetchAdminAsset(asset, teacherToken, { range: "bytes=7-" }))).headers.get("content-length"), "1");
  assert.equal((await checkMetadata(fetchAdminAsset(asset, teacherToken, { range: "bytes=0-999" }))).headers.get("content-length"), "8");
  for (const range of ["bytes=99-100", "bytes=2-1", "bytes=-0", "bytes=0-1,4-5", "items=0-1", "bytes=99999999999999999999-"]) {
    const response = await fetchAdminAsset(asset, teacherToken, { range });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get("content-range"), "bytes */8");
  }
  assert.equal((await checkMetadata(fetchAdminAsset(asset, teacherToken, { range: "bytes=0-1", "if-range": '"old-etag"' }))).status, 200);
  const head = await fetchAdminAsset(asset, teacherToken, {}, courseId, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "8");
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test("stored media caps open-ended ranges and keeps the tail of a large suffix range", async () => {
  const iendStart = png.length - 12;
  const padding = Buffer.alloc(5 * 1024 * 1024 - png.length, 0x41);
  const largePng = Buffer.concat([png.subarray(0, iendStart), padding, png.subarray(iendStart)]);
  const asset = await media.uploadCourseMedia(teacher, courseId, input(largePng, "large.png", "image/png"));
  const cap = media.STORED_RANGE_CHUNK_BYTES;
  const size = largePng.length;

  const first = await fetchAdminAsset(asset, teacherToken, { range: "bytes=0-" });
  assert.equal(first.status, 206);
  assert.equal(first.headers.get("content-length"), String(cap));
  assert.equal(first.headers.get("content-range"), `bytes 0-${cap - 1}/${size}`);
  assert.equal((await first.arrayBuffer()).byteLength, cap);

  const second = await fetchAdminAsset(asset, teacherToken, { range: `bytes=${cap}-` });
  assert.equal(second.status, 206);
  assert.equal(second.headers.get("content-length"), String(size - cap));
  assert.equal(second.headers.get("content-range"), `bytes ${cap}-${size - 1}/${size}`);
  assert.equal((await second.arrayBuffer()).byteLength, size - cap);

  const tail = await fetchAdminAsset(asset, teacherToken, { range: `bytes=-${size}` });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get("content-length"), String(cap));
  assert.equal(tail.headers.get("content-range"), `bytes ${size - cap}-${size - 1}/${size}`);
  assert.equal((await tail.arrayBuffer()).byteLength, cap);
});

test("teacher learner cookie cannot bypass publication or entitlement through admin preview", async () => {
  const id = "media-transport-course";
  await editFixture(data => {
    data.courses.push({ id, slug: id, title: "Transport regression", description: "Test", status: "draft", authorIds: [teacher.id], sections: [{ id: "transport-section", title: "Section", lessons: [
      { id: "transport-preview", title: "Preview", body: "", isPublic: true, durationMinutes: 5, contents: [] },
      { id: "transport-paid", title: "Paid", body: "", isPublic: false, durationMinutes: 5, contents: [] },
    ] }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  });
  const preview = await media.uploadCourseMedia(teacher, id, input());
  const paid = await media.uploadCourseMedia(teacher, id, input());
  const orphan = await media.uploadCourseMedia(teacher, id, input());
  await editFixture(data => {
    const course = data.courses.find(course => course.id === id)!;
    course.sections[0].lessons[0].contents = contents(preview);
    course.sections[0].lessons[1].contents = contents(paid);
  });
  const draft = (await store.getProductCourse(id))!;
  assert.equal(await media.canReadCourseMedia(teacher, draft, orphan.id), false);
  assert.equal(await media.canReadCourseMedia(teacher, draft, orphan.id, true), true);
  for (const asset of [preview, paid, orphan]) {
    assert.equal((await checkMetadata(fetchAdminAsset(asset, teacherToken))).status, 200);
    assert.equal((await fetchAsset(asset, teacherLearnerToken)).status, 404);
    assert.equal((await fetchAsset(asset, teacherLearnerToken, {}, id, "GET", { host: adminHost })).status, 404);
    assert.equal((await fetchAsset(asset, teacherToken, {}, id, "GET", { cookieName: adminCookie })).status, 404);
  }
  assert.equal((await fetchAsset(orphan, teacherLearnerToken, { range: "bytes=0-3" })).status, 404);
  assert.equal((await fetchAsset(orphan, teacherLearnerToken, {}, id, "HEAD")).status, 404);
  const bothCookies = `${adminCookie}=${teacherToken}; ${learnerCookie}=${teacherLearnerToken}`;
  assert.equal((await fetchAsset(orphan, "", { cookie: bothCookies })).status, 404);
  assert.equal((await checkMetadata(fetchAdminAsset(orphan, "", { cookie: bothCookies }))).status, 200);
  await editFixture(data => { data.courses.find(course => course.id === id)!.status = "published"; });
  assert.equal((await checkMetadata(fetchAsset(preview, teacherLearnerToken))).status, 200);
  assert.equal((await fetchAsset(paid, teacherLearnerToken)).status, 404);
  assert.equal((await fetchAsset(orphan, teacherLearnerToken)).status, 404);
  await editFixture(data => {
    data.entitlements.push({ id: "teacher-media-access", userId: teacher.id, courseId: id, scope: "course", scopeId: id, device: "pc", source: "purchase", state: "active", validTo: new Date(Date.now() + 3600_000).toISOString() });
  });
  assert.equal((await checkMetadata(fetchAsset(paid, teacherLearnerToken))).status, 200);
  assert.equal((await fetchAsset(orphan, teacherLearnerToken)).status, 404);
  assert.equal((await fetchAsset(paid, teacherLearnerToken, {}, id, "GET", { host: adminHost })).status, 404);
  await editFixture(data => { data.entitlements.find(item => item.id === "teacher-media-access")!.validTo = new Date(0).toISOString(); });
  assert.equal((await fetchAsset(paid, teacherLearnerToken)).status, 404);
  assert.equal((await checkMetadata(fetchAsset(preview, teacherLearnerToken))).status, 200);
  assert.equal((await checkMetadata(fetchAdminAsset(orphan, teacherToken))).status, 200);
});

test("text preview media follows the 1.1 boundary, including direct range and HEAD requests", async () => {
  const id = "text-preview-media";
  await editFixture(data => { data.courses.push({ id, slug: id, title: "Text preview", description: "Test", status: "published", authorIds: [teacher.id], sections: [{ id: "text-section", title: "Section", lessons: [{ id: "text-public", title: "Text", body: "", isPublic: true, durationMinutes: 5, contents: [] }] }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); });
  const visible = await media.uploadCourseMedia(teacher, id, input()), hidden = await media.uploadCourseMedia(teacher, id, input());
  await editFixture(data => {
    data.courses.find(course => course.id === id)!.sections[0].lessons[0].contents = [visible, hidden].map((asset, index) => ({
      ...contents(asset)[0], id: `point-${index}`, html: contents(asset)[0].html!.replaceAll("node-1", `node-${index}`), nodes: contents(asset)[0].nodes.map(node => ({ ...node, id: `node-${index}` })),
    }));
  });
  assert.equal((await checkMetadata(fetchAsset(visible))).status, 200);
  for (const token of ["", studentToken]) {
    assert.equal((await fetchAsset(hidden, token, { range: "bytes=0-3" })).status, 404);
    assert.equal((await fetchAsset(hidden, token, {}, id, "HEAD")).status, 404);
  }
  assert.equal((await checkMetadata(fetchAdminAsset(hidden, teacherToken))).status, 200);
  await editFixture(data => { data.entitlements.push({ id: "text-media-entitlement", userId: student.id, courseId: id, scope: "course", scopeId: id, device: "pc", source: "purchase", state: "active", validTo: new Date(Date.now() + 3600_000).toISOString() }); });
  assert.equal((await checkMetadata(fetchAsset(hidden, studentToken))).status, 200);
  await editFixture(data => {
    data.entitlements.find(item => item.id === "text-media-entitlement")!.validTo = new Date(0).toISOString();
  });
  assert.equal((await checkMetadata(fetchAsset(visible))).status, 200);
  assert.equal((await fetchAsset(hidden, studentToken)).status, 404);
});

test("a withheld preview video does not revoke media that remains inside the preview boundary", async () => {
  const id = "video-preview-cutoff";
  await editFixture(data => { data.courses.push({ id, slug: id, title: "Video preview", description: "Test", status: "published", authorIds: [teacher.id], sections: [{ id: "video-section", title: "Section", lessons: [{ id: "video-public", title: "Video", body: "", isPublic: true, durationMinutes: 5, preview: { textPointCount: 0, videoLimitSeconds: 60 }, contents: [] }] }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); });
  const video = await media.uploadCourseMedia(teacher, id, input(videoFixture(2 * 1024 * 1024), "clip.mp4", "video/mp4"));
  const image = await media.uploadCourseMedia(teacher, id, input());
  await editFixture(data => {
    data.courses.find(course => course.id === id)!.sections[0].lessons[0].contents = [
      { id: "early-video", title: "Early", type: "video", mode: "lecture", startSeconds: 0, url: video.url, nodes: [{ id: "early-image", title: "Diagram", type: "image", triggerTime: 0, url: image.url }] },
      { id: "late-video", title: "Late", type: "video", mode: "lecture", startSeconds: 412, url: video.url, nodes: [] },
    ];
  });
  assert.equal((await checkMetadata(fetchAsset(video))).status, 200);
  assert.equal((await checkMetadata(fetchAsset(image))).status, 200);
});

test("multipart streaming enforces the server cap even with no Content-Length and rejects duplicate fields", async () => {
  const length = media.COURSE_MEDIA_MAX_BYTES + 65537;
  let cancelled = false;
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(length)); }, cancel() { cancelled = true; } });
  const request = new Request("http://localhost/upload", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=test" }, body: stream, duplex: "half" } as RequestInit);
  await assert.rejects(media.readCourseMediaUpload(request), { status: 413 });
  assert.equal(cancelled, true);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(png)], { type: "image/png" }), "a.png");
  form.append("file", new Blob([new Uint8Array(png)], { type: "image/png" }), "b.png");
  await assert.rejects(media.readCourseMediaUpload(new Request("http://localhost/upload", { method: "POST", body: form })), { status: 400 });
  await assert.rejects(media.readCourseMediaUpload(new Request("http://localhost/upload", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=test", "content-length": String(length) }, body: "small" })), { status: 413 });
});

function videoFixture(size: number) {
  const bytes = Buffer.alloc(size, 13);
  bytes.writeUInt32BE(16, 0);
  bytes.write("ftypisom\0\0\0\0", 4);
  bytes.writeUInt32BE(size - 25, 16);
  bytes.write("mdat", 20);
  bytes.writeUInt32BE(9, size - 9);
  bytes.write("moov", size - 5);
  bytes[size - 1] = 51;
  return bytes;
}

test("a wrapped video streams its initial GET and Range with request-local cancellation", async () => {
  const size = 9 * 1024 * 1024;
  const bytes = videoFixture(size);
  const asset = await media.uploadCourseMedia(teacher, courseId, input(bytes, "video.mp4", "video/mp4"));
  const controller = new AbortController();
  const response = await get(new Request(`https://${adminHost}${asset.url}`, {
    headers: { host: adminHost, cookie: `${adminCookie}=${teacherToken}` },
    signal: controller.signal,
  }), { params: Promise.resolve({ courseId, assetId: asset.id }) });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  try {
    const first = await reader.read();
    assert.ok(first.value && first.value.byteLength > 0 && first.value.byteLength < size);
    assert.deepEqual(Buffer.from(first.value), bytes.subarray(0, first.value.byteLength));
    controller.abort();
    await assert.rejects(reader.read(), { name: "AbortError" });
  } finally {
    await reader.cancel().catch(() => {});
  }

  const tail = await fetchAdminAsset(asset, teacherToken, { range: `bytes=-${size}` });
  const start = size - media.STORED_RANGE_CHUNK_BYTES;
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get("content-range"), `bytes ${start}-${size - 1}/${size}`);
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), bytes.subarray(start));
});

test("parallel video readers keep independent ranges, cancellation and backpressure", async t => {
  const total = 24;
  const length = 512 * 1024;
  const bytes = videoFixture(2 * 1024 * 1024);
  for (let i = 24; i < bytes.length - 9; i++) bytes[i] = i % 251;
  const asset = await media.uploadCourseMedia(teacher, courseId, input(bytes, "parallel.mp4", "video/mp4"));
  const started = performance.now();
  const readers = await Promise.all(Array.from({ length: total }, async (_, index) => {
    const start = 1024 + index * 8192;
    const end = start + length - 1;
    const response = await fetchAdminAsset(asset, teacherToken, { range: `bytes=${start}-${end}` });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${bytes.length}`);
    const reader = response.body!.getReader();
    t.after(async () => { await reader.cancel().catch(() => {}); });
    const first = await reader.read();
    assert.ok(first.value && first.value.byteLength > 0 && first.value.byteLength < length);
    assert.deepEqual(Buffer.from(first.value), bytes.subarray(start, start + first.value.byteLength));
    return { reader, start, offset: first.value.byteLength };
  }));
  // Keep one slow consumer open while the others cancel or drain their bodies.
  async function drain({ reader, start, offset }: typeof readers[number]) {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      assert.deepEqual(Buffer.from(chunk.value), bytes.subarray(start + offset, start + offset + chunk.value.byteLength));
      offset += chunk.value.byteLength;
    }
    assert.equal(offset, length);
  }
  await Promise.all(readers.slice(0, 6).map(({ reader }) => reader.cancel()));
  await Promise.all(readers.slice(7).map(drain));
  await drain(readers[6]);
  t.diagnostic(`${total} open readers, 6 cancelled, 18 verified in ${Math.round(performance.now() - started)} ms`);
});

test("historical display gaps preserve the public exhibit through GET, Range and HEAD without granting hidden or later assets", async () => {
  const id = "legacy-exhibit";
  const now = new Date().toISOString();
  await editFixture(data => { data.courses.push({
    id, slug: id, title: "Historical", description: "Test", status: "published", authorIds: [teacher.id],
    sections: [{id:"s",title:"S",lessons:[{id:"l",title:"First",body:"",durationMinutes:5,isPublic:true}]}],
    createdAt: now, updatedAt: now,
  }); });
  const visible = await media.uploadCourseMedia(teacher, id, input());
  const hidden = await media.uploadCourseMedia(teacher, id, input());
  const locked = await media.uploadCourseMedia(teacher, id, input());
  const first = contents(visible)[0];
  const sibling = contents(hidden)[0].nodes[0];
  const second = contents(locked)[0];
  await editFixture(data => {
    const lesson = data.courses.find(course => course.id === id)!.sections[0].lessons[0];
    lesson.contents = [
      {...first, nodes:[{...first.nodes[0], thumbnail:""}, {...sibling,id:"off",active:false,triggerTime:null}]},
      {...second,id:"paid",nodes:[{...second.nodes[0],id:"paid-image"}]},
    ] as unknown as LessonContent[];
  });
  assert.equal((await checkMetadata(fetchAsset(visible))).status,200);
  assert.equal((await checkMetadata(fetchAsset(visible,"",{range:"bytes=0-7"}))).status,206);
  for (const method of ["GET","HEAD"]) {
    assert.equal((await checkMetadata(fetchAsset(visible,"",{},id,method))).status,200);
    for (const denied of [hidden,locked]) assert.equal((await fetchAsset(denied,"",{},id,method)).status,404);
  }
});
