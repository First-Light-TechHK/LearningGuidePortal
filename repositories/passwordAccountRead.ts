import { readAccountByEmail } from "./accountRows";
import type { ProductUser } from "@/contracts/product";
import { dataMigrations } from "@/db/data-migrations";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";

const required = dataMigrations.map(migration => migration.id);

// Both sources must be checked in the same statement. A base-only account
// can precede an ORM account and a renamed ORM account hides its old email.
// Only retain IDs and the matching document rows while checking for ambiguity.
const lookup = `
  WITH snapshot AS MATERIALIZED (
    SELECT doc.users
    FROM app_files f
    CROSS JOIN LATERAL json_to_record(CASE WHEN storage = 'db' THEN content::json END)
      AS doc(version json, users json, courses json, sessions json, plans json)
    WHERE f.path = 'learning_guide/product.json' AND f.storage = 'db'
      AND doc.version::jsonb = '1'::jsonb
      AND json_typeof(doc.users) = 'array' AND json_typeof(doc.sessions) = 'array'
      AND json_typeof(doc.courses) = 'array' AND json_typeof(doc.plans) = 'array'
      AND NOT EXISTS (SELECT id FROM unnest($1::text[]) AS required(id) EXCEPT SELECT id FROM data_migrations)
      AND NOT EXISTS (SELECT FROM auth_changes WHERE table_name='users')
      AND NOT EXISTS (SELECT 1 FROM orm_rows WHERE table_name IN ('doc:users','doc:dataMigrations','doc:catalogueMigrations'))
      AND NOT EXISTS (SELECT 1 FROM orm_rows WHERE table_name = 'users'
        AND (jsonb_typeof(payload->'id') IS DISTINCT FROM 'string' OR payload->>'id' IS DISTINCT FROM id))
  ), base AS MATERIALIZED (
    SELECT CASE WHEN json_typeof(u->'id') = 'string' THEN u->>'id' END AS id,
           CASE WHEN u->>'email' COLLATE "C" = $2 THEN u END AS matched
    FROM snapshot CROSS JOIN LATERAL json_array_elements(snapshot.users) u
  ), candidates AS (
    -- Match the existing partial index (025), then enforce JS exact equality.
    SELECT payload::json AS account, false AS original FROM orm_rows
    WHERE table_name = 'users' AND nullif(btrim(payload->>'email'), '') IS NOT NULL
      AND lower(btrim(payload->>'email')) = lower($2)
      AND payload->>'email' COLLATE "C" = $2
    UNION ALL
    SELECT matched, true FROM base b
    WHERE matched IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM orm_rows WHERE table_name = 'users' AND id = b.id
    )
    LIMIT 2
  )
  SELECT (array_agg(account))[1] AS account, bool_or(original) AS original
  FROM candidates
  HAVING count(*) <= 1 AND EXISTS (SELECT 1 FROM snapshot)
    AND NOT EXISTS (SELECT 1 FROM base GROUP BY id HAVING id IS NULL OR count(*) > 1)`;

/** Null is a definite miss. Undefined preserves the legacy aggregate's ordering and errors. */
export async function readPasswordAccount(email: string): Promise<ProductUser | null | undefined> {
  if (!persistenceEnabled()) return undefined;
  const indexed = await readAccountByEmail(email);
  if (indexed !== undefined) return indexed;
  const { rows } = await query<{ account: ProductUser | null; original: boolean | null }>(lookup, [required, email])
    .catch((error: unknown) => {
      // The legacy parser owns errors for malformed snapshots and strings
      // PostgreSQL cannot extract. Do not retry outages or permission errors.
      if (error instanceof Error && "code" in error && ["22P02", "22023", "22P05"].includes(String(error.code))) {
        return { rows: [] };
      }
      throw error;
    });
  if (!rows.length) return undefined;
  const { account, original } = rows[0];
  if (!account) return null;
  if (account.email !== email) return undefined;
  // The aggregate defaults the document before hydrating ORM replacements.
  if (original) account.areasOfInterest ||= [];
  return account;
}
