import type { PoolClient } from "pg";
import type { StudyProgressInput } from "@/contracts/knowledge-progress";
import type { ProductStudyEvent, ProductStudyRecord } from "@/contracts/product";
import type { BookmarkView } from "./learnerReads";
import { lockStudy, productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

export type StudyEventRows = BookmarkView & { studyEvents: ProductStudyEvent[]; duplicateEvent: boolean };

type EventTarget = Pick<StudyProgressInput, "event" | "lessonId" | "clientEventId">;
type EventChange = { result: ProductStudyRecord | null; event?: undefined }
  | { result: ProductStudyRecord; event: ProductStudyEvent };

const coverage = rowCoverage(["users", "courses", "entitlements", "studyRecords", "studyEvents", "adminCatalogueSnapshot"], "$3");

async function readEventRows(client: PoolClient, userId: string, courseId: string, target: EventTarget, indexed: boolean) {
  const records = indexed ? `
      SELECT stored.payload FROM study_record_keys AS key
      JOIN orm_rows AS stored ON stored.table_name='studyRecords'
        -- Probe the default-collation primary key, then require byte-exact identity.
        AND stored.id=key.record_id COLLATE "default" AND stored.id=key.record_id
      WHERE key.user_id=$1 AND key.course_id=$2 FOR UPDATE OF stored` : `
      SELECT payload FROM orm_rows WHERE table_name='studyRecords'
        AND payload->>'userId'=$1 AND payload->>'courseId'=$2 LIMIT 2 FOR UPDATE`;
  const existingEvent = indexed ? `
      (payload->>'userId') COLLATE "C"=$1 AND (payload->>'clientEventId') COLLATE "C"=$4
      AND jsonb_typeof(payload->'userId')='string' AND jsonb_typeof(payload->'clientEventId')='string'
      AND study_indexable_key(payload->>'userId') AND study_indexable_key(payload->>'clientEventId')` : `
      payload->>'userId'=$1 AND payload->'userId'=to_jsonb($1::text)
      AND payload->>'clientEventId'=$4 AND payload->'clientEventId'=to_jsonb($4::text)`;
  // Progress consumes the last non-open activity. Completion consumes any
  // earlier completion. Older or incomplete history needs the original rebuild.
  const { rows } = await client.query<StudyEventRows>(`
    WITH records AS MATERIALIZED (${records})
    SELECT catalogue AS "adminCatalogueSnapshot",
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='courses' AND id=$2) AS courses,
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='entitlements' AND payload->>'userId'=$1 AND (
        payload->>'scope' IS DISTINCT FROM 'course'
        OR COALESCE(jsonb_typeof(payload->'scopeId'), 'null') NOT IN ('string', 'null')
        OR COALESCE(NULLIF(payload->>'scopeId', ''), payload->>'courseId')=$2
      ) ORDER BY study_position NULLS LAST, id COLLATE "C") AS entitlements,
      ARRAY(SELECT payload FROM records) AS "studyRecords",
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='studyEvents'
        AND payload->>'userId'=$1 AND payload->>'courseId'=$2
        AND payload->>'lessonId'=$5 AND payload->'lessonId'=to_jsonb($5::text)
        AND CASE WHEN $6::boolean THEN payload->>'event'='complete'
            ELSE payload->>'event' IS DISTINCT FROM 'open' END
        ORDER BY study_position DESC, id COLLATE "C" DESC LIMIT 1) AS "studyEvents",
      EXISTS(SELECT FROM orm_rows WHERE table_name='studyEvents' AND ${existingEvent}) AS "duplicateEvent"
    FROM product_row_state WHERE ${coverage} AND auth_ready
      AND EXISTS (SELECT FROM auth_users WHERE id=$1)
      ${indexed ? `AND NOT EXISTS (
        SELECT FROM orm_rows WHERE table_name='studyRecords'
          AND payload->>'userId'=$1 AND payload->>'courseId'=$2
          AND NOT EXISTS (SELECT FROM study_record_keys WHERE record_id=orm_rows.id AND user_id=$1 AND course_id=$2)
      )` : ""}
      AND NOT EXISTS (
        SELECT FROM orm_rows WHERE table_name='studyEvents'
          AND payload->>'userId'=$1 AND payload->>'courseId'=$2
          AND (NOT EXISTS (SELECT FROM records) OR study_position IS NULL
            OR jsonb_typeof(payload->'userId') <> 'string' OR jsonb_typeof(payload->'courseId') <> 'string'
            OR payload->'accessContext' IS DISTINCT FROM '"entitled"'::jsonb)
      )`, [userId, courseId, requiredMigrations, target.clientEventId, target.lessonId, target.event === "complete"]);
  const view = rows[0];
  const course = view?.courses[0];
  if (!course || course.id !== courseId || !course.category || course.adminHidden ||
    view.entitlements.some(grant => grant.userId !== userId) || view.studyRecords.length > 1 ||
    view.studyRecords.some(record => record.userId !== userId || record.courseId !== courseId || record.accessContext !== "entitled")) return undefined;
  return view;
}

// $1 and $2 are the event id and payload. Only a saved record may emit the event.
function recordMutation(previous: ProductStudyRecord | undefined, record: ProductStudyRecord) {
  if (!previous) {
    return {
      sql: `INSERT INTO orm_rows(table_name,id,payload,study_position)
        VALUES ('studyRecords',$3,$4::jsonb,(SELECT COALESCE(MIN(study_position),0)-1
          FROM orm_rows WHERE table_name='studyRecords')) RETURNING id`,
      values: [record.id, record],
    };
  }
  if (previous.id !== record.id) throw new Error("Study record identity changed");
  // The projection retains references for fields it did not modify, so old
  // bookmark fields and other unchanged payload never travel back to PG.
  const changed = Object.fromEntries(Object.entries(record).filter(([field, value]) =>
    value !== undefined && value !== previous[field as keyof ProductStudyRecord]));
  const removed = Object.keys(previous).filter(field =>
    !Object.hasOwn(record, field) || record[field as keyof ProductStudyRecord] === undefined);
  if (!Object.keys(changed).length && !removed.length) return { sql: "SELECT 1", values: [] };
  return {
    sql: `UPDATE orm_rows SET payload=(payload - $7::text[]) || $4::jsonb, updated_at=NOW()
      WHERE table_name='studyRecords' AND id=$3 AND payload->>'userId'=$5 AND payload->>'courseId'=$6
      RETURNING id`,
    values: [record.id, changed, record.userId, record.courseId, removed],
  };
}

export function writeStudyEventRows(userId: string, courseId: string, target: EventTarget,
  prepare: (view: StudyEventRows) => EventChange | undefined) {
  if (!validRowKey(courseId) || !validRowKey(target.clientEventId) || !validRowKey(target.lessonId)) return undefined;
  // A client event is unique per learner across courses. The course lock also
  // serializes with writes to that learner's course record.
  return productRowTransaction("user", userId, async client => {
    await lockStudy(client, userId, courseId);
    const canIndex = [userId, courseId, target.clientEventId].every(key => Buffer.byteLength(key) <= 1024);
    const indexed = canIndex && (await client.query<{ ready: boolean }>(`
      SELECT to_regclass('study_record_keys') IS NOT NULL
        AND to_regclass('orm_study_event_business_key') IS NOT NULL AS ready`)).rows[0].ready;
    const view = await readEventRows(client, userId, courseId, target, indexed);
    if (!view) return undefined;
    const change = prepare(view);
    if (!change?.event) return change;
    const { event, result: record } = change;
    if (view.duplicateEvent || event.userId !== userId || event.courseId !== courseId ||
      event.clientEventId !== target.clientEventId || record.userId !== userId || record.courseId !== courseId) {
      throw new Error("Study event identity mismatch");
    }
    const mutation = recordMutation(view.studyRecords[0], record);
    // The existing partial index supplies the maximum. Only same-user appends
    // require a distinct ordinal because histories are projected per learner.
    const saved = await client.query(`WITH saved_record AS (${mutation.sql})
      INSERT INTO orm_rows(table_name,id,payload,study_position)
      SELECT 'studyEvents',$1,$2::jsonb,(SELECT COALESCE(MAX(study_position),0)+1
        FROM orm_rows WHERE table_name='studyEvents') FROM saved_record`, [event.id, event, ...mutation.values]);
    if (saved.rowCount !== 1) throw new Error("Study record or event was not persisted");
    return change;
  });
}
