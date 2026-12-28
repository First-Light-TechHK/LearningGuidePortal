import type { PoolClient } from "pg";
import { courseCard } from "./courseCard";
import { exclusiveProductTransaction } from "./productRowTransaction";

// Only an Admin row sharing a candidate's ID or alias can hide a local course.
// Keep tombstones and conflicted IDs, then use the normal JS visibility rules.
export function courseCandidates(key = "$3") {
  if (!/^\$[1-9][0-9]*$/.test(key)) throw new Error("Invalid course key parameter");
  return `WITH hits AS MATERIALIZED (
      SELECT id, payload->>'slug' AS slug, payload->>'origin' AS origin
      FROM orm_rows WHERE table_name='courses'
        AND (id=${key} OR payload->>'slug'=${key})
    ), shadow_keys AS (
      SELECT id AS key FROM hits WHERE origin IS DISTINCT FROM 'admin'
      UNION SELECT slug FROM hits WHERE origin IS DISTINCT FROM 'admin'
    ), matched AS (
      SELECT id FROM hits
      UNION SELECT c.id FROM shadow_keys s JOIN orm_rows c ON c.table_name='courses'
        AND (c.id=s.key OR c.payload->>'slug'=s.key OR c.payload->>'adminConflictedId'=s.key)
        AND c.payload->>'origin'='admin'
    )
    SELECT c.id, CASE WHEN hits.id IS NOT NULL OR c.payload->>'id'=${key} THEN c.payload
        ELSE ${courseCard("c.payload", false)}::jsonb END AS payload,
      c.study_position, (hits.id IS NOT NULL OR c.payload->>'id'=${key}) AS route_match
    FROM matched JOIN orm_rows c ON c.table_name='courses' AND c.id=matched.id
    LEFT JOIN hits ON hits.id=c.id`;
}

// Match the partial index in migration 035. Noncanonical values remain
// candidates for the same JavaScript date comparison used by the writers.
const dueSecond = `(CASE WHEN payload->>'validTo' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$'
  THEN left(payload->>'validTo',19) ELSE '' END) COLLATE "C"`;
const dueCutoff = (isoParam: string) => `left(${isoParam}::text,19) COLLATE "C"`;

function dueFilter(isoParam: string) {
  return `((table_name='entitlements' AND payload->>'state'='active')
        OR (table_name='subscriptions' AND payload->>'state' IN ('active','cancel_at_period_end','grace')))
    AND payload ? 'validTo' AND ${dueSecond} <= ${dueCutoff(isoParam)}`;
}

export function dueProjection(isoParam: string) {
  if (!/^\$[1-9][0-9]*$/.test(isoParam)) throw new Error("Invalid expiry parameter");
  // For unambiguous earlier UTC milliseconds, only the earliest can affect
  // the preflight decision. Leave legacy dates and the boundary second to JS.
  const past = `(${dueSecond} < ${dueCutoff(isoParam)}
    AND payload->>'validTo' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|1[0-9]|2[0-8])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$')`;
  return `, (SELECT array_remove(
      COALESCE(array_agg(value) FILTER (WHERE NOT compact), ARRAY[]::jsonb[])
      || ARRAY[to_jsonb(min((value #>> '{}') COLLATE "C") FILTER (WHERE compact))], NULL)
    FROM (SELECT payload->'validTo' AS value, COALESCE(${past}, false) AS compact
      FROM orm_rows WHERE ${dueFilter(isoParam)}) candidates
  ) AS "expiryCandidates"`;
}

// A signed-in detail read settles due access across all accounts. Keep the
// access decision and expiry in one transaction without copying unrelated rows.
export function withCourseExpiry<T>(operation: (client: PoolClient) => Promise<{
  result: T; at: Date; expiredGrants: string[];
} | undefined>) {
  return exclusiveProductTransaction(async client => {
    const change = await operation(client);
    if (!change) return undefined;
    const due = await client.query<{ table_name: string; id: string; validTo: string }>(`
      SELECT table_name, id, payload->'validTo' AS "validTo" FROM orm_rows
      WHERE ${dueFilter("$1")} ORDER BY table_name, id FOR UPDATE`, [change.at.toISOString()]);
    const grants = new Set(change.expiredGrants);
    const subscriptions: string[] = [];
    for (const row of due.rows) {
      if (new Date(row.validTo) <= change.at) {
        if (row.table_name === "entitlements") grants.add(row.id);
        else subscriptions.push(row.id);
      }
    }
    if (grants.size || subscriptions.length) {
      await client.query(`UPDATE orm_rows SET payload=jsonb_set(payload,'{state}','"expired"'::jsonb), updated_at=NOW()
        WHERE (table_name='entitlements' AND id=ANY($1::text[]) AND payload->>'state'='active')
           OR (table_name='subscriptions' AND id=ANY($2::text[]) AND payload->>'state' IN ('active','cancel_at_period_end','grace'))`,
        [[...grants], subscriptions]);
    }
    return change.result;
  });
}
