import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { createGroup, fillScheduleDialog, groupPath, joinGroup, localDate, localTime, newMember, scheduleSession, sessionView } from "./study-group-helpers";

const copy = getMessages("en-GB").studyGroupsPage;
const ok = (data: unknown) => ({ json: { ok: true, code: "ok", message: "", data } });

test("my group and its live sessions are usable before discovery, reminders, courses or Tutor", async ({ browser, baseURL }) => {
  const host = await newMember(browser, baseURL!, "async-host", "Study Host");
  const slow = Promise.withResolvers<void>();
  try {
    const title = "Own group " + Date.now();
    const id = await createGroup(host, title);
    const session = "Earlier discussion";
    await scheduleSession(host, id, { title: session, startsInMs: 3 * 60 * 60_000, aiTutorEnabled: false });
    const page = await host.context.newPage();
    const views: string[] = [];
    await page.route(/\/api\/study-groups\?view=(discover|reminders|courses)/, async route => {
      await slow.promise;
      await route.continue();
    });
    await page.route(`**/api/study-groups/${id}*`, async route => {
      const view = new URL(route.request().url()).searchParams.get("view");
      if (route.request().method() === "GET") {
        views.push(view ?? "legacy");
        if (view !== "content") await slow.promise;
      }
      await route.continue();
    });
    await page.goto(groupPath(id));
    await expect(page.getByRole("heading", { name: title, level: 3 })).toBeVisible({ timeout: 7000 });
    await expect(page.getByRole("heading", { name: title, level: 2 })).toBeVisible();
    await expect(page.getByRole("heading", { name: session })).toBeVisible();
    expect([...new Set(views)]).toEqual(["content"]);
    await page.getByRole("button", { name: copy.schedule, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect.poll(() => views.includes("lessons") && views.includes("tutor-status")).toBe(true);
    await expect(dialog.getByRole("switch")).toBeDisabled();
    await fillScheduleDialog(dialog, { title: "New discussion", startsAt: new Date(Date.now() + 6 * 60 * 60_000), duration: "30 mins", max: "4" });
    const created = page.waitForResponse(r => r.url().endsWith(`/${id}/sessions`) && r.request().method() === "POST");
    await dialog.getByRole("button", { name: copy.scheduleAction, exact: true }).click();
    const result = await created;
    expect(result.request().postDataJSON().aiTutorEnabled).toBe(false);
    expect(result.ok()).toBe(true);
    await expect(page.getByRole("heading", { name: "New discussion" })).toBeVisible();
  } finally {
    slow.resolve();
    await host.context.close();
  }
});

test("failed Tutor checks retry locally and editing a session during a fresh check preserves its setting", async ({ browser, baseURL }) => {
  const host = await newMember(browser, baseURL!, "async-edit", "Study Host");
  const slow = Promise.withResolvers<void>();
  try {
    const id = await createGroup(host, "Options " + Date.now());
    const sessionId = await scheduleSession(host, id, { title: "Existing discussion", startsInMs: 2 * 60 * 60_000, aiTutorEnabled: false });
    const page = await host.context.newPage();
    let checks = 0;
    await page.route(`**/api/study-groups/${id}?view=tutor-status`, async route => {
      checks++;
      if (checks === 1) return route.fulfill(ok({ tutorOnline: false, reason: "provider_down" }));
      if (checks > 2) await slow.promise;
      await route.fulfill(ok({ tutorOnline: true }));
    });
    await page.goto(groupPath(id));
    await page.getByRole("button", { name: copy.schedule, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[name="title"]').fill("Draft");
    await expect(dialog.getByRole("switch")).toBeDisabled();
    await dialog.getByRole("button", { name: copy.retry, exact: true }).click({ timeout: 6000 });
    await expect(dialog.getByRole("switch")).toBeChecked();
    await expect(dialog.locator('input[name="title"]')).toHaveValue("Draft");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: copy.editSession, exact: true }).click();
    await expect.poll(() => checks).toBe(3);
    await expect(dialog.locator('[name="aiTutor"]')).toBeDisabled();
    const patch = page.waitForRequest(r => r.url().endsWith("/" + sessionId) && r.method() === "PATCH");
    await dialog.getByRole("button", { name: copy.save, exact: true }).click();
    expect((await patch).postDataJSON()).not.toHaveProperty("aiTutorEnabled");
    await expect(dialog).toHaveCount(0);
  } finally {
    slow.resolve();
    await host.context.close();
  }
});

test("an existing Tutor can be switched off during an outage, while an untouched setting is preserved", async ({ browser, baseURL }) => {
  const host = await newMember(browser, baseURL!, "async-off", "Study Host");
  try {
    const id = await createGroup(host, "Existing Tutor " + Date.now());
    const sessionId = await scheduleSession(host, id, { title: "Tutor discussion", startsInMs: 2 * 60 * 60_000, aiTutorEnabled: false });
    const page = await host.context.newPage();
    // The isolated store has no Tutor provider. Represent an existing enabled
    // session on the read side and check both PATCH payloads against the real API.
    await page.route(`**/api/study-groups/${id}?view=content`, async route => {
      const response = await route.fetch();
      const body = await response.json();
      body.data.sessions[0].aiTutorEnabled = true;
      await route.fulfill({ response, json: body });
    });
    await page.route(`**/api/study-groups/${id}?view=tutor-status`, route =>
      route.fulfill(ok({ tutorOnline: false, reason: "provider_down" })));
    await page.goto(groupPath(id));
    for (const disable of [false, true]) {
      await page.getByRole("button", { name: copy.editSession, exact: true }).click();
      const dialog = page.getByRole("dialog");
      const toggle = dialog.locator('[name="aiTutor"]');
      await expect(dialog.getByText(copy.aiTutorCanDisable, { exact: false })).toBeVisible();
      await expect(toggle).toBeChecked();
      if (disable) {
        await toggle.uncheck();
        await expect(toggle).toBeDisabled();
      }
      const patch = page.waitForResponse(r => r.url().endsWith("/" + sessionId) && r.request().method() === "PATCH");
      await dialog.getByRole("button", { name: copy.save, exact: true }).click();
      const result = await patch;
      expect(result.ok()).toBe(true);
      const sent = result.request().postDataJSON();
      if (disable) expect(sent.aiTutorEnabled).toBe(false);
      else expect(sent).not.toHaveProperty("aiTutorEnabled");
      await expect(dialog).toHaveCount(0);
    }
  } finally {
    await host.context.close();
  }
});

test("a late Tutor answer cannot change a schedule retry after the server already saved it", async ({ browser, baseURL }) => {
  const host = await newMember(browser, baseURL!, "async-retry", "Study Host");
  const slow = Promise.withResolvers<void>();
  try {
    const id = await createGroup(host, "Retry " + Date.now());
    const page = await host.context.newPage();
    const saved: string[] = [];
    const flags: boolean[] = [];
    const attempts: string[] = [];
    const releaseTutor = Promise.withResolvers<void>();
    await page.route(`**/api/study-groups/${id}?view=tutor-status`, async route => {
      await releaseTutor.promise;
      await route.fulfill(ok({ tutorOnline: true }));
    });
    await page.route(`**/api/study-groups/${id}/sessions`, async route => {
      flags.push(route.request().postDataJSON().aiTutorEnabled);
      attempts.push(route.request().postDataJSON().clientEventId);
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      saved.push((await response.json()).data.id);
      // Keep the first acknowledgement pending past the actual 15 s
      // client deadline and the legacy 10 s duplicate window.
      if (saved.length === 1) {
        await slow.promise;
        return route.abort("failed").catch(() => undefined);
      }
      await route.fulfill({ response });
    });
    await page.goto(groupPath(id));
    await page.getByRole("button", { name: copy.schedule, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await fillScheduleDialog(dialog, { title: "One meeting", startsAt: new Date(Date.now() + 3 * 60 * 60_000), duration: "30 mins", max: "4" });
    const submit = dialog.getByRole("button", { name: copy.scheduleAction, exact: true });
    await submit.click();
    await expect.poll(() => saved.length).toBe(1);
    releaseTutor.resolve();
    await expect(submit).toBeEnabled({ timeout: 25_000 });
    slow.resolve();
    const tutor = dialog.getByRole("switch");
    await expect(tutor).toBeEnabled();
    await expect(tutor).not.toBeChecked();
    await submit.click();
    await expect(dialog).toHaveCount(0);
    expect(flags).toEqual([false, false]);
    expect(saved).toEqual([saved[0], saved[0]]);
    expect(attempts[0]).toBeTruthy();
    expect(attempts[1]).toBe(attempts[0]);
    await expect(page.getByRole("heading", { name: "One meeting" })).toHaveCount(1);
  } finally {
    slow.resolve();
    await host.context.close();
  }
});

test("a reschedule remains visible to another member through a timed-out acknowledgement and retry", async ({ browser, baseURL }) => {
  const host = await newMember(browser, baseURL!, "move-host", "Study Host");
  const member = await newMember(browser, baseURL!, "move-user", "Member");
  const release = Promise.withResolvers<void>();
  try {
    const id = await createGroup(host, "Moving " + Date.now());
    await joinGroup(member, id);
    const sid = await scheduleSession(host, id, { title: "History", startsInMs: 90 * 60_000, aiTutorEnabled: false });
    const plan = await member.context.request.post(`/api/study-groups/sessions/${sid}/plan`, { data: {} });
    expect(plan.ok()).toBe(true);
    const page = await host.context.newPage();
    const attempts: string[] = [];
    await page.route(`**/api/study-groups/sessions/${sid}`, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      attempts.push(route.request().postDataJSON().startsAt);
      if (attempts.length === 1) {
        await release.promise;
        return route.abort("failed").catch(() => undefined);
      }
      await route.fulfill({ response });
    });
    await page.goto(groupPath(id));
    await page.getByRole("button", { name: copy.editSession, exact: true }).click();
    const dialog = page.getByRole("dialog");
    const moved = new Date(Date.now() + 4 * 60 * 60_000);
    moved.setSeconds(0, 0);
    await dialog.locator('input[name="date"]').fill(localDate(moved));
    await dialog.locator('input[name="time"]').fill(localTime(moved));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency: 250, downloadThroughput: 100_000, uploadThroughput: 50_000, connectionType: "cellular3g",
    });
    const save = dialog.getByRole("button", { name: copy.save, exact: true });
    await save.click();
    await expect.poll(() => attempts.length).toBe(1);
    expect(Date.parse((await sessionView(member, sid)).startsAt)).toBe(moved.getTime());
    await expect(save).toBeDisabled();
    await expect(save).toBeEnabled({ timeout: 25_000 });
    release.resolve();
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect(attempts).toEqual([moved.toISOString(), moved.toISOString()]);
    expect(Date.parse((await sessionView(member, sid)).startsAt)).toBe(moved.getTime());
    await expect(page.getByRole("heading", { name: "History", exact: true })).toHaveCount(1);
  } finally {
    release.resolve();
    await Promise.all([host.context.close(), member.context.close()]);
  }
});

test("a delayed attendance confirmation never reopens the group the learner left", async ({ browser, baseURL }) => {
  const host = await newMember(browser, baseURL!, "attendance-host", "Study Host");
  const member = await newMember(browser, baseURL!, "attendance-user", "Learner");
  const release = Promise.withResolvers<void>();
  try {
    const first = "Discussion " + Date.now();
    const next = "Reading " + Date.now();
    const id = await createGroup(host, first);
    const other = await createGroup(member, next);
    await joinGroup(member, id);
    const sid = await scheduleSession(host, id, { title: "History", startsInMs: 2 * 60 * 60_000, aiTutorEnabled: false });
    const page = await member.context.newPage();
    const planned = Promise.withResolvers<number>();
    await page.route(`**/api/study-groups/sessions/${sid}/plan`, async route => {
      const response = await route.fetch();
      planned.resolve(response.status());
      await release.promise;
      await route.fulfill({ response });
    });
    await page.goto(groupPath(id));
    await page.getByRole("button", { name: copy.plan, exact: true }).click();
    expect(await planned.promise).toBe(200);
    await page.getByRole("heading", { level: 3, name: next }).click();
    await expect(page.getByRole("heading", { level: 2, name: next })).toBeVisible();
    // The next detail read must still be the selected group, even when
    // the previous group's POST finishes before the next poll.
    const refresh = page.waitForResponse(r => r.url().endsWith("?view=content"), { timeout: 10_000 });
    release.resolve();
    expect((await refresh).url()).toContain(`/${other}?view=content`);
    await expect(page.getByRole("heading", { level: 2, name: next })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("group")).toBe(other);
    await page.getByRole("heading", { level: 3, name: first }).click();
    await expect(page.getByRole("button", { name: copy.cancelAttendance, exact: true })).toBeVisible();
  } finally {
    release.resolve();
    await Promise.all([host.context.close(), member.context.close()]);
  }
});
