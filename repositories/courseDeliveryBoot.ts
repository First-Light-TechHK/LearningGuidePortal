import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { adminCatalogueEnabled, readDeliveryHeads } from "../services/adminCatalogue";

type LocalHead = {
  courseId: string;
  revision: number;
  operationId: string | null;
  digest: string | null;
  pending: string | null;
  valid: boolean;
};

const id = (s: unknown) => typeof s === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);
const hash = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Both sides may legitimately be between restriction and acknowledgement.
// A missing restriction for an already committed change is never safe.
type Activation = { operationId: string; digest: string };

export function headsAgree(source: string, local: LocalHead[], remote: unknown, receipt: Activation) {
  if (!object(remote) || remote.source !== source || !Array.isArray(remote.heads) ||
      !id(remote.bootstrap) || remote.bootstrap !== receipt.operationId) return false;
  const body = JSON.stringify({ source, operationId: receipt.operationId, phase: "ready", changes: [] });
  if (receipt.digest !== createHash("sha256").update(body).digest("hex")) return false;
  // The sender may still be retrying the ready message after its ACK was lost.
  // It cannot complete that retry until this receiver starts listening.
  const activating = remote.ready === false && remote.readyPending === true;
  if (!activating && (remote.ready !== true || remote.readyPending !== false)) return false;
  const rows = new Map(local.map(c => [c.courseId, c]));
  if (rows.size !== local.length) return false;
  const seen = new Set<string>();
  for (const head of remote.heads as unknown[]) {
    if (!object(head) || typeof head.courseId !== "string" || !head.courseId || seen.has(head.courseId)) return false;
    seen.add(head.courseId);
    const { courseId, revision, pending, operationId, digest } = head;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return false;
    if (revision ? !id(operationId) || !hash(digest) : operationId !== null || digest !== null) return false;
    if (activating && (!revision || pending !== null)) return false;
    if (pending !== null && (!object(pending) || !id(pending.operationId) ||
      !["preparing","apply","cancel"].includes(String(pending.state)) ||
      (pending.state === "apply" && !hash(pending.digest)))) return false;
    const row = rows.get(courseId);
    if (!row) {
      if (revision !== 0 || pending?.state === "apply") return false;
      continue;
    }
    if (!row.valid) return false;
    rows.delete(courseId);
    if (row.pending && pending?.operationId !== row.pending) return false;
    if (pending?.state === "apply" && !row.pending) {
      if (row.revision !== revision + 1 || row.operationId !== pending.operationId || row.digest !== pending.digest) return false;
    } else if (row.revision !== revision || row.operationId !== operationId || row.digest !== digest) return false;
  }
  return rows.size === 0;
}

export async function checkDeliveryOnBoot(db: Pool) {
  const { rows: [origin] } = await db.query("SELECT source,ready FROM course_delivery_origin WHERE singleton");
  const source = process.env.COURSE_SYNC_SOURCE?.trim();
  if (origin && source !== origin.source || source && !adminCatalogueEnabled()) {
    throw new Error("Course delivery source mismatch");
  }
  // A newly provisioned reader can accept the initial import. The learner
  // gates still exclude all Admin rows until that import explicitly commits.
  if (!source || !origin?.ready) return;
  const { rows: receipts } = await db.query<Activation>(`
    SELECT id AS "operationId", digest FROM course_delivery_operation
    WHERE source=$1 AND phase='ready' AND targets='[]'::jsonb`, [source]);
  if (receipts.length !== 1) throw new Error("Missing or conflicting course activation");
  for (let attempt = 0; attempt < 3; attempt++) {
    const { rows } = await db.query<LocalHead>(`
      SELECT c.course_id AS "courseId",coalesce(c.revision,0)::int AS revision,
        v.operation_id AS "operationId", o.digest,c.pending,
        ((c.revision IS NULL OR o.phase='apply') AND
         (c.portal_id IS NULL AND (v.visibility='OFFLINE' OR c.revision IS NULL) OR
          c.mirror_digest=sha256(convert_to(r.payload::text,'UTF8')) AND
          r.payload->>'adminCourseId'=c.course_id AND r.payload->>'origin'='admin' AND
          (c.pending IS NULL OR r.payload->>'adminCatalogueUnavailable'='true') AND
          (c.revision IS NULL OR CASE WHEN v.visibility='OFFLINE'
            THEN r.payload->>'status'='archived'
            ELSE r.payload->>'status'='published' AND r.payload->>'adminPublishedVersionId'=v.publication
              AND coalesce(r.payload->>'adminHidden','false')=(v.visibility='HIDDEN')::text END))) AS valid
      FROM course_delivery_current c
      LEFT JOIN course_delivery_version v USING (course_id,revision)
      LEFT JOIN course_delivery_operation o ON o.id=v.operation_id
      LEFT JOIN orm_rows r ON r.table_name='courses' AND r.id=c.portal_id`);
    // Never wait for HTTP with a checked-out client or a database transaction.
    if (headsAgree(source, rows, await readDeliveryHeads(), receipts[0])) return;
  }
  throw new Error("Course delivery revisions disagree; reconcile before serving");
}
