import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { systemRoot } from "@/services/fileStore";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { appEnvironment, isManagedEnvironment } from "@/services/runtimeConfig";
import { replaceAssessmentFile, withAssessmentFileLock, type InternalRecord } from "./lessonAssessmentRepository";

// The last verified provider observation for this course release, shared by
// workers. No learner identity, model output, endpoint or credential is stored.
// A success is dated at dispatch, a rejection at receipt. A late reply to an
// older request cannot lift an outage observed while that request was running.
export type ProviderObservation = { at: number; scope: string; available: boolean };
function keyOf(record: InternalRecord) {
  const e = record.evaluation;
  const source = e?.courseSource;
  const key = createHash("sha256").update(JSON.stringify([
    appEnvironment(), source?.courseId ?? record.assessmentJob?.courseId, source?.courseVersionId, e?.releaseId,
  ])).digest("hex");
  return "assessment_availability/" + key + ".json";
}
function localFile(key: string) {
  if (isManagedEnvironment() || !["local","fs","filesystem"].includes((process.env.STORAGE_BACKEND || "").toLowerCase()))
    throw new Error("Missing assessment storage");
  return path.join(systemRoot(), key);
}

async function load(key: string): Promise<ProviderObservation | undefined> {
  let text: string | undefined;
  if (persistenceEnabled()) {
    text = (await query<{content: string}>("SELECT content FROM app_files WHERE path=$1", [key])).rows[0]?.content;
  } else {
    try { text = await readFile(localFile(key), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (text === undefined) return undefined;
  const state = JSON.parse(text);
  if (!Number.isSafeInteger(state?.at) || typeof state.available !== "boolean" ||
      typeof state.scope !== "string" || !/^[0-9a-f]{64}$/.test(state.scope)) throw new Error("Invalid provider status");
  return state;
}

export async function readProviderObservation(record: InternalRecord) {
  return load(keyOf(record));
}

export async function observeProvider(record: InternalRecord, event: ProviderObservation) {
  const key = keyOf(record);
  const text = JSON.stringify(event);
  if (persistenceEnabled()) {
    await query(`INSERT INTO app_files (path, storage, content, byte_size, content_type)
      VALUES ($1,'db',$2,$3,'application/json')
      ON CONFLICT (path) DO UPDATE SET content=EXCLUDED.content, byte_size=EXCLUDED.byte_size, updated_at=NOW()
      WHERE (app_files.content::jsonb->>'at')::bigint < $4
         OR ((app_files.content::jsonb->>'at')::bigint = $4 AND NOT $5::boolean)`,
      [key, text, Buffer.byteLength(text), event.at, event.available]);
    return;
  }
  const file = localFile(key);
  await withAssessmentFileLock(file, async () => {
    const prior = await load(key);
    if (!prior || prior.at < event.at || (prior.at === event.at && !event.available))
      await replaceAssessmentFile(file, text);
  });
}
