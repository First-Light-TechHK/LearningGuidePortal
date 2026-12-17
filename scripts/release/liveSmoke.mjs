import { checkOAuthPreflight } from './oauth-preflight.mjs';
import { releaseEnvironments } from './environments.mjs';
import { verifyDevBuild } from './dev-identity.mjs';
import { isTransientReadFailure } from './health-read.mjs';

function redact(url) {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "(invalid-url)";
  }
}

async function read(response) {
  const text = await response.text();
  try { return { status: response.status, url: response.url, headers: response.headers, body: JSON.parse(text), text }; }
  catch { return { status: response.status, url: response.url, headers: response.headers, body: null, text }; }
}

export function createLiveClient(origin, fetchImpl = fetch, { wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  return async function request(path, options = {}) {
    const url = new URL(path, origin), method = options.method || "GET";
    const attempts = method.toUpperCase() === 'GET' ? 3 : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await fetchImpl(url, {
          redirect: options.redirect || "follow",
          method,
          headers: options.headers,
          body: options.body,
          signal: AbortSignal.timeout(30000)
        });
        return await read(response);
      } catch (error) {
        if (attempt < attempts && isTransientReadFailure(error)) {
          await wait(attempt * 1000);
          continue;
        }
        const reason = error?.name === "TimeoutError" ? "request timed out" : "request failed";
        throw new Error(`${method} ${redact(url)}: ${reason}`);
      }
    }
  };
}

function fail(failures, name, detail) {
  failures.push(`${name}: ${detail}`);
}

function mediaUrls(markup, pageUrl) {
  const found = [];
  const pattern = /(?:src|href)="([^"]+)"|url\(([^)]+)\)/gi;
  for (const match of markup.matchAll(pattern)) {
    const raw = (match[1] || match[2] || "").trim().replace(/^['"]|['"]$/g, "").replace(/&amp;/g, "&");
    if (!raw || raw.startsWith("data:")) continue;
    let absolute;
    try { absolute = new URL(raw, pageUrl).toString(); } catch { continue; }
    if (/(\.(jpe?g|png|webp|gif)(\?|$)|amazonaws\.com|myqcloud\.com|_next\/image|course-media|portal-media)/i.test(absolute)) found.push(absolute);
  }
  return [...new Set(found)];
}

function imageLoads(response) {
  if (response.status !== 200) return false;
  const type = String(response.headers?.get?.("content-type") || "").toLowerCase();
  if (type.includes("text/html") || type.includes("application/json") || type.includes("xml")) return false;
  return type.startsWith("image/");
}

async function assertCourseMedia(http, origin, markup, pagePath, failures) {
  const images = mediaUrls(markup, new URL(pagePath, origin));
  if (!images.length) {
    fail(failures, "course.media", "published course page has no image");
    return;
  }
  for (const imageUrl of images) {
    if (/myqcloud\.com/i.test(imageUrl)) fail(failures, "course.media", "course image still points at Tencent COS");
    const image = await http(imageUrl);
    if (!imageLoads(image)) fail(failures, "course.media", `${image.status} ${redact(imageUrl)}`);
  }
}

function awsErrorLeak(payload) {
  return /ses:SendEmail|assumed-role|not authorized to perform/i.test(JSON.stringify(payload || {}));
}

async function postJson(http, path, body) {
  return http(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

export async function runLiveSmoke(input, request) {
  const { origin, adminOrigin, appEnv, sha, requireDependencyChecks, requireVersionMatch } = input;
  const http = request || createLiveClient(origin);
  const adminHttp = adminOrigin ? (request || createLiveClient(adminOrigin)) : null;
  const failures = [];
  const json = { "content-type": "application/json" };

  const health = await http("/api/health");
  if (health.status !== 200 || health.body?.ready !== true) fail(failures, "health", `HTTP ${health.status} ready=${health.body?.ready}`);
  const expectedEnvs = appEnv === "PPE/PROD" || appEnv === "PPE" ? ["PPE/PROD", "PROD", "PPE"] : [appEnv];
  if (health.body && !expectedEnvs.includes(health.body.environment)) fail(failures, "health.environment", String(health.body.environment));
  if (requireVersionMatch && sha && health.body?.version !== sha) fail(failures, "health.version", String(health.body?.version));
  if (appEnv === "DEV" && requireVersionMatch) {
    try { verifyDevBuild(health.body, { sha, digest: input.expectedSourceDigest, buildId: input.expectedBuildId || "" }); }
    catch (error) { fail(failures, "health.identity", error.message); }
  }
  if (requireDependencyChecks) {
    const checks = health.body?.checks || {};
    for (const name of ["database", "paymentMigration", "storage"]) {
      if (checks[name] !== true) fail(failures, `health.checks.${name}`, String(checks[name]));
    }
  }

  const config = await http("/api/health/config");
  if (config.status !== 200 || config.body?.ready !== true) fail(failures, "config", `HTTP ${config.status} ready=${config.body?.ready}`);
  if (Array.isArray(config.body?.missing) && config.body.missing.length) fail(failures, "config.missing", config.body.missing.join(","));
  if (config.body?.storage !== "postgresql+s3") fail(failures, "config.storage", String(config.body?.storage));
  if (["SIT", "UAT", "PPE", "PPE/PROD", "PROD"].includes(appEnv) && config.body?.payment?.mode !== "stripe") {
    fail(failures, "config.payment", String(config.body?.payment?.mode));
  }

  for (const path of ["/en-GB/portal", "/zh-CN/portal", "/en-GB/portal/courses", "/zh-CN/portal/courses", "/en-GB/subscription", "/zh-CN/subscription", "/en-GB/portal/sign-in", "/zh-CN/portal/sign-in", "/en-GB/portal/sign-up", "/en-GB/portal/forgot-password"]) {
    const page = await http(path);
    if (page.status !== 200) fail(failures, path, `HTTP ${page.status}`);
    else if (/Application error|Internal Server Error/i.test(page.text || "")) fail(failures, path, "rendered an application error");
  }

  const courses = await http("/api/portal/courses");
  const list = courses.body?.courses || [];
  if (courses.status !== 200 || !list.length) fail(failures, "catalogue", `HTTP ${courses.status} count=${list.length}`);
  const published = list.filter((course) => !course.status || course.status === "published");
  if (!published.length) fail(failures, "catalogue.published", "no published course");
  const slug = published[0]?.slug || published[0]?.id;
  for (const item of published) {
    const courseSlug = item.slug || item.id;
    const course = await http(`/api/portal/courses/${courseSlug}`);
    const syllabus = course.body?.page?.syllabus;
    if (course.status !== 200 || course.body?.page?.pageState !== "available" || !Array.isArray(syllabus)) {
      fail(failures, "course.api", `${courseSlug} returned HTTP ${course.status} without an available syllabus`);
    }
    const html = await http(`/en-GB/portal/courses/${courseSlug}`);
    if (html.status !== 200) fail(failures, "course.page", `HTTP ${html.status}`);
    else if (!/<(main|h1)\b/i.test(html.text || "")) fail(failures, "course.page", `${courseSlug} did not render`);
    else await assertCourseMedia(http, origin, html.text || "", `/en-GB/portal/courses/${courseSlug}`, failures);
    const lessonPage = await http(`/en-GB/portal/courses/${courseSlug}/public-lesson`, { redirect: "manual" });
    const location = lessonPage.headers?.get?.("location") || "";
    if (syllabus?.[0]?.access === "previewable") {
      if (![302, 303, 307, 308].includes(lessonPage.status) || !location.includes("/portal/sign-in")) {
        fail(failures, "public-lesson.access", `${courseSlug} did not require sign-in`);
      }
    } else if (lessonPage.status !== 404) {
      fail(failures, "public-lesson.access", `${courseSlug} has no public preview but returned HTTP ${lessonPage.status}`);
    }
  }

  const learningPage = await http("/en-GB/account/my-learning");
  if (learningPage.status >= 400) fail(failures, "my-learning.page", `HTTP ${learningPage.status}`);
  if (/id="my-learning-heading"/i.test(learningPage.text || "")) fail(failures, "my-learning.page", "anonymous visitor received the signed-in dashboard");

  const plans = await http("/api/portal/plans");
  if (plans.status !== 200 || !(plans.body?.plans || []).length) fail(failures, "plans", `HTTP ${plans.status}`);

  const me = await http("/api/my-learning");
  if (me.status !== 401) fail(failures, "my-learning.unauthenticated", `HTTP ${me.status}`);

  const study = await http("/api/study/events", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ courseId: slug || "epicureanism", lessonId: "public", event: "complete", seconds: 1, clientEventId: `live-${Date.now()}` })
  });
  if (study.status === 200) fail(failures, "study.events", "unauthenticated write returned 200");
  const checkout = await postJson(http, "/api/purchase/checkout", { planId: "everything-pc-6" });
  if (checkout.status !== 401 || checkout.body?.ok === true) fail(failures, "purchase.checkout", `anonymous checkout must be rejected, got ${checkout.status}`);
  const trial = await postJson(http, "/api/trial", { planId: "everything-pc-6" });
  if (trial.status !== 401 || trial.body?.ok === true) fail(failures, "trial", `anonymous trial must be rejected, got ${trial.status}`);
  const billing = await postJson(http, "/api/subscription/portal", {});
  if (billing.status !== 401 || billing.body?.ok === true) fail(failures, "subscription.portal", `anonymous billing must be rejected, got ${billing.status}`);
  const webhook = await postJson(http, "/api/payment/webhook", { id: "evt_smoke_unsigned" });
  if (webhook.status !== 400 || webhook.body?.ok === true) fail(failures, "payment.webhook", `unsigned webhook must be rejected, got ${webhook.status}`);
  const orders = await http("/api/backoffice/orders");
  if (![403, 404].includes(orders.status) || orders.body?.ok === true) fail(failures, "orders", `anonymous orders must be rejected, got ${orders.status}`);
  const authoring = await http("/api/backoffice/courses");
  if (![403, 404].includes(authoring.status) || authoring.body?.ok === true) fail(failures, "course-management", `anonymous course management must be rejected, got ${authoring.status}`);
  const tutorBody = { courseId: slug || "epicureanism", message: "smoke" };
  const tutorWithoutOrigin = await postJson(http, "/api/ai-tutor", tutorBody);
  if (tutorWithoutOrigin.status !== 403 || tutorWithoutOrigin.body?.ok === true) fail(failures, "ai-tutor.origin", `missing origin must be rejected, got ${tutorWithoutOrigin.status}`);
  const tutorCrossOrigin = await http("/api/ai-tutor", { method: "POST", headers: { ...json, origin: "https://example.invalid" }, body: JSON.stringify(tutorBody) });
  if (tutorCrossOrigin.status !== 403 || tutorCrossOrigin.body?.ok === true) fail(failures, "ai-tutor.cross-origin", `cross-origin request must be rejected, got ${tutorCrossOrigin.status}`);
  const tutor = await http("/api/ai-tutor", { method: "POST", headers: { ...json, origin: new URL(origin).origin }, body: JSON.stringify(tutorBody) });
  if (tutor.status !== 401 || tutor.body?.ok === true) fail(failures, "ai-tutor", `anonymous tutor must be rejected, got ${tutor.status}`);

  const checkEmail = await http("/api/auth/check-email", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ email: "live-smoke@example.test" })
  });
  if (checkEmail.status !== 200 || checkEmail.body?.ok !== true) fail(failures, "check-email", `HTTP ${checkEmail.status}`);

  const testEmail = input.testEmail?.trim().toLowerCase();
  if (input.checkMail !== false && ["DEV", "SIT", "UAT", "PPE", "PPE/PROD", "PROD"].includes(appEnv) && !testEmail) {
    fail(failures, "registration", "LIVE_TEST_EMAIL is required so registration is actually mailed");
  } else if (input.checkMail !== false && testEmail) {
    const registered = await postJson(http, "/api/auth/register", { termsAccepted: true,
      email: testEmail,
      password: "SitSmoke-Passw0rd!",
      nickname: "SIT smoke",
      locale: "en-GB"
    });
    if (awsErrorLeak(registered.body)) fail(failures, "registration", "response leaked an AWS IAM error");
    if (registered.status !== 200 || registered.body?.ok !== true) {
      fail(failures, "registration", `HTTP ${registered.status} ${registered.body?.code || registered.body?.message || ""}`.trim());
    } else if (registered.body?.data?.verificationRequired) {
      const login = await postJson(http, "/api/auth/login", { email: testEmail, password: "SitSmoke-Passw0rd!" });
      if (login.status === 200) fail(failures, "registration.pending", "unverified account received a session");
    } else {
      const resend = await postJson(http, "/api/auth/resend-verification", { email: testEmail, locale: "en-GB" });
      if (awsErrorLeak(resend.body)) fail(failures, "registration.resend", "response leaked an AWS IAM error");
      if (resend.status !== 200 || resend.body?.ok !== true) {
        fail(failures, "registration.resend", `HTTP ${resend.status} ${resend.body?.code || resend.body?.message || ""}`.trim());
      }
      const reset = await postJson(http, "/api/auth/password-reset/request", { email: testEmail, locale: "en-GB" });
      if (reset.status === 503 || reset.body?.code === "email_unavailable") {
        fail(failures, "registration.mail", "password reset could not send mail");
      }
    }

    const probe = await postJson(http, "/api/auth/resend-verification", {
      email: "sit-ses-probe@example.test",
      locale: "en-GB"
    });
    if (awsErrorLeak(probe.body)) fail(failures, "registration.iam", "SES IAM still denies the recipient identity");
    const probeRegister = await postJson(http, "/api/auth/register", { termsAccepted: true,
      email: "sit-ses-probe@example.test",
      password: "SitSmoke-Passw0rd!",
      nickname: "SES probe",
      locale: "en-GB"
    });
    if (awsErrorLeak(probeRegister.body)) fail(failures, "registration.iam", "SES IAM still denies the recipient identity");
  }

  const dev = releaseEnvironments.DEV;
  const canonicalOrigin = appEnv === dev.appEnv && new URL(origin).origin === dev.origin ? dev.oauthCanonicalOrigin : undefined;
  const oauth = await checkOAuthPreflight(origin, http, { canonicalOrigin });
  failures.push(...oauth.failures);

  const learnerBackoffice = await http("/en-GB/backoffice");
  if (learnerBackoffice.status !== 404) fail(failures, "learner.backoffice", `HTTP ${learnerBackoffice.status}`);

  if (adminOrigin && adminHttp) {
    const admin = await adminHttp("/en-GB/backoffice", { redirect: "manual" });
    if (admin.status === 404) fail(failures, "admin.backoffice", "admin host returned 404");
    else if (![200, 302, 303, 307, 308].includes(admin.status)) fail(failures, "admin.backoffice", `HTTP ${admin.status}`);
    // Admin is a separate service now: anonymous calls must be 401 (employee
    // session required), not the retired Portal /api/backoffice 403 shape.
    const adminEmployees = await adminHttp("/api/admin/employees");
    if (adminEmployees.status !== 401) fail(failures, "admin.employees", `anonymous employee list must be 401, got ${adminEmployees.status}`);
    const adminCourses = await adminHttp("/api/courses");
    if (adminCourses.status !== 401) fail(failures, "admin.courses", `anonymous admin course management must be 401, got ${adminCourses.status}`);
    const retiredBackoffice = await adminHttp("/api/backoffice/orders");
    if (retiredBackoffice.status !== 404) fail(failures, "admin.retired", `retired /api/backoffice route must be gone, got ${retiredBackoffice.status}`);
  }

  return { ok: failures.length === 0, failures, catalogue: published.map((course) => course.slug || course.id), oauth };
}
