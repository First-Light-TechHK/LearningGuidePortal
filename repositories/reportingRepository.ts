import { persistenceEnabled } from "@/services/persistence/config";
import { accountCoverage } from "./accountRows";
import { reportRead, type ReportQuery } from "./reportingRead";
import { requiredMigrations, rowCoverage } from "./rowCoverage";
import { s3Get } from "@/services/persistence/s3";
import { stableCourseId } from "@/modules/reporting/events";
import { fields, legacyFacts, mergeReportFacts, type Fact, type Projection, type Table } from "@/modules/reporting/projection";

// Committed user deltas take precedence even when the fast account path
// loses coverage. Project the reporting fields directly from relational rows.
const userFact = `(jsonb_build_object('id',u.id,'role',u.role,'status',u.status,'createdAt',u.created_at)
      || CASE WHEN u.extra ? 'mergedIntoUserId' THEN jsonb_build_object('mergedIntoUserId',u.extra->'mergedIntoUserId')
              ELSE '{}'::jsonb END)::json`;
const changedUsers = `
    AND NOT EXISTS (SELECT FROM auth_changes c WHERE c.table_name='users' AND c.id=r.id)
    UNION ALL
    SELECT true, 0, ${userFact}
    FROM auth_changes c JOIN auth_users u ON u.id=c.id WHERE c.table_name='users'`;

// A certified empty relation is an empty report source. An absent certification
// delegates to the compatibility read, which still includes pending deltas.
const certifiedUsers = `SELECT CASE WHEN u.id IS NOT NULL THEN ${userFact} END AS fact
  FROM product_row_state s LEFT JOIN auth_users u ON true WHERE ${accountCoverage}
  ORDER BY u.study_position, u.id`;

// The coverage marker must survive a verified empty window. Apply filters
// on the order side of the join before projecting facts to the application.
const coveredOrderFacts = (filter = "") => `SELECT (
    SELECT json_object_agg(key, value) FROM jsonb_each(o.payload)
    WHERE key = ANY($2::text[])
  ) AS fact
  FROM product_row_state
  LEFT JOIN orm_rows o ON o.table_name = 'orders' ${filter}
  WHERE ${rowCoverage(["orders"])}
  ORDER BY o.study_position, o.id`;
const certifiedOrders = coveredOrderFacts();

const paidAt = "o.payload->>'paidAt'";
const isoCurrency = `upper((o.payload->>'currency') COLLATE "C")`;
const amount = "o.payload->>'amountMinor'";

// Only compare a strictly validated, unambiguous ISO instant in SQL. Other
// legacy timestamps must reach the application's parser, including timestamps
// counted as undated. Check the actual calendar day before casting to preserve
// the behavior for malformed dates and keep it valid on PostgreSQL 15.
export const withinOrderWindow = `CASE
  WHEN (${paidAt}) COLLATE "C" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,3})?(Z|[+-](0[0-9]|1[0-5]):[0-5][0-9])$'
    AND left(${paidAt}, 4) <> '0000'
  THEN CASE
    WHEN substring(${paidAt}, 9, 2)::int <= extract(day FROM
      make_date(substring(${paidAt}, 1, 4)::int, substring(${paidAt}, 6, 2)::int, 1)
      + interval '1 month' - interval '1 day')
    THEN (${paidAt})::timestamptz >= $3::timestamptz AND (${paidAt})::timestamptz < $4::timestamptz
    ELSE true
  END
  ELSE true
END`;

// A covered order's payload ID matches its unique relation key. Invalid
// currencies and invalid amounts must still fail the report, even on old rows.
// Keep those candidates for the same application validation as legacy reads.
const scopedOrders = coveredOrderFacts(`
  AND o.payload->>'paymentMode' = 'stripe'
  AND o.payload->>'status' IN ('paid', 'refunded')
  AND o.payload->>'kind' IS DISTINCT FROM 'trial_activation'
  AND o.payload->'amountMinor' IS DISTINCT FROM '0'::jsonb
  AND CASE
    WHEN jsonb_typeof(o.payload->'currency') IS DISTINCT FROM 'string'
      OR (o.payload->>'currency') COLLATE "C" !~ '^[A-Za-z]{3}$'
      OR NOT (${isoCurrency} = ANY($6::text[])) THEN true
    WHEN ${isoCurrency} <> $5 THEN false
    WHEN o.id = '' OR jsonb_typeof(o.payload->'amountMinor') IS DISTINCT FROM 'number' THEN true
    WHEN (${amount})::numeric NOT BETWEEN 1 AND 9007199254740991
      OR (${amount})::numeric <> trunc((${amount})::numeric) THEN true
    ELSE ${withinOrderWindow}
  END`);

// A covered catalogue has one ordered row per Portal ID. Match both keys
// used by the ranking without opening the product document.
const certifiedCourseTitles = `SELECT CASE WHEN c.id IS NOT NULL THEN
    jsonb_build_object('id', c.id, 'adminCourseId', c.payload->'adminCourseId', 'title', c.payload->'title')
  END AS fact
  FROM product_row_state
  LEFT JOIN orm_rows c ON c.table_name = 'courses'
    AND (c.id = ANY($2::text[]) OR c.payload->>'adminCourseId' = ANY($2::text[]))
  WHERE ${rowCoverage(["courses"])}`;

// The compatibility projection reads one MVCC snapshot. No row means no valid source;
// the LEFT JOIN preserves the distinction between that and an empty collection.
// Keep JSON value types (including missing vs null) for the existing accounting checks.
// Preserve ORM hydration of legacy JSON strings and optional orders. Without
// an orders array, at least one valid ORM order is required to supply that collection.
const projection = (table: Projection) => `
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
         (SELECT json_object_agg(key, ${table === "orderLinks" ? `CASE
            WHEN key IN ('refundOperation','refundConfirmedAt') THEN to_json(json_typeof(value) <> 'null')
            ELSE value END` : "value"}) FROM json_each(item.payload)
          WHERE key = ANY($3::text[])) AS fact
  FROM source
  LEFT JOIN LATERAL (
    SELECT false AS overlay, ordinality, value AS payload
    FROM json_array_elements(source.items) WITH ORDINALITY
    UNION ALL
    SELECT true, 0, CASE WHEN jsonb_typeof(payload) = 'string'
      THEN (payload #>> '{}')::json ELSE payload::json END
    FROM orm_rows r WHERE r.table_name = $2
    ${table === "users" ? changedUsers : ""}
  ) item ON true
  WHERE source.storage = 's3' OR source.items IS NOT NULL OR item.overlay
  ORDER BY item.overlay, item.ordinality`;

type Projected<K extends Projection> = {
  storage: string; s3_key: string | null;
  overlay: boolean | null; fact: Fact<K> | null;
};

type LegacyRead = (key: string, signal?: AbortSignal) => Promise<Buffer>;

// Older VFS writes can point to a single S3 object. Preserve that reader only
// for those rows. Normal product transactions keep the snapshot in PostgreSQL.
async function legacyRows<K extends Projection>(table: K, source: Projected<K>, read: LegacyRead, signal: AbortSignal): Promise<Fact<K>[]> {
  if (!source.s3_key) throw new Error("Missing legacy object key");
  const bytes = await read(source.s3_key, signal);
  signal.throwIfAborted();
  return legacyFacts(table, JSON.parse(bytes.toString("utf8")), source.overlay === true);
}

export async function readReportFacts<K extends Table>(table: K, readLegacy: LegacyRead = s3Get, parent?: AbortSignal, budgetMs?: number): Promise<Fact<K>[]> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  return reportRead(async (query, signal) => {
    if (table === "users" || table === "orders") {
      const certified = table === "users"
        ? { sql: certifiedUsers, args: [requiredMigrations] }
        : { sql: certifiedOrders, args: [requiredMigrations, fields.orders] };
      const { rows } = await query<{ fact: Fact<K> | null }>(certified.sql, certified.args);
      if (rows.length) return rows.flatMap(({ fact }) => fact ? [fact] : []);
    }
    return readProjectedFacts(table, readLegacy, query, signal);
  }, budgetMs, parent);
}

// A legacy snapshot can have multiple records with the same ID, including
// records on opposite sides of the window. Hydrate first so overlays and
// conflicts still use the original authoritative ordering.
export async function readOrderReportFacts(
  scope: { start: number; end: number; currency: string; knownCurrencies: readonly string[] },
  parent?: AbortSignal,
): Promise<Fact<"orders">[]> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  return reportRead(async (query, signal) => {
    const { rows } = await query<{ fact: Fact<"orders"> | null }>(scopedOrders, [
      requiredMigrations, fields.orders, new Date(scope.start).toISOString(),
      new Date(scope.end).toISOString(), scope.currency, scope.knownCurrencies,
    ]);
    if (rows.length) return rows.flatMap(({ fact }) => fact ? [fact] : []);
    return readProjectedFacts("orders", s3Get, query, signal);
  }, undefined, parent);
}

export async function readReportCourseTitles(courseIds: readonly string[], parent?: AbortSignal, budgetMs?: number) {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  const keys = new Set(courseIds);
  const inRanking = (course: Fact<"courses">) => keys.has(stableCourseId(course));
  return reportRead(async (query, signal) => {
    const { rows } = await query<{ fact: Fact<"courses"> | null }>(certifiedCourseTitles, [requiredMigrations, courseIds]);
    if (rows.length) {
      const titles = rows.flatMap(({ fact }) => fact ? [fact] : []).filter(inRanking);
      // Ambiguous historical keys keep the overlay order of the compatibility reader.
      if (new Set(titles.map(stableCourseId)).size === titles.length) return titles;
    }
    return (await readProjectedFacts("courses", s3Get, query, signal)).filter(inRanking);
  }, budgetMs, parent);
}

export async function readProjectedFacts<K extends Projection>(
  table: K, readLegacy: LegacyRead, query: ReportQuery, signal: AbortSignal,
): Promise<Fact<K>[]> {
  const { rows } = await query<Projected<K>>(projection(table), [
    "learning_guide/product.json", table === "orderLinks" ? "orders" : table, fields[table],
  ]);
  signal.throwIfAborted();
  const source = rows[0];
  if (!source) throw new Error("Report source unavailable");
  const facts: Fact<K>[] = source.storage === "s3" ? await legacyRows(table, source, readLegacy, signal) : [];
  signal.throwIfAborted();
  return mergeReportFacts<Fact<K>>(facts, rows);
}
