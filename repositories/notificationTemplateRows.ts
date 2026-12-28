import type { PoolClient } from "pg";
import type { ProductData } from "@/contracts/product";
import { ensureNotificationTemplatesInData, updateTemplateInData, type TemplateUpdateInput } from "@/services/notifications/core";
import { hasOptionalEmail } from "@/services/notifications/templates";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type Templates = Pick<ProductData, "notificationTemplates">;
const templateCoverage = rowCoverage(["notificationTemplates"]);
const mailCoverage = rowCoverage(["notificationTemplates", "notifications"]);

export async function readTemplateRows(id?: string, client?: PoolClient, mayChangeMail = false) {
  if (!persistenceEnabled() || (id !== undefined && !validRowKey(id))) return undefined;
  const sql = `SELECT ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationTemplates'
      AND ($2::text IS NULL OR id IN ($2,'SUB_RENEWAL_REMINDER'))) AS "notificationTemplates"
    FROM product_row_state WHERE notice_rows AND ${mayChangeMail ? mailCoverage : templateCoverage}`;
  const values = [requiredMigrations, id ?? null];
  const { rows } = client ? await client.query<Templates>(sql, values) : await query<Templates>(sql, values);
  return rows[0];
}

export function updateTemplateRows(input: TemplateUpdateInput) {
  if (!validRowKey(input.id)) return undefined;
  // Optional-mail changes and delivery claims use the same notification
  // lock. Only the selected template and its outstanding mail can change.
  return productRowTransaction("notice", "scheduler", async client => {
    const stored = await readTemplateRows(input.id, client, input.emailEnabled !== undefined && hasOptionalEmail(input.id));
    if (!stored) return undefined;
    const data = { ...stored, notifications: [] };
    ensureNotificationTemplatesInData(data);
    const previousEmail = data.notificationTemplates?.find(template => template.id === input.id)?.emailEnabled;
    const result = updateTemplateInData(data, input);
    if (!result.ok) return result;
    await client.query(`INSERT INTO orm_rows(table_name,id,payload)
      VALUES ('notificationTemplates',$1,$2::jsonb)
      ON CONFLICT (table_name,id) DO UPDATE SET payload=EXCLUDED.payload,updated_at=NOW()`,
    [input.id, result.template]);
    if (result.template.emailEnabled !== previousEmail) {
      // This SQL mirrors clearPendingEmail and checks for an outstanding
      // payload/lease before touching a physical row.
      await client.query(`UPDATE orm_rows SET
        payload=payload - ARRAY['params','emailCopy','emailClaimedAt'],updated_at=NOW()
        WHERE table_name='notifications' AND payload->>'templateId'=$1
          AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb
          AND payload ?| ARRAY['params','emailCopy','emailClaimedAt']`, [input.id]);
    }
    return result;
  });
}

/** Replacement documents are authoritative on the compatibility path. */
export async function syncTemplateDocuments(execute: typeof query,
  data: Pick<ProductData, "notificationTemplates" | "notifications">, mailChanged: boolean) {
  const names = mailChanged ? ["doc:notificationTemplates", "doc:notifications"] : ["doc:notificationTemplates"];
  const { rows } = await execute<{ table_name: string }>(
    "SELECT table_name FROM orm_rows WHERE table_name=ANY($1::text[]) FOR UPDATE", [names]);
  if (new Set(rows.map(row => row.table_name)).size !== rows.length) throw new Error("Ambiguous notification documents.");
  for (const { table_name } of rows) {
    const updated = table_name === "doc:notifications" ? data.notifications : data.notificationTemplates;
    await execute("UPDATE orm_rows SET payload=$2::jsonb,updated_at=NOW() WHERE table_name=$1",
      [table_name, JSON.stringify(updated)]);
  }
}
