import assert from "node:assert/strict";
import { test } from "node:test";
import { clearCookies, isolate, jsonRequest, PASSWORD, SESSION_COOKIE, setCookie } from "../io/harness";

const profileUrl = "https://settings.example.test/api/me/profile";

test("profile saves a valid educational background independently of legacy interests", async () => {
  const { restore } = await isolate("lg-educational-background-");
  try {
    const { POST: register } = await import("../../app/api/auth/register/route");
    const { GET, PATCH } = await import("../../app/api/me/profile/route");
    const { PATCH: patchSettings } = await import("../../app/api/my-learning/settings/route");
    const registered = await register(jsonRequest("POST", "https://settings.example.test/api/auth/register", {
      email: "educational-background@example.test", password: PASSWORD, nickname: "Learner",
      locale: "en-GB", termsAccepted: true,
    }));
    assert.equal(registered.status, 200);
    setCookie(SESSION_COOKIE, registered.cookies.get(SESSION_COOKIE)!.value);
    const profile = { nickname: "Learner", locale: "en-GB", country: "GB", education: "Undergraduate" };
    const readProfile = async () => {
      const response = await GET();
      assert.equal(response.status, 200);
      return (await response.json()).user;
    };
    const patch = (update: Record<string, unknown>) => PATCH(jsonRequest("PATCH", profileUrl, { ...profile, ...update }));

    assert.equal((await patch({ areasOfInterest: ["History", "Science"] })).status, 200);
    assert.equal((await readProfile()).educationalBackground, null);

    const saved = { category: "science", field: "computerScience" };
    const response = await patch({ educationalBackground: saved });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).user.educationalBackground, saved);
    assert.deepEqual((await readProfile()).educationalBackground, saved);
    assert.deepEqual((await readProfile()).areasOfInterest, ["History", "Science"]);

    for (const educationalBackground of [
      { category: "humanities", field: "computerScience" },
      { category: "science" },
      { category: "unknown", field: "other" },
    ]) {
      const invalid = await patch({ educationalBackground, nickname: "Rejected Update" });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).code, "EDUCATIONAL_BACKGROUND_INVALID");
    }
    assert.equal((await readProfile()).nickname, "Learner");
    assert.deepEqual((await readProfile()).educationalBackground, saved);

    const legacy = await patchSettings(jsonRequest("PATCH", "https://settings.example.test/api/my-learning/settings",
      { ...profile, nickname: "Renamed Learner", areasOfInterest: ["Arts"] }));
    assert.equal(legacy.status, 200);
    assert.deepEqual((await readProfile()).educationalBackground, saved);
    assert.equal((await readProfile()).education, "Undergraduate");
    assert.deepEqual((await readProfile()).areasOfInterest, ["Arts"]);

    assert.equal((await patch({ educationalBackground: { category: "humanities", field: "other" } })).status, 200);
    assert.deepEqual((await readProfile()).educationalBackground, { category: "humanities", field: "other" });
    assert.equal((await patch({ educationalBackground: null })).status, 200);
    assert.equal((await readProfile()).educationalBackground, null);
    assert.deepEqual((await readProfile()).areasOfInterest, ["Arts"]);
    clearCookies();
    assert.equal((await patch({ educationalBackground: saved })).status, 401);
  } finally {
    await restore();
  }
});
