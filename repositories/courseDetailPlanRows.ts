import type { ProductPlan } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

export async function readCourseDetailPlanRows(category: string, defaultIds: string[]) {
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<{ plans: ProductPlan[] }>(`SELECT
    ARRAY(SELECT payload FROM orm_rows WHERE table_name='plans' AND (
      id=ANY($3::text[]) OR (payload->>'device'='pc' AND payload->'termMonths'='6'::jsonb
        AND payload->>'scope'='category' AND COALESCE(NULLIF(payload->>'scopeId',''), payload->>'category')=$2))
      ORDER BY study_position NULLS LAST, id COLLATE "C") AS plans
    FROM product_row_state WHERE ${rowCoverage(["plans"])}`, [requiredMigrations, category, defaultIds]);
  return rows[0]?.plans;
}
