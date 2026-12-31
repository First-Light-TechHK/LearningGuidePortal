import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { AdminCourseDetail } from "@/contracts/admin-portal-catalogue";
import type { ProductCourse } from "@/contracts/product";
import { toProductCourseDetail } from "@/lib/adminCourseAdapter";
import { mirrorKeys } from "@/lib/courseMirrorKeys";
import { hasCurrentSyllabus } from "@/lib/courseSyllabus";
import { adminCatalogueEnabled, validateCourseDetail } from "@/services/adminCatalogue";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { reservedCourseKeys } from "./catalogueRows";
import { exclusiveProductTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type Change = { courseId: string; previous: number; revision: number; detail?: AdminCourseDetail | null };
type Delivery = { source: string; operationId: string; phase: "ready" | "restrict" | "apply" | "cancel"; changes: Change[] };
type Current = { course_id: string; portal_id: string | null; pending: string | null; revision: string | null; previously_unavailable: boolean };

export class DeliveryProblem extends Error {
  constructor(readonly status: number) { super("course delivery rejected"); }
}

export function deliverySource() { return process.env.COURSE_SYNC_SOURCE?.trim(); }

// Read the durable marker on every verification. A process restart or an empty
// database must never turn a missing initial import into an authoritative list.
export async function deliveryReady() {
  const source = deliverySource();
  if (!source || !persistenceEnabled()) return false;
  try {
    const { rows } = await query("SELECT ready FROM course_delivery_origin WHERE source=$1", [source], "course_delivery_ready_v1");
    return rows[0]?.ready === true;
  } catch { return false; }
}

function validate(value: unknown): asserts value is Delivery {
  const body = value as Delivery;
  if (!body || typeof body.source !== "string" || !/^[a-zA-Z0-9._:-]{1,96}$/.test(body.source)
    || typeof body.operationId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.operationId)
    || !["restrict", "apply", "cancel", "ready"].includes(body.phase)
    || !Array.isArray(body.changes) || (body.phase === "ready") !== (body.changes.length === 0)) throw new DeliveryProblem(400);
  const ids = new Set<string>();
  for (const c of body.changes) {
    if (!c || !validRowKey(c.courseId) || c.courseId.length > 128 || ids.has(c.courseId)
      || !Number.isSafeInteger(c.previous) || !Number.isSafeInteger(c.revision)
      || c.previous < 0 || c.revision !== c.previous + 1
      || (c.detail !== undefined) !== (body.phase === "apply")) throw new DeliveryProblem(400);
    ids.add(c.courseId);
    if (c.detail !== undefined && c.detail !== null) {
      try {
        const detail = validateCourseDetail(c.courseId, c.detail);
        if (!detail.publishedVersionId || !hasCurrentSyllabus(toProductCourseDetail(detail, new Date().toISOString()))) {
          throw new Error();
        }
      } catch { throw new DeliveryProblem(400); }
    }
  }
}

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new DeliveryProblem(409);
}

async function activate(client: PoolClient, source: string) {
  // Require complete takeover. An omitted live course cannot be archived
  // implicitly, nor can it be served with a stale policy.
  const result = await client.query(`UPDATE course_delivery_origin SET ready=true WHERE source=$1
    AND NOT EXISTS (SELECT FROM course_delivery_current WHERE pending IS NOT NULL)
    AND NOT EXISTS (SELECT FROM orm_rows r WHERE r.table_name='courses' AND r.payload->>'origin'='admin'
      AND r.payload->>'status'='published' AND NOT EXISTS (
        SELECT FROM course_delivery_current c WHERE c.portal_id=r.id AND c.course_id=r.payload->>'adminCourseId'
          AND c.revision IS NOT NULL)) RETURNING source`, [source]);
  requireMatch(result.rowCount);
}

async function applyChanges(client: PoolClient, body: Delivery) {
  const ids = body.changes.map(c => c.courseId);
  const { rows: states } = await client.query<Current>("SELECT * FROM course_delivery_current WHERE course_id=ANY($1) FOR UPDATE", [ids]);
  const state = new Map(states.map(s => [s.course_id, s]));
  const { rows: old } = await client.query<{ payload: ProductCourse }>(`SELECT payload FROM orm_rows
    WHERE table_name='courses' AND payload->>'origin'='admin' AND payload->>'adminCourseId'=ANY($1) FOR UPDATE`, [ids]);
  const courses = new Map(old.map(r => [r.payload.adminCourseId, r.payload]));
  requireMatch(old.length === courses.size);
  for (const c of body.changes) {
    const prior = state.get(c.courseId);
    requireMatch(Number(prior?.revision ?? 0) === c.previous);
    requireMatch(body.phase === "restrict" ? !prior?.pending : prior?.pending === body.operationId);
    if (prior?.portal_id) requireMatch(prior.portal_id === courses.get(c.courseId)?.id);
  }
  const incoming = body.changes.filter(c => c.detail && !courses.has(c.courseId));
  let allocate: ReturnType<typeof mirrorKeys> | undefined;
  if (incoming.length) {
    // Only first publication allocates a permanent key. No lesson bodies are
    // read for unrelated courses. Respect previously orphaned grants.
    const { rows } = await client.query<ProductCourse>(`SELECT id,payload->>'slug' AS slug,
      payload->>'adminConflictedId' AS "adminConflictedId" FROM orm_rows WHERE table_name='courses'`);
    allocate = mirrorKeys(rows, incoming.map(c => c.detail!.slug?.trim() || c.courseId), await reservedCourseKeys(client));
  }
  const now = new Date().toISOString();
  const changed: ProductCourse[] = [];
  for (const c of body.changes) {
    const before = courses.get(c.courseId);
    const prior = state.get(c.courseId);
    if (body.phase === "restrict") {
      await client.query(`INSERT INTO course_delivery_current(course_id,portal_id,pending,previously_unavailable)
        VALUES ($1,$2,$3,$4) ON CONFLICT(course_id) DO UPDATE SET pending=$3,previously_unavailable=$4`,
        [c.courseId, before?.id, body.operationId, !!before?.adminCatalogueUnavailable]);
      if (before) changed.push({ ...before, adminCatalogueUnavailable: true, adminAccessRevision: randomUUID() });
    } else if (body.phase === "cancel") {
      await client.query("UPDATE course_delivery_current SET pending=NULL,previously_unavailable=false WHERE course_id=$1", [c.courseId]);
      if (before) changed.push({ ...before, adminCatalogueUnavailable: prior?.previously_unavailable || undefined, adminAccessRevision: randomUUID() });
    } else {
      const d = c.detail;
      const course = d ? toProductCourseDetail(d, now, before)
        : before && { ...before, status: "archived" as const, archivedAt: now, updatedAt: now };
      if (course) {
        if (!before) course.id = allocate!(c.courseId, course.id);
        course.adminAccessRevision = randomUUID();
        course.adminCatalogueUnavailable = undefined;
        course.adminConflictedId = before?.adminConflictedId;
        course.tutorKnowledgeCourseId = before?.tutorKnowledgeCourseId;
        changed.push(course);
      }
      await client.query(`INSERT INTO course_delivery_version(course_id,revision,operation_id,publication,visibility,trial_enabled,detail)
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`, [c.courseId, c.revision, body.operationId, d?.publishedVersionId,
          d ? d.liveStatus ?? "ONLINE" : "OFFLINE", d?.trial?.enabled === true, d ? JSON.stringify(d) : null]);
      await client.query(`UPDATE course_delivery_current SET portal_id=$2,revision=$3,pending=NULL,previously_unavailable=false
        WHERE course_id=$1`, [c.courseId, course?.id, c.revision]);
    }
  }
  if (!changed.length) return;
  await client.query("SET LOCAL learningguide.delivery_operation='active'");
  // Update the existing learner-facing relation in the same commit. Readers
  // cannot observe half a batch, and never need to contact Admin to fill it.
  await client.query(`WITH base AS (SELECT coalesce(max(study_position),0) AS last FROM orm_rows WHERE table_name='courses'),
    written AS (INSERT INTO orm_rows(table_name,id,payload,study_position,updated_at)
    SELECT 'courses',item->>'id',item,base.last+n,now()
    FROM unnest($1::jsonb[]) WITH ORDINALITY AS x(item,n) CROSS JOIN base
    ON CONFLICT (table_name,id) DO UPDATE SET payload=EXCLUDED.payload,updated_at=now()
    RETURNING id,payload)
    UPDATE course_delivery_current c
       SET mirror_digest=sha256(convert_to(w.payload::text,'UTF8'))
      FROM written w WHERE c.portal_id=w.id`,
    [changed.map(c => JSON.stringify(c))]);
  const stamp = { revision: randomUUID(), digest: "delivery-" + body.operationId + "-" + body.phase, completeness: "complete" };
  await client.query(`WITH marker AS (
      INSERT INTO orm_rows(table_name,id,payload,updated_at) VALUES ('doc:adminCatalogueSnapshot','adminCatalogueSnapshot',$1,now())
      ON CONFLICT(table_name,id) DO UPDATE SET payload=EXCLUDED.payload, updated_at=now() RETURNING payload)
    UPDATE product_row_state SET catalogue=marker.payload FROM marker WHERE singleton`, [JSON.stringify(stamp)]);
}

export async function deliverCourses(value: unknown, digest: string) {
  validate(value);
  const { source, operationId, phase, changes } = value;
  if (!adminCatalogueEnabled() || !deliverySource() || !persistenceEnabled()) throw new DeliveryProblem(503);
  requireMatch(source === deliverySource());
  const targets = JSON.stringify(changes.map(c => [c.courseId, c.previous, c.revision]));
  const receipt = { source, operationId, phase, digest };
  // Take the existing catalogue write barrier only around local changes.
  // No HTTP request or resource download may occur inside this callback.
  const result = await exclusiveProductTransaction(async client => {
    const old = (await client.query("SELECT phase,digest,targets=$2::jsonb AS matches,source FROM course_delivery_operation WHERE id=$1",
      [operationId, targets])).rows[0];
    if (old) {
      requireMatch(old.source === source && old.matches);
      if (old.phase === phase) {
        requireMatch(old.digest === digest);
        return receipt;
      }
      requireMatch(old.phase === "restrict" && (phase === "apply" || phase === "cancel"));
    } else requireMatch(phase !== "apply");
    await client.query("INSERT INTO course_delivery_origin(source) VALUES ($1) ON CONFLICT DO NOTHING", [source]);
    requireMatch((await client.query("SELECT 1 FROM course_delivery_origin WHERE source=$1", [source])).rowCount);
    if (phase === "ready") requireMatch(!(await client.query(
      "SELECT 1 FROM course_delivery_operation WHERE source=$1 AND phase='ready'", [source])).rowCount);
    if (phase !== "cancel" || old) {
      const covered = await client.query(`SELECT 1 FROM product_row_state WHERE ${rowCoverage(["courses","adminCatalogueSnapshot"])}`, [requiredMigrations]);
      if (!covered.rowCount) throw new DeliveryProblem(503);
    }
    await client.query(`INSERT INTO course_delivery_operation(id,source,targets,phase,digest)
      VALUES ($1,$2,$3::jsonb,$4,$5) ON CONFLICT(id) DO UPDATE SET phase=$4,digest=$5,changed_at=now()`,
      [operationId, source, targets, phase, digest]);
    if (phase === "ready") await activate(client, source);
    else if (phase !== "cancel" || old) await applyChanges(client, value);
    return receipt;
  });
  if (!result) throw new DeliveryProblem(503);
  return result;
}
