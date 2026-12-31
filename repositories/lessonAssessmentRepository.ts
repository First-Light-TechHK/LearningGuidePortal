import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AssessmentKind, SavedAssessment } from "@/contracts/lesson-assessment";
import { APPLICATION_EVALUATION_LEASE_MS, AssessmentError } from "@/contracts/lesson-assessment";
import { readPrivateText } from "@/repositories/readPrivateText";
import { systemRoot } from "@/services/fileStore";
import { persistenceEnabled } from "@/services/persistence/config";
import { ensureSchema, getPool, query } from "@/services/persistence/db";
import { isManagedEnvironment } from "@/services/runtimeConfig";

import type { AssessmentStep, EvaluationRow } from "@/services/ksTutorClient";
import type { ApplicationAssessmentRequest } from "@/contracts/application-assessment";

export type AssessmentJob = {
  userId: string; courseId: string; requestId: string;
  contentLanguage: string; discipline?: ApplicationAssessmentRequest["discipline"];
  dueAt: string; expiresAt: string; attempts: number; preparations: number;
  leaseId?: string; issues: string[]; accepted: EvaluationRow[]; reviewReason?: string;
  recovery?: { retryAt?: string };
  providerFailure?: {
    category: NonNullable<AssessmentStep["failureCategory"]>;
    policy: NonNullable<AssessmentStep["recoveryPolicy"]>;
    scope?: string;
    failedAt: number;
    retryAt?: string;
    resetAt?: number;
  };
  resume?: { eventId: string; expectedVersion: number; attempts: number; preparations: number };
};
export type JobRecord = SavedAssessment & { assessmentJob: AssessmentJob };
export type InternalRecord = SavedAssessment & {
  // A terminal checkpoint has no dueAt. Even an older worker will skip it.
  assessmentJob?: Omit<AssessmentJob, "dueAt"> & { dueAt?: string };
  teaching?: Record<string, unknown>;
};
export function publicAssessment(record:InternalRecord):SavedAssessment {
  const visible={...record};
  const job = record.assessmentJob;
  delete visible.assessmentJob;
  delete visible.teaching;
  if (record.evaluation?.progress) {
    const evaluation = visible.evaluation = { ...record.evaluation };
    delete evaluation.recovery;
    delete evaluation.delayed;
    if (evaluation.status === "failed" && job?.recovery && !job.resume && !job.dueAt && !job.leaseId &&
        !job.providerFailure && Array.isArray(job.issues) && !job.issues.includes("provider_403")) {
      evaluation.recovery = job.recovery.retryAt ? { retryAt: job.recovery.retryAt } : {};
    }
    if (evaluation.status === "pending") {
      const now = Date.now();
      const due = Date.parse(job?.dueAt ?? record.updatedAt);
      const late = job?.leaseId ? now >= due : now >= due + APPLICATION_EVALUATION_LEASE_MS;
      if (late || (job && now >= Date.parse(job.expiresAt))) evaluation.delayed = true;
    }
  }
  return visible;
}

type Stored = { record: InternalRecord; lastEventId: string; payloadHash: string };
const identity = (userId: string, courseId: string) => createHash("sha256").update(JSON.stringify([userId, courseId])).digest("hex");
/** Preserve the original unqualified key for historical records. */
function assessmentStorageId(lessonId: string, contentLanguage?: string, questionId?: string) {
  const storedQuestionId = questionId === "legacy" ? undefined : questionId;
  if (storedQuestionId) return JSON.stringify([lessonId, contentLanguage ?? null, storedQuestionId]);
  return contentLanguage ? JSON.stringify([lessonId, contentLanguage]) : lessonId;
}
function localPath(userId: string, courseId: string) {
  if (isManagedEnvironment() || !["local", "fs", "filesystem"].includes((process.env.STORAGE_BACKEND || "").toLowerCase())) throw new AssessmentError("ASSESSMENT_UNAVAILABLE", 503);
  return path.join(systemRoot(), "lesson_assessments", identity(userId, courseId) + ".json");
}
async function localRead(file: string): Promise<Stored[]> {
  let raw = "";
  try {
    await readPrivateText(file, text => { raw = text; });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return JSON.parse(raw);
}
type AssessmentScope = {
  lessonId: string; kind: AssessmentKind; contentLanguage?: string; questionId?: string; includeLegacy?: boolean;
};

/** Full course for the overview, or one attempt plus its possible unqualified
 * predecessor in the same statement. The historical key belongs to question one only. */
export async function listLessonAssessments(userId: string, courseId: string, scope?: AssessmentScope): Promise<SavedAssessment[]> {
  const question = scope?.questionId === "legacy" ? undefined : scope?.questionId;
  const legacy = scope?.includeLegacy && scope.contentLanguage && question === undefined;
  const keys = scope && [assessmentStorageId(scope.lessonId, scope.contentLanguage, question)];
  if (legacy && keys) keys.push(scope.lessonId);
  const rows = persistenceEnabled()
    ? (await query<{ record: InternalRecord }>(
        `SELECT record FROM lesson_assessments WHERE user_id=$1 AND course_id=$2 AND NOT (record ? 'tutorSession')
         ${scope ? "AND kind=$3 AND lesson_id=ANY($4::text[])" : ""}`,
        scope ? [userId, courseId, scope.kind, keys] : [userId, courseId])).rows
    : await localRead(localPath(userId, courseId));
  return rows.filter(({ record }) => !("tutorSession" in record) && (!scope ||
    (record.lessonId === scope.lessonId && record.kind === scope.kind && record.applicationQuestionId === question &&
      (record.contentLanguage === scope.contentLanguage || (legacy && record.contentLanguage === undefined)))))
    .map(({ record }) => publicAssessment(record));
}

export async function dueAssessments(now: string, limit = 6): Promise<JobRecord[]> {
  if (persistenceEnabled()) {
    const rows=await query<{record:JobRecord}>(`SELECT record FROM lesson_assessments
      WHERE kind='application' AND record ? 'assessmentJob' AND record->'evaluation'->>'status'='pending'
        AND record->'assessmentJob'->>'dueAt' <= $1
      ORDER BY record->'assessmentJob'->>'dueAt' LIMIT $2`, [now,limit]);
    return rows.rows.map(row=>row.record);
  }
  const folder=path.dirname(localPath("",""));
  let files:string[];
  try { files=await readdir(folder); }
  catch(error){ if((error as NodeJS.ErrnoException).code==="ENOENT")return []; throw error; }
  const result:JobRecord[]=[];
  for(const name of files){
    if(!/^[0-9a-f]{64}\.json$/.test(name))continue;
    let records:Stored[];
    try { records=await localRead(path.join(folder,name)); }
    catch { console.warn(JSON.stringify({event:"assessment_store_unreadable"})); continue; }
    if(!Array.isArray(records))continue;
    for(const {record} of records){
      const job=record.assessmentJob;
      if(record.evaluation?.status==="pending" && job?.dueAt && job.dueAt<=now && identity(job.userId,job.courseId)+".json"===name)result.push(record as JobRecord);
      if(result.length>=limit)return result;
    }
  }
  return result;
}

export async function readTutorSession(userId: string, courseId: string, lessonId: string, contentLanguage?: string, questionId?: string) {
  const storageLessonId = assessmentStorageId(lessonId, contentLanguage, questionId);
  const row = persistenceEnabled()
    ? (await query<Stored>("SELECT record FROM lesson_assessments WHERE user_id=$1 AND course_id=$2 AND lesson_id=$3 AND kind='application'", [userId, courseId, storageLessonId])).rows[0]
    : (await localRead(localPath(userId, courseId))).find(item => item.record.lessonId === lessonId && item.record.kind === "application" && assessmentStorageId(item.record.lessonId, item.record.contentLanguage, item.record.applicationQuestionId) === storageLessonId);
  return row?.record;
}
const SUBMISSION_LIMIT = 5;
const SUBMISSION_WINDOW = 60_000;

// Only the first persisted claim counts. Worker retries keep their evaluation ID.
function newSubmission(record: SavedAssessment, existing?: Stored) {
  return record.evaluation?.status === "pending" && record.evaluation.id !== existing?.record.evaluation?.id &&
    record.attempt.kind === "application" && record.attempt.phase === "evaluating";
}

export function checkSubmissionWindow(times: number[], now: number) {
  const active = times.filter(t => t > now - SUBMISSION_WINDOW).sort((a, b) => b - a);
  if (active.length >= SUBMISSION_LIMIT) {
    throw new AssessmentError("ASSESSMENT_RATE_LIMITED", 429, "rateLimited", active[SUBMISSION_LIMIT - 1] + SUBMISSION_WINDOW - now);
  }
}

export async function saveLessonAssessment(userId: string, courseId: string, lessonId: string, kind: AssessmentKind, expectedVersion: number, clientEventId: string, payloadHash: string, record: SavedAssessment, draft?: { replacing?: string }): Promise<SavedAssessment> {
  function validate(existing?: Stored) {
    if (existing?.lastEventId === clientEventId) {
      if (existing.payloadHash !== payloadHash) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
      return existing.record;
    }
    if ((existing?.record.version || 0) !== expectedVersion) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
    if (draft) {
      const evaluation = existing?.record.evaluation;
      if (draft.replacing !== undefined && evaluation?.id !== draft.replacing)
        throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
      if (evaluation?.status === "pending") {
        const active = evaluation.progress
          ? draft.replacing === undefined
          : Date.now() - Date.parse(evaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS;
        if (active) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
      }
    }
    return null;
  }
  // Authored alternate languages share a lesson UUID, but their attempts and
  // optimistic versions are independent. Existing default/legacy rows retain their key.
  const storageLessonId = assessmentStorageId(lessonId, record.contentLanguage, record.applicationQuestionId);
  if (persistenceEnabled()) {
    await ensureSchema();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify([userId, courseId, storageLessonId, kind])]);
      const rows = await client.query<Stored>('SELECT record, last_event_id AS "lastEventId", payload_hash AS "payloadHash" FROM lesson_assessments WHERE user_id=$1 AND course_id=$2 AND lesson_id=$3 AND kind=$4', [userId, courseId, storageLessonId, kind]);
      const duplicate = validate(rows.rows[0]);
      if (!duplicate && newSubmission(record, rows.rows[0])) {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["assessment-submit", userId, courseId])]);
        const now = Date.now();
        const recent = await client.query<{ at: string }>(`SELECT s->>'submittedAt' AS at
          FROM lesson_assessments a CROSS JOIN LATERAL jsonb_array_elements(a.record->'submissions') AS s
          WHERE a.user_id=$1 AND a.course_id=$2 AND a.kind='application' AND s->>'submittedAt' > $3
          ORDER BY at DESC LIMIT $4`, [userId, courseId, new Date(now - SUBMISSION_WINDOW).toISOString(), SUBMISSION_LIMIT]);
        checkSubmissionWindow(recent.rows.map(row => Date.parse(row.at)), now);
      }
      if (!duplicate) await client.query(`INSERT INTO lesson_assessments (user_id,course_id,lesson_id,kind,version,last_event_id,payload_hash,record) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
        ON CONFLICT (user_id,course_id,lesson_id,kind) DO UPDATE SET version=EXCLUDED.version,last_event_id=EXCLUDED.last_event_id,payload_hash=EXCLUDED.payload_hash,record=EXCLUDED.record`, [userId, courseId, storageLessonId, kind, record.version, clientEventId, payloadHash, JSON.stringify(record)]);
      await client.query("COMMIT"); return duplicate || record;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  const file = localPath(userId, courseId);
  return withAssessmentFileLock(file, async () => {
    const all = await localRead(file), index = all.findIndex(row => row.record.lessonId === lessonId && row.record.kind === kind && assessmentStorageId(row.record.lessonId, row.record.contentLanguage, row.record.applicationQuestionId) === storageLessonId);
    const duplicate = validate(all[index]); if (duplicate) return duplicate;
    if (newSubmission(record, all[index])) {
      checkSubmissionWindow(all.flatMap(row => row.record.submissions?.map(s => Date.parse(s.submittedAt)) ?? []), Date.now());
    }
    const stored = { record, lastEventId: clientEventId, payloadHash };
    if (index < 0) all.push(stored); else all[index] = stored;
    await replaceAssessmentFile(file, JSON.stringify(all));
    return record;
  });
}

export async function withAssessmentFileLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const lock = file + ".lock";
  await mkdir(path.dirname(file), { recursive: true });
  const started = Date.now(); let handle;
  while (!handle) {
    try { handle = await open(lock, "wx"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() - started > 5000) throw error; await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  try { return await operation(); }
  finally { await handle.close(); await unlink(lock); }
}

export async function replaceAssessmentFile(file: string, text: string) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try { await writeFile(temporary, text, { mode: 0o600 }); await rename(temporary, file); }
  finally { await unlink(temporary).catch(() => undefined); }
}
