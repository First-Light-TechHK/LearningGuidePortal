import { requiredMigrations, rowCoverage } from "./rowCoverage";
import { dataMigrations } from "@/db/data-migrations";
import type { PortalContent } from "@/lib/portalContent";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";

const hasPortalContentMigration = dataMigrations.some(migration => migration.touches.includes("portalContent"));

/** An undefined row keeps the aggregate path for local or ambiguous historical storage. */
export async function readPortalContent() {
  if (!persistenceEnabled() || hasPortalContentMigration) return undefined;
  try {
    // Any legacy document key keeps aggregate precedence. A canonical row
    // without coverage still needs a valid base from the same statement.
    const { rows } = await query<{ content: PortalContent | null }>(`
      WITH source AS MATERIALIZED (
        SELECT EXISTS (SELECT FROM product_row_state WHERE ${rowCoverage([])}) AS covered,
          portal.id, portal.payload
        FROM (SELECT 1) seed LEFT JOIN orm_rows portal
          ON portal.table_name='doc:portalContent' AND portal.id='portalContent'
        WHERE (portal.id IS NULL OR jsonb_typeof(portal.payload) IN ('object','null'))
          AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name='doc:portalContent' AND id<>'portalContent')
      )
      SELECT CASE WHEN source.id IS NOT NULL THEN source.payload::json ELSE base."portalContent" END AS content
      FROM source CROSS JOIN LATERAL json_to_record(
        CASE WHEN NOT source.covered THEN portal_legacy_snapshot() END
      ) AS base(version json, users json, courses json, sessions json, plans json, "portalContent" json)
      WHERE source.covered OR (base.version::jsonb = '1'::jsonb
        AND json_typeof(base.users) = 'array' AND json_typeof(base.sessions) = 'array'
        AND json_typeof(base.courses) = 'array' AND json_typeof(base.plans) = 'array')
    `, [requiredMigrations]);
    return rows[0];
  } catch (error) {
    // Let the existing reader report invalid JSON and non-object snapshots.
    if (error && typeof error === "object" && "code" in error &&
      (error.code === "22P02" || error.code === "22023")) return undefined;
    throw error;
  }
}
