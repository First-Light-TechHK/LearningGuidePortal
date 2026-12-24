import { persistenceEnabled } from "@/services/persistence/config";
import { ensureSchema, getPool, query } from "@/services/persistence/db";
import { s3Get } from "@/services/persistence/s3";
import { fields, legacyFacts, mergeReportFacts, type Fact, type Table } from "@/modules/reporting/projection";

// One MVCC statement per report. An empty result means no valid snapshot;
// the LEFT JOIN preserves the distinction between that and an empty collection.
// Keep JSON value types (including missing vs null) for the existing accounting checks.
// Preserve ORM hydration of legacy JSON strings and optional orders. Without
// an orders array, at least one valid ORM order is required to supply that collection.
const projection = `
  WITH source AS MATERIALIZED (
    SELECT f.storage, f.s3_key, CASE $2 WHEN 'users' THEN doc.users
      WHEN 'courses' THEN doc.courses
      WHEN 'orders' THEN CASE WHEN json_typeof(doc.orders) = 'array' THEN doc.orders END
    END AS items
    FROM app_files f
    CROSS JOIN LATERAL json_to_record(CASE WHEN f.storage = 'db' THEN f.content::json END)
      AS doc(version json, users json, courses json, sessions json, orders json)
    WHERE f.path = $1 AND (f.storage = 's3' OR (
      f.storage = 'db' AND doc.version::jsonb = '1'::jsonb
      AND json_typeof(doc.users) = 'array' AND json_typeof(doc.courses) = 'array'
      AND json_typeof(doc.sessions) = 'array'))
  )
  SELECT source.storage, source.s3_key, item.overlay,
         (SELECT json_object_agg(key, value) FROM json_each(item.payload)
          WHERE key = ANY($3::text[])) AS fact
  FROM source
  LEFT JOIN LATERAL (
    SELECT false AS overlay, ordinality, value AS payload
    FROM json_array_elements(source.items) WITH ORDINALITY
    UNION ALL
    SELECT true, 0, CASE WHEN jsonb_typeof(payload) = 'string'
      THEN (payload #>> '{}')::json ELSE payload::json END
    FROM orm_rows WHERE table_name = $2
  ) item ON true
  WHERE source.storage = 's3' OR source.items IS NOT NULL OR item.overlay
  ORDER BY item.overlay, item.ordinality`;

type Projected<K extends Table> = {
  storage: string; s3_key: string | null;
  overlay: boolean | null; fact: Fact<K> | null;
};

type LegacyRead = (key: string, signal?: AbortSignal) => Promise<Buffer>;

// Older VFS writes can point to a single S3 object. Preserve that reader only
// for those rows. Normal product transactions keep the snapshot in PostgreSQL.
async function legacyRows<K extends Table>(table: K, source: Projected<K>, read: LegacyRead): Promise<Fact<K>[]> {
  if (!source.s3_key) throw new Error("Missing legacy object key");
  const bytes = await read(source.s3_key);
  return legacyFacts(table, JSON.parse(bytes.toString("utf8")), source.overlay === true);
}

async function projectedRows<K extends Table>(table: K, signal?: AbortSignal) {
  const params = ["learning_guide/product.json", table, fields[table]];
  if (!signal) return query<Projected<K>>(projection, params);
  await ensureSchema();
  signal.throwIfAborted();
  const client = await getPool().connect();
  // Never return a still-running query to another request or continue a
  // queued projection after its caller has already fallen back to IDs.
  let discarded = false;
  const discard = () => { discarded = true; client.release(true); };
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", discard, { once: true });
    return await client.query<Projected<K>>(projection, params);
  } finally {
    signal.removeEventListener("abort", discard);
    if (!discarded) client.release();
  }
}

export async function readReportFacts<K extends Table>(table: K, readLegacy: LegacyRead = s3Get, signal?: AbortSignal): Promise<Fact<K>[]> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  const { rows } = await projectedRows(table, signal);
  signal?.throwIfAborted();
  const source = rows[0];
  if (!source) throw new Error("Report source unavailable");
  const facts: Fact<K>[] = source.storage === "s3" ? await legacyRows(table, source, key => readLegacy(key, signal)) : [];
  signal?.throwIfAborted();
  return mergeReportFacts<Fact<K>>(facts, rows);
}
