import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { s3Get } from "@/services/persistence/s3";
import type { ProductCourse, ProductOrder, ProductUser } from "@/services/productStore";

const fields = {
  users: ["id", "role", "status", "createdAt", "mergedIntoUserId"],
  courses: ["id", "adminCourseId", "title"],
  orders: ["id", "status", "paymentMode", "kind", "amountMinor", "paidAt", "currency"],
} as const;
type Facts = {
  users: Pick<ProductUser, (typeof fields.users)[number]>;
  courses: Pick<ProductCourse, (typeof fields.courses)[number]>;
  orders: Pick<ProductOrder, (typeof fields.orders)[number]>;
};
type Table = keyof Facts;
type Fact<K extends Table> = Facts[K];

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

// Older VFS writes can point to a single S3 object. Preserve that reader only
// for those rows. Normal product transactions keep the snapshot in PostgreSQL.
async function legacyRows<K extends Table>(table: K, source: Projected<K>, read: typeof s3Get): Promise<Fact<K>[]> {
  if (!source.s3_key) throw new Error("Missing legacy object key");
  const bytes = await read(source.s3_key);
  const doc = JSON.parse(bytes.toString("utf8"));
  if (doc?.version !== 1 || !Array.isArray(doc.users) || !Array.isArray(doc.sessions) || !Array.isArray(doc.courses))
    throw new Error("Incomplete report source");
  if (table === "orders" && !Array.isArray(doc.orders) && source.overlay) return [];
  if (!Array.isArray(doc[table])) throw new Error("Missing report collection");
  const records: Record<string, unknown>[] = doc[table];
  return records.map(row => Object.fromEntries(fields[table]
    .filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])) as Fact<K>);
}

export async function readReportFacts<K extends Table>(table: K, readLegacy = s3Get): Promise<Fact<K>[]> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  const { rows } = await query<Projected<K>>(projection, ["learning_guide/product.json", table, fields[table]]);
  const source = rows[0];
  if (!source) throw new Error("Report source unavailable");
  const facts: Fact<K>[] = source.storage === "s3" ? await legacyRows(table, source, readLegacy) : [];
  // hydrateOrmFromSql replaces only the first matching ID, and appends new IDs.
  // Later duplicates remain visible to the individual report's conflict rules.
  const positions = new Map<string, number>();
  facts.forEach(({ id }, index) => { if (!positions.has(id)) positions.set(id, index); });
  for (const { overlay, fact } of rows) {
    if (overlay === null) continue;
    if (!fact) throw new Error("Invalid report record");
    const position = positions.get(fact.id);
    if (overlay && position !== undefined) facts[position] = fact;
    else {
      if (position === undefined) positions.set(fact.id, facts.length);
      facts.push(fact);
    }
  }
  return facts;
}
