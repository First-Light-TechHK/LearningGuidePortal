import type { PoolClient } from "pg";
import type { LessonBookmark, LessonBookmarks, LessonBookmarksByLanguage } from "@/contracts/lesson-bookmark";
import type { ProductStudyRecord } from "@/contracts/product";
import { dataMigrations } from "@/db/data-migrations";
import { persistenceEnabled } from "@/services/persistence/config";
import { ensureSchema, getPool } from "@/services/persistence/db";
import { readBookmarkView, type BookmarkView } from "./learnerReads";
import { lockStudy } from "./productRowTransaction";

const slotSchema = `
  SELECT to_regclass('lesson_bookmark_slots') IS NOT NULL AS ready,
    EXISTS (SELECT FROM pg_constraint WHERE conrelid=to_regclass('lesson_bookmark_slots')
      AND confrelid=to_regclass('study_record_keys') AND conname='lesson_bookmark_slots_record_owner_fkey'
      AND convalidated) AS "hasOwners"`;
const validKey = (key: string) => typeof key === "string" && key.length > 0 && key.isWellFormed() && !key.includes("\0");

async function bookmarkSchema(client: PoolClient, forWrite = false) {
  // Aggregate writers hold the exclusive barrier. Acquire its shared form
  // with the schema probe, before taking the learner/course lock.
  const text = forWrite ? slotSchema + " FROM pg_advisory_xact_lock_shared(719301, 1)" : slotSchema;
  return (await client.query<{ ready: boolean; hasOwners: boolean }>(text)).rows[0];
}

async function inBookmarkTransaction<T>(readOnly: boolean, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureSchema();
  const client = await getPool().connect();
  let discard = false;
  try {
    await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}

function bookmarkMap(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// PostgreSQL indexes have a bounded key size. Keep unsupported historical
// shapes and old single maps on the compatibility path until localized.
function indexedMap(record: ProductStudyRecord) {
  const tracks = record.lessonBookmarksByLanguage;
  return bookmarkMap(tracks) && Buffer.byteLength(record.id) <= 1024
    && Object.entries(tracks).every(([lang, lessons]) => Buffer.byteLength(lang) <= 255 && bookmarkMap(lessons)
      && Object.entries(lessons).every(([lesson, modes]) => Buffer.byteLength(lesson) <= 1024 && bookmarkMap(modes)
        && Object.entries(modes).some(([mode, bookmark]) => (mode === "text" || mode === "video")
          && bookmarkMap(bookmark) && bookmark.mode === mode
          && typeof bookmark.revision === "number" && Number.isSafeInteger(bookmark.revision) && bookmark.revision >= 0)));
}

async function hasParent(client: PoolClient, record: ProductStudyRecord, hasOwners: boolean) {
  const sql = hasOwners ? `SELECT FROM study_record_keys WHERE record_id=$1 AND user_id=$2 AND course_id=$3`
    : `SELECT FROM orm_rows WHERE table_name='studyRecords' AND id=$1
      AND payload->'userId'=to_jsonb($2::text) AND payload->'courseId'=to_jsonb($3::text)`;
  const { rows } = await client.query(sql, [record.id, record.userId, record.courseId]);
  return rows.length === 1;
}

const requiredBookmarkMigrations = dataMigrations.map(migration => migration.id);

async function readOwnedBookmarkView(client: PoolClient, userId: string, courseId: string, forWrite = false) {
  // Match the primary key’s default collation for lookup and the owner key’s C collation for identity.
  const text = `
    WITH owned AS MATERIALIZED (
      SELECT stored.id, stored.payload FROM study_record_keys AS owner
      JOIN orm_rows AS stored ON stored.table_name='studyRecords'
        AND stored.id=owner.record_id COLLATE "default" AND stored.id=owner.record_id
      WHERE owner.user_id=$1 AND owner.course_id=$2
      ${forWrite ? "FOR UPDATE OF stored" : ""}
    )
    SELECT catalogue AS "adminCatalogueSnapshot",
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='courses' AND id=$2) AS courses,
      ARRAY(SELECT payload FROM owned) AS "studyRecords",
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='entitlements' AND payload->>'userId'=$1
        AND (payload->>'scope' IS DISTINCT FROM 'course'
          OR COALESCE(jsonb_typeof(payload->'scopeId'), 'null') NOT IN ('string', 'null')
          OR COALESCE(NULLIF(payload->>'scopeId', ''), payload->>'courseId')=$2)
        ORDER BY study_position NULLS LAST, id COLLATE "C") AS entitlements
    FROM product_row_state WHERE singleton AND ordered_rows
      AND NOT EXISTS (SELECT FROM owned WHERE payload->'id' IS DISTINCT FROM to_jsonb(id))
      AND NOT EXISTS (SELECT id FROM unnest($3::text[]) required(id) EXCEPT SELECT id FROM data_migrations)
      AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name IN
        ('doc:courses','doc:studyRecords','doc:entitlements','doc:studyEvents','doc:dataMigrations','doc:catalogueMigrations')
        OR (table_name='doc:adminCatalogueSnapshot' AND payload IS DISTINCT FROM catalogue))
      AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name='studyRecords'
        AND payload->>'userId'=$1 AND payload->>'courseId'=$2
        AND NOT EXISTS (SELECT FROM study_record_keys WHERE record_id=orm_rows.id AND user_id=$1 AND course_id=$2))
      AND (NOT $4::boolean OR NOT EXISTS (SELECT FROM orm_rows WHERE table_name='studyEvents'
        AND payload->>'userId'=$1 AND payload->>'courseId'=$2
        AND (payload->'accessContext' IS DISTINCT FROM '"entitled"'::jsonb OR NOT EXISTS (SELECT FROM owned))))
  `;
  const { rows } = await client.query<BookmarkView>({
    name: forWrite ? "lg_bookmark_locked_v2" : "lg_bookmark_read_v2",
    text, values: [userId, courseId, requiredBookmarkMigrations, forWrite]
  });
  const view = rows[0];
  const course = view?.courses[0];
  if (!course || course.id !== courseId || !course.category || course.adminHidden
    || view.entitlements.some(grant => grant.userId !== userId)
    || view.studyRecords.some(record => record.userId !== userId || record.courseId !== courseId)) return undefined;
  return view;
}

async function readSlots(client: PoolClient, recordId: string, lessonId?: string): Promise<LessonBookmarksByLanguage> {
  const { rows } = await client.query<{ language: string; lesson_id: string; mode: LessonBookmark["mode"]; bookmark: LessonBookmark }>(
    `SELECT language, lesson_id, mode, bookmark FROM lesson_bookmark_slots WHERE record_id=$1
      ${lessonId === undefined ? "" : "AND lesson_id=$2"} ORDER BY language, lesson_id, mode`,
    lessonId === undefined ? [recordId] : [recordId, lessonId]);
  const tracks: Record<string, LessonBookmarks> = Object.create(null);
  for (const { language, lesson_id, mode, bookmark } of rows) {
    const lessons = tracks[language] ??= Object.create(null);
    const modes = lessons[lesson_id] ??= Object.create(null);
    modes[mode] = bookmark;
  }
  return tracks;
}

export async function readIndexedBookmark(userId: string, courseId: string) {
  if (!persistenceEnabled() || !validKey(userId) || !validKey(courseId)) return undefined;
  return inBookmarkTransaction(true, async client => {
    const schema = await bookmarkSchema(client);
    if (!schema.ready) return readBookmarkView(userId, courseId, { client });
    const owned = schema.hasOwners ? await readOwnedBookmarkView(client, userId, courseId) : undefined;
    const view = owned ?? await readBookmarkView(userId, courseId, { client });
    const raw = view?.studyRecords[0];
    if (view && raw && indexedMap(raw) && (owned || await hasParent(client, raw, schema.hasOwners))) {
      view.studyRecords[0] = { ...raw, lessonBookmarksByLanguage: await readSlots(client, raw.id) };
    }
    return view;
  });
}

type BookmarkChange = { bookmark: LessonBookmark; record?: ProductStudyRecord };

export async function writeIndexedBookmark(userId: string, courseId: string, lessonId: string,
  prepare: (view: BookmarkView) => BookmarkChange | undefined): Promise<LessonBookmark | undefined> {
  if (!persistenceEnabled() || ![userId, courseId, lessonId].every(validKey)
    || Buffer.byteLength(lessonId) > 1024) return undefined;
  return inBookmarkTransaction(false, async client => {
    const schema = await bookmarkSchema(client, true);
    if (!schema.ready) return undefined;
    await lockStudy(client, userId, courseId);
    const owned = schema.hasOwners ? await readOwnedBookmarkView(client, userId, courseId, true) : undefined;
    const view = owned ?? await readBookmarkView(userId, courseId, { client, forWrite: true });
    if (!view) return undefined;
    const previous = view.studyRecords[0];
    if (previous) {
      if (previous.accessContext !== "entitled" || Buffer.byteLength(previous.id) > 1024
        || (!owned && !await hasParent(client, previous, schema.hasOwners))) return undefined;
      if (indexedMap(previous)) {
        view.studyRecords[0] = { ...previous, lessonBookmarksByLanguage: await readSlots(client, previous.id, lessonId) };
      } else if (previous.lessonBookmarksByLanguage != null || Object.keys(previous.lessonBookmarks ?? {}).length) {
        return undefined;
      }
    }

    const change = prepare(view);
    if (!change?.record) return change?.bookmark;
    const { record, bookmark } = change;
    if (!Number.isSafeInteger(bookmark.revision)) return undefined;
    const language = bookmark.language;
    if (record.userId !== userId || record.courseId !== courseId || !language
      || record.lessonBookmarksByLanguage?.[language]?.[lessonId]?.[bookmark.mode] !== bookmark) {
      throw new Error("Bookmark write outside selected owner or lesson");
    }
    if (previous && previous.id !== record.id) throw new Error("Bookmark record identity changed");
    if (!previous) {
      await client.query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('studyRecords',$1,$2::jsonb)", [record.id, record]);
    } else {
      const changed = Object.fromEntries(Object.entries(record).filter(([key, value]) =>
        key !== "lessonBookmarksByLanguage" && key !== "lessonBookmarks" &&
        value !== undefined && value !== previous[key as keyof ProductStudyRecord]));
      const updated = await client.query(`UPDATE orm_rows
        SET payload=(payload - 'highestProgress') || $2::jsonb || jsonb_build_object('lessonBookmarksByLanguage',
          jsonb_set(COALESCE(NULLIF(payload->'lessonBookmarksByLanguage', 'null'::jsonb), '{}'::jsonb), ARRAY[$3::text],
            COALESCE(payload #> ARRAY['lessonBookmarksByLanguage',$3::text], '{}'::jsonb) ||
            jsonb_build_object($4::text, COALESCE(payload #> ARRAY['lessonBookmarksByLanguage',$3::text,$4::text], '{}'::jsonb)
              || jsonb_build_object($5::text,$6::jsonb)))),
            updated_at=NOW()
        WHERE table_name='studyRecords' AND id=$1 AND payload->'userId'=to_jsonb($7::text)
          AND payload->'courseId'=to_jsonb($8::text)`,
        [record.id, changed, language, lessonId, bookmark.mode, bookmark, userId, courseId]);
      if (updated.rowCount !== 1) throw new Error("Bookmark compatibility write lost its owner");
    }
    // The migration syncs the new slot in the same transaction as the visible
    // course cursor. Abort the save if the installed slot schema is incomplete.
    const written = await client.query(`SELECT FROM lesson_bookmark_slots WHERE record_id=$1
      AND language=$2 AND lesson_id=$3 AND mode=$4 AND bookmark=$5::jsonb`,
      [record.id, language, lessonId, bookmark.mode, bookmark]);
    if (written.rowCount !== 1) throw new Error("Bookmark slot was not persisted");
    return bookmark;
  });
}
