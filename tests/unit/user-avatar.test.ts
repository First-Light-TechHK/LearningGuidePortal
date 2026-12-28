import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { AvatarChanged, avatarVersion } from "@/services/avatar";
import test from "node:test";
import { isolate } from "../io/harness";
import { editProductData, productDir } from "@/repositories/productRepository";
import { getUserAvatar, getUserById, publicUser, removeUserAvatar, saveUserAvatar, updateUserProfile } from "@/services/productStore";

test("file avatars preserve a legacy image, unrelated files and concurrent profile changes", async () => {
  const { restore } = await isolate("lg-avatar-");
  try {
    const createdAt = "2026-01-01T00:00:00Z";
    const key = "avatars/a_b.png", other = "avatars/acb.png";
    const old = path.join(productDir(), key);
    const peer = path.join(productDir(), other);
    await mkdir(path.dirname(old), { recursive: true });
    await writeFile(old, "before");
    await writeFile(peer, "peer");
    await editProductData(data => {
      for (const [id, avatarPath] of [["a_b", key], ["acb", other]]) {
        data.users.push({ id, avatarPath, nickname: id, role: "student", status: "active", locale: "en-GB",
          avatarContentType: "image/png", email: id + "@example.test", passwordHash: null,
          createdAt, emailVerifiedAt: createdAt });
      }
    });
    const picture = (body: string) => ({ buffer: Buffer.from(body), contentType: "image/png" });
    assert.deepEqual(await getUserAvatar("a_b"), picture("before"));
    const originalVersion = avatarVersion((await getUserById("a_b"))!);
    assert.notEqual(avatarVersion({ id: "a_b" }), avatarVersion({ id: "acb" }));
    await Promise.all([
      updateUserProfile({ userId: "a_b", country: "JP" }),
      saveUserAvatar("a_b", Buffer.from("first"), "image/png"),
      saveUserAvatar("a_b", Buffer.from("second"), "image/png"),
    ]);
    const saved = await getUserById("a_b");
    assert.equal(saved?.country, "JP");
    await assert.rejects(removeUserAvatar("a_b", originalVersion), AvatarChanged);
    await assert.rejects(saveUserAvatar("a_b", Buffer.from("stale"), "image/png", originalVersion), AvatarChanged);
    assert.ok(["first", "second"].includes((await getUserAvatar("a_b"))!.buffer.toString()));
    assert.equal(JSON.stringify(publicUser(saved!)).includes("avatars/"), false);
    await assert.rejects(readFile(old), { code: "ENOENT" });
    await Promise.all([removeUserAvatar("a_b"), removeUserAvatar("a_b")]);
    assert.equal(await getUserAvatar("a_b"), null);
    assert.deepEqual(await getUserAvatar("acb"), picture("peer"));
    await editProductData(data => {
      const bad = data.users.find(user => user.id === "a_b")!;
      bad.avatarPath = other;
      bad.avatarContentType = "image/png";
    });
    await assert.rejects(removeUserAvatar("a_b"));
    await assert.rejects(getUserAvatar("a_b"));
    assert.equal((await readFile(peer)).toString(), "peer");
    await rm(peer);
    await mkdir(peer);
    await assert.rejects(getUserAvatar("acb"), { code: "EISDIR" });
  } finally { await restore(); }
});
