import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isolate, jsonRequest, PASSWORD, SESSION_COOKIE, setCookie } from "../io/harness";

for (const endpoint of ["me/profile", "my-learning/settings"]) {
  for (const edit of ["name", "country", "clear", "password", "password with nickname", "suggested region", "invalid"]) {
    test(`PATCH ${endpoint} preserves omitted fields and session scope on ${edit}`, async () => {
      const { restore } = await isolate("lg-profile-patch-");
      try {
        const store = await import("../../services/productStore");
        const me = await import("../../app/api/me/profile/route");
        const { PATCH } = endpoint === "me/profile" ? me : await import("../../app/api/my-learning/settings/route");
        const patch = (fields: Record<string, unknown>) =>
          PATCH(jsonRequest("PATCH", `https://settings.example.test/api/${endpoint}`, fields));
        const email = "profile@example.test";
        const user = await store.registerUser({ email, password: PASSWORD });
        await store.verifyEmailToken(await store.issueEmailVerificationToken(user.id));
        const other = await store.registerUser({ email: "other-profile@example.test", password: PASSWORD });
        await store.verifyEmailToken(await store.issueEmailVerificationToken(other.id));
        const otherSession = await store.createSession(other.id);
        const first = await store.createSession(user.id);
        const second = await store.createSession(user.id);
        setCookie(SESSION_COOKIE, first.token);
        const profile = {
          nickname: "Reader", locale: "zh-CN", country: "Hong Kong", ageRange: "25-34", education: "College",
          educationalBackground: { category: "science", field: "physics" }, areasOfInterest: ["History"],
        };
        assert.equal((await patch(profile)).status, 200);
        const read = async () => {
          const response = await me.GET();
          assert.equal(response.status, 200);
          return (await response.json()).user;
        };
        const before = await read();
        const expected = { ...before, ...profile };
        const rotates = edit.startsWith("password");
        const newPassword = randomUUID();
        if (edit === "invalid") {
          for (const fields of [
            ...["", "!", "ZZ", null, true, 42].map(countryIfUnset => ({ countryIfUnset, nickname: "Rejected" })),
            { countryIfUnset: "US", country: "FR", nickname: "Rejected" },
            { nickname: " " }, { nickname: "", currentPassword: PASSWORD, newPassword },
            { country: null, currentPassword: PASSWORD, newPassword: "short" },
            { country: null, currentPassword: "wrong", newPassword },
          ]) {
            assert.equal((await patch(fields)).status, 400);
            assert.deepEqual(await read(), expected);
          }
        } else if (edit === "suggested region") {
          // A browser suggestion must not overwrite an explicit selection from a different tab.
          assert.equal((await patch({ countryIfUnset: "GB", nickname: "Updated" })).status, 200);
          expected.nickname = "Updated";
          assert.deepEqual(await read(), expected);
          assert.equal((await patch({ country: null })).status, 200);
          assert.equal((await patch({ countryIfUnset: "GB" })).status, 200);
          expected.country = "GB";
          assert.deepEqual(await read(), expected);
          assert.equal((await patch({ country: "FR" })).status, 200);
          assert.equal((await patch({ country: "GB" })).status, 200);
        } else {
          let fields: Record<string, unknown>;
          if (edit === "name") {
            fields = { nickname: " New Reader ", currentPassword: "", newPassword: "" };
            expected.nickname = "New Reader";
          } else if (edit === "country") {
            fields = { country: " GB ", userId: other.id };
            expected.country = "GB";
          } else if (edit === "clear") {
            fields = { ageRange: " ", education: "", country: null, educationalBackground: null, areasOfInterest: [] };
            Object.assign(expected, fields, { ageRange: null, education: null });
          } else {
            fields = { currentPassword: PASSWORD, newPassword };
            if (edit === "password with nickname") fields.nickname = profile.nickname;
          }
          const response = await patch(fields);
          assert.equal(response.status, 200);
          assert.deepEqual((await response.json()).user, expected);
        }
        assert.equal((await store.getUserBySessionToken(otherSession.token))?.id, other.id);
        assert.equal((await store.getUserBySessionToken(second.token))?.id, rotates ? undefined : user.id);
        if (rotates) {
          assert.equal((await me.GET()).status, 401);
          await assert.rejects(store.authenticateUser(email, PASSWORD), /incorrect/);
          const signedIn = await store.authenticateUser(email, newPassword);
          setCookie(SESSION_COOKIE, (await store.createSession(user.id, { passwordIdentity: signedIn })).token);
        } else {
          assert.equal((await store.authenticateUser(email, PASSWORD)).id, user.id);
        }
        assert.deepEqual(await read(), expected);
      } finally { await restore(); }
    });
  }
}

test("the language switch changes only the signed-in learner's locale", async () => {
  const { restore } = await isolate("lg-learner-locale-");
  try {
    const store = await import("../../services/productStore");
    const { POST } = await import("../../app/api/me/locale/route");
    const me = await import("../../app/api/me/profile/route");
    const submit = (locale: string) => POST(jsonRequest("POST", "https://settings.example.test/api/me/locale", { locale }));
    assert.equal((await submit("zh-CN")).status, 401);
    const learner = await store.registerUser({ email: "locale@example.test", password: PASSWORD, locale: "en-GB" });
    await store.verifyEmailToken(await store.issueEmailVerificationToken(learner.id));
    setCookie(SESSION_COOKIE, (await store.createSession(learner.id)).token);
    const profile = async () => (await (await me.GET()).json()).user;
    const before = await profile();
    assert.equal((await submit("invalid")).status, 400);
    assert.deepEqual(await profile(), before);
    for (const locale of ["zh-CN", "zh-CN", "en-GB"]) {
      assert.deepEqual(await (await submit(locale)).json(), { ok: true, locale });
      assert.deepEqual(await profile(), { ...before, locale });
    }
  } finally { await restore(); }
});

for (const endpoint of ["me/locale", "me/profile", "my-learning/settings"]) {
  for (const reason of ["disabled", "deactivated"]) {
    test(`${endpoint} rejects a write after the signed-in account is ${reason}`, async () => {
      const { restore } = await isolate("profile-state-");
      try {
        const store = await import("../../services/productStore");
        const user = await store.registerUser({ email: "before@example.test", password: PASSWORD, locale: "en-GB", nickname: "Reader" });
        await store.verifyEmailToken(await store.issueEmailVerificationToken(user.id));
        setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
        const locale = endpoint === "me/locale";
        const handler = locale ? (await import("../../app/api/me/locale/route")).POST
          : endpoint === "me/profile" ? (await import("../../app/api/me/profile/route")).PATCH
          : (await import("../../app/api/my-learning/settings/route")).PATCH;
        const request = jsonRequest(locale ? "POST" : "PATCH", "https://settings.example.test/api/" + endpoint,
          locale ? { locale: "zh-CN" } : { nickname: "Later" });
        const json = request.json.bind(request);
        const read = async () => (await store.ensureProductData()).users.find(u => u.id === user.id);
        let before: Awaited<ReturnType<typeof read>> = undefined;
        // Pause at the request body to put the status change between authentication and the write.
        request.json = async () => {
          await store.editProductData(data => {
            const current = data.users.find(u => u.id === user.id);
            assert.ok(current);
            if (reason === "disabled") current.status = "disabled";
            else current.deactivatedAt = new Date().toISOString();
          });
          before = await read();
          return json();
        };
        const response = await handler(request);
        assert.ok(before);
        assert.equal(response.status, 401);
        assert.equal((await response.json()).ok, false);
        assert.deepEqual(await read(), before);
      } finally { await restore(); }
    });
  }
}
