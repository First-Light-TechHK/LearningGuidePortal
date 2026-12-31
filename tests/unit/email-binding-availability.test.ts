import assert from "node:assert/strict";
import test from "node:test";
import nodemailer from "nodemailer";
import { isolate } from "../io/harness";

test("binding and session issuance respect the current account, including while delivery is pending", async t => {
  const { restore } = await isolate("binding-availability-");
  t.after(restore);
  const app = "https://binding.example.test";
  const store = await import("../../services/productStore");
  const { runStudentAction, studentManagementHooks } = await import("../../modules/student-management/service");
  const { requestEmailBinding } = await import("../../services/emailBindingService");
  const evict = studentManagementHooks.evictFromLiveSessions;
  const transport = nodemailer.createTransport;
  studentManagementHooks.evictFromLiveSessions = async () => {};
  t.after(() => {
    studentManagementHooks.evictFromLiveSessions = evict;
    nodemailer.createTransport = transport;
  });
  const actor = { id: "test", name: "Reviewer", role: "admin" };
  const change = (id: string, action: "activate" | "deactivate") =>
    runStudentAction(id, { action, reason: "test", actor }, new Request(app));
  const source = (id: string) => store.getOrCreateSocialUser({ provider: "wechat", providerSubject: id });
  for (const who of ["source", "target", "neither"]) {
    await t.test("confirmation after deactivation of " + who, async () => {
      const from = await source(who);
      const email = who + "@example.test";
      const to = await store.getOrCreateSocialUser({ provider: "google", providerSubject: who, email });
      const session = await store.createSession(from.id);
      const binding = await store.issueEmailBinding(from.id, email);
      const confirm = () => store.confirmEmailBinding(binding.token, { confirmed: true, sessionToken: session.token });
      if (who === "neither") {
        const result = await confirm();
        assert.equal(result.userId, to.id);
        assert.equal((await store.getUserBySessionToken(result.sessionToken))?.id, to.id);
        assert.equal((await confirm()).sessionToken, undefined);
        await change(to.id, "deactivate");
        await assert.rejects(confirm, /invalid_link|account_unavailable/);
        return;
      }
      const selected = who === "source" ? from.id : to.id;
      await change(selected, "deactivate");
      const before = await store.readProductData();
      await assert.rejects(confirm, /invalid_link|account_unavailable/);
      await assert.rejects(store.issueEmailBinding(from.id, email), /unauthorised|account_unavailable/);
      await assert.rejects(store.createSession(selected));
      const after = await store.readProductData();
      assert.deepEqual(after.accounts, before.accounts);
      assert.deepEqual(after.sessions, before.sessions);
      assert.deepEqual(after.emailBindingTokens, before.emailBindingTokens);
      await change(selected, "activate");
      assert.equal((await store.readProductData()).sessions.some(s => s.userId === selected), false);
    });
  }
  await t.test("the page does not claim submission before delivery or after a failed delivery", async () => {
    Object.assign(process.env, { APP_ENV: "DEV", SMTP_HOST: "smtp.example.test", SMTP_USER: "local", SMTP_PASS: "local", NEXT_PUBLIC_APP_URL: app });
    for (const delivered of [false, true]) {
      const user = await source("mail-" + delivered);
      const email = "mail-" + delivered + "@example.test";
      let accepted = false, early;
      nodemailer.createTransport = (() => ({ sendMail: async (mail: { to: string }) => {
        early = await store.getPendingEmailBinding(user.id);
        accepted = true;
        if (!delivered) throw new Error("unavailable");
        return { accepted: [mail.to], rejected: [] };
      } })) as unknown as typeof nodemailer.createTransport;
      const send = requestEmailBinding(user.id, { email }, new Request(app, { headers: { origin: app } }));
      if (delivered) await send;
      else await assert.rejects(send, /email_unavailable/);
      assert.ok(accepted);
      assert.equal(early, null);
      assert.equal((await store.getPendingEmailBinding(user.id))?.email, delivered ? email : undefined);
    }
  });
  await t.test("a delayed mail receipt cannot confirm a superseded link", async () => {
    Object.assign(process.env, { APP_ENV: "DEV", SMTP_HOST: "smtp.example.test", SMTP_USER: "local", SMTP_PASS: "local", NEXT_PUBLIC_APP_URL: app });
    const user = await source("reissue");
    const first = "first@example.test", replacement = "replacement@example.test";
    const request = new Request(app, { headers: { origin: app } });
    let calls = 0;
    nodemailer.createTransport = (() => ({ sendMail: async (mail: { to: string }) => {
      if (++calls === 1) {
        await store.editProductData(data => {
          const link = data.emailBindingTokens.find(item => item.userId === user.id)!;
          link.createdAt = new Date(Date.now() - 65_000).toISOString();
        });
        await requestEmailBinding(user.id, { email: replacement }, request);
      }
      return { accepted: [mail.to], rejected: [] };
    } })) as unknown as typeof nodemailer.createTransport;
    await assert.rejects(requestEmailBinding(user.id, { email: first }, request), /email_unavailable|superseded/);
    assert.equal(calls, 2);
    assert.equal((await store.getPendingEmailBinding(user.id))?.email, replacement);
    await store.editProductData(data => {
      const link = data.emailBindingTokens.find(item => item.userId === user.id)!;
      link.expiresAt = new Date(Date.now() - 5000).toISOString();
    });
    assert.equal(await store.getPendingEmailBinding(user.id), null);
  });
});
