import type { PoolClient } from "pg";
import type { Locale } from "@/lib/i18n/config";
import type { StudyProgressInput } from "@/contracts/knowledge-progress";
import type { ProductData, ProductStudyRecord, ProductUser, ProductStudyEvent } from "@/contracts/product";
import { requiredMigrations as migrations, rowCoverage } from "./rowCoverage";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import type { BookmarkView } from "./learnerReads";
import { lockStudy, productRowTransaction, validRowKey } from "./productRowTransaction";
import { saveUserRow } from "./profileRows";

export type IndexedStudyView = BookmarkView & Pick<ProductData, "users" | "studyEvents"> & { duplicateEvent: boolean };
export type IndexedStudyChange<T> = {
  result: T;
  user?: ProductUser;
  record?: ProductStudyRecord;
  event?: ProductStudyEvent;
};

type EventTarget = Pick<StudyProgressInput, "event" | "lessonId" | "clientEventId">;
type HistoryRequest = { event?: EventTarget };


// A preview or a history with no surviving record requires the original
// reconstruction from orders and events. Ordinary saves need no event bodies.
const simpleHistory = `AND NOT EXISTS (
  SELECT FROM orm_rows WHERE table_name='studyEvents'
    AND payload->>'userId'=$1 AND payload->>'courseId'=$2
    AND (NOT EXISTS (SELECT FROM records) OR study_position IS NULL
      OR jsonb_typeof(payload->'userId') <> 'string' OR jsonb_typeof(payload->'courseId') <> 'string'
      OR payload->'accessContext' IS DISTINCT FROM '"entitled"'::jsonb)
)`;

// Mode selection needs the ordered positions across lessons. A progress write
// only needs the last non-open activity in this lesson. Completing it checks
// for ANY previous completion, even when a later activity intervened.
const account = `, ARRAY(SELECT auth_user_value(u) FROM auth_users u WHERE u.id=$1) AS users`;
const lessonEvents = `FROM orm_rows WHERE table_name='studyEvents'
      AND payload->>'userId'=$1 AND payload->>'courseId'=$2`;
const modeHistory = `${account}, ARRAY(SELECT CASE WHEN study_position IS NOT NULL THEN payload END
      ${lessonEvents} ORDER BY study_position, id COLLATE "C") AS "studyEvents", false AS "duplicateEvent"`;
const eventHistory = `${account}, ARRAY(SELECT payload ${lessonEvents}
      AND payload->>'lessonId'=$5 AND payload->'lessonId'=to_jsonb($5::text)
      AND CASE WHEN $6::boolean THEN payload->>'event'='complete'
               ELSE payload->>'event' IS DISTINCT FROM 'open' END
      ORDER BY study_position DESC, id DESC LIMIT 1) AS "studyEvents",
    EXISTS(SELECT FROM orm_rows WHERE table_name='studyEvents' AND payload->>'userId'=$1
      AND payload->'userId'=to_jsonb($1::text) AND payload->>'clientEventId'=$4
      AND payload->'clientEventId'=to_jsonb($4::text)) AS "duplicateEvent"`;

// Only prune explicit course grants whose target can be interpreted without
// legacy coercion. The application still decides category, wildcard and expiry.
const potentialStudyGrant = `payload->>'scope' IS DISTINCT FROM 'course'
  OR COALESCE(jsonb_typeof(payload->'scopeId'), 'null') NOT IN ('string', 'null')
  OR COALESCE(NULLIF(payload->>'scopeId', ''), payload->>'courseId')=$2`;

/** One statement observes the marker, permissions, course and position together. */
export function readStudySlice(userId: string, courseId: string, client?: PoolClient): Promise<BookmarkView | undefined>;
export function readStudySlice(userId: string, courseId: string, client: PoolClient | undefined,
  command: HistoryRequest): Promise<IndexedStudyView | undefined>;
export async function readStudySlice(userId: string, courseId: string, client?: PoolClient,
  command?: HistoryRequest) {
  if (!persistenceEnabled() || !validRowKey(userId) || !validRowKey(courseId)) return undefined;
  const sql = `WITH records AS MATERIALIZED (
    SELECT payload FROM orm_rows WHERE table_name='studyRecords'
      AND payload->>'userId'=$1 AND payload->>'courseId'=$2 LIMIT 2 ${client ? "FOR UPDATE" : ""}
  )
  SELECT catalogue AS "adminCatalogueSnapshot",
    ARRAY(SELECT payload FROM orm_rows WHERE table_name='courses' AND id=$2) AS courses,
    ARRAY(SELECT payload FROM orm_rows WHERE table_name='entitlements' AND payload->>'userId'=$1
      AND (${potentialStudyGrant})
      ORDER BY study_position NULLS LAST, id COLLATE "C") AS entitlements,
    ARRAY(SELECT payload FROM records) AS "studyRecords"
    ${command?.event ? eventHistory : command ? modeHistory : ""}
  FROM product_row_state WHERE ${rowCoverage(["users","courses","entitlements","studyRecords","studyEvents","adminCatalogueSnapshot"], "$3")}
    ${command ? "AND auth_ready" : ""}
    ${client && (!command || command.event) ? simpleHistory : ""}`;
  const args = command?.event
    ? [userId, courseId, migrations, command.event.clientEventId, command.event.lessonId, command.event.event === "complete"]
    : [userId, courseId, migrations];
  const { rows } = client ? await client.query<IndexedStudyView>(sql, args) : await query<IndexedStudyView>(sql, args);
  const view = rows[0];
  const course = view?.courses[0];
  if (!course || course.id !== courseId || !course.category || course.adminHidden ||
      view.entitlements.some(g => g.userId !== userId) || view.studyRecords.length > 1 ||
      view.studyRecords.some(r => r.userId !== userId || r.courseId !== courseId ||
        ((client || command) && r.accessContext !== "entitled"))) return undefined;
  if (command && (view.users.length !== 1 || view.users[0].id !== userId ||
    (!view.studyRecords.length && view.studyEvents.length > 0) ||
    view.studyEvents.some(e => !e || e.userId !== userId || e.courseId !== courseId || e.accessContext !== "entitled"))) {
    return undefined;
  }
  return view;
}

export function readIndexedStudy(userId: string, courseId: string) {
  return readStudySlice(userId, courseId, undefined, {});
}

type BookmarkTarget = { language: Locale; lessonId: string };

function isBookmarkMap(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function saveStudyRecord(client: PoolClient, view: BookmarkView, record: ProductStudyRecord,
  bookmark?: BookmarkTarget) {
  const previous = view.studyRecords[0];
  if (previous && previous.id !== record.id) throw new Error("Study record identity changed");
  let result;
  if (!previous) {
    result = await client.query(`INSERT INTO orm_rows(table_name,id,payload) VALUES ('studyRecords',$1,$2::jsonb)`,
      [record.id, record]);
  } else {
    // Study commands copy the locked record and replace the fields they change.
    // Leave the other fields in PostgreSQL, including untouched bookmark maps.
    const changed = Object.fromEntries(Object.entries(record).filter(([field, value]) =>
      value !== undefined && value !== previous[field as keyof ProductStudyRecord]));
    const removed = Object.keys(previous).filter(field =>
      !Object.hasOwn(record, field) || record[field as keyof ProductStudyRecord] === undefined);
    const args: unknown[] = [record.id, changed, record.userId, record.courseId, removed];
    let payload = "payload";
    if (bookmark) {
      const stored = previous.lessonBookmarksByLanguage;
      const storedTrack = stored?.[bookmark.language];
      const lesson = record.lessonBookmarksByLanguage?.[bookmark.language]?.[bookmark.lessonId];
      // The first localized write can also import older unlocalized slots.
      // Only use the narrow update when that map already exists on the row.
      if (isBookmarkMap(stored) && (storedTrack === undefined || isBookmarkMap(storedTrack)) && lesson) {
        delete changed.lessonBookmarksByLanguage;
        args.push(bookmark.language, { [bookmark.lessonId]: lesson });
        payload = `jsonb_set(payload, ARRAY['lessonBookmarksByLanguage', $6::text],
          COALESCE(payload #> ARRAY['lessonBookmarksByLanguage', $6::text], '{}'::jsonb) || $7::jsonb)`;
      }
    }
    if (payload === "payload" && Object.keys(changed).length === 0 && removed.length === 0) return;
    result = await client.query(`UPDATE orm_rows SET payload=(${payload} - $5::text[]) || $2::jsonb, updated_at=NOW()
        WHERE table_name='studyRecords' AND id=$1 AND payload->>'userId'=$3 AND payload->>'courseId'=$4`, args);
  }
  if (result.rowCount !== 1) throw new Error("Study record write lost its owner");
}

export function writeIndexedStudy<T>(userId: string, courseId: string, target: EventTarget | undefined,
  prepare: (view: IndexedStudyView) => IndexedStudyChange<T> | undefined) {
  if (!validRowKey(courseId) || (target && (!validRowKey(target.clientEventId) || !validRowKey(target.lessonId)))) return undefined;
  return productRowTransaction("user", userId, async client => {
    await lockStudy(client, userId, courseId);
    const view = await readStudySlice(userId, courseId, client, { event: target });
    if (!view) return undefined;
    const previousUser = { ...view.users[0] };
    const change = prepare(view);
    if (!change) return undefined;
    const { user, record, event } = change;
    if (user && (user.id !== userId || previousUser.id !== userId) ||
        record && (record.userId !== userId || record.courseId !== courseId)) {
      throw new Error("Study write outside selected account or course");
    }
    if (user) await saveUserRow(client, user, previousUser);
    if (record) await saveStudyRecord(client, view, record);
    if (event) {
      if (view.duplicateEvent || event.userId !== userId || event.courseId !== courseId || event.clientEventId !== target?.clientEventId) {
        throw new Error("Study event identity mismatch");
      }
      // Ordering is only significant within one account, which is serialized.
      // Other users may append at the same ordinal without contending on it.
      await client.query(`INSERT INTO orm_rows(table_name,id,payload,study_position)
        VALUES ('studyEvents',$1,$2::jsonb,(SELECT COALESCE(MAX(study_position),0)+1
          FROM orm_rows WHERE table_name='studyEvents'))`, [event.id, event]);
    }
    return { result: change.result };
  });
}
