import { defaultPortalContent, type PortalCategory } from "@/lib/portalContent";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

/** Published categories, including the defaults when the published document is absent. */
export async function readCatalogueCategoryLabels() {
  if (!persistenceEnabled()) return undefined;
  const { rows: [result] } = await query<{ categories: PortalCategory[] | null }>(`
    SELECT portal.payload->'categories' AS categories
    FROM product_row_state
    LEFT JOIN orm_rows AS portal ON portal.table_name='doc:portalContent' AND portal.id='portalContent'
    WHERE ${rowCoverage([])}
      AND (portal.id IS NULL OR portal.payload='null'::jsonb OR jsonb_typeof(portal.payload->'categories')='array')
      AND NOT EXISTS (SELECT 1 FROM orm_rows WHERE table_name='doc:portalContent' AND id<>'portalContent')`,
    [requiredMigrations]);

  return result ? result.categories ?? defaultPortalContent.categories : undefined;
}
