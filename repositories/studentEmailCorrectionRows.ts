import type { ProductUser, StudentAdminEvent } from "@/contracts/product";
import type { query } from "@/services/persistence/db";
import { readAccountById } from "./accountRows";
import { productRowTransaction, validRowKey } from "./productRowTransaction";
import { saveUserRow } from "./profileRows";
import { requiredMigrations, rowCoverage } from "./rowCoverage";
import { revokeUserSessions } from "./sessionWrite";

import { appendStudentAccessAudit, hasStudentAccess } from "./studentAccessRows";
import { retireMailboxProofRows } from "./mailboxProofRows";

type Correction = {
  user: ProductUser;
  event: StudentAdminEvent;
};

export function writeStudentEmailCorrection<T>(
  userId: string,
  email: string,
  prepare: (user: ProductUser | null, occupied: boolean) => Correction,
  result: (read: typeof query, user: ProductUser) => Promise<T>,
) {
  if (!validRowKey(email)) return Promise.resolve(undefined);
  return productRowTransaction("user", userId, async client => {
    const { rows: [state] } = await client.query<{ occupied: boolean }>(`
      SELECT EXISTS (
        SELECT FROM auth_users
        WHERE nullif(btrim(email),'') IS NOT NULL AND lower(btrim(email))=$2 AND id<>$3
      ) AS occupied
      FROM product_row_state
      WHERE auth_ready AND auth_reset_ready AND ${rowCoverage(["studentAdminEvents"])}`,
    [requiredMigrations, email, userId]);
    if (!state) return undefined;
    const current = await readAccountById(userId, client);
    if (current === undefined) return undefined;
    const { user, event } = prepare(current, state.occupied);
    if (!current || user.id !== userId || event.userId !== userId) {
      throw new Error("Student identity changed during email correction");
    }
    await saveUserRow(client, user, current);
    await retireMailboxProofRows(client, userId, event.createdAt);
    await revokeUserSessions(client, userId);
    const read: typeof query = (text, values) => client.query(text, values);
    if (await hasStudentAccess(read)) await appendStudentAccessAudit(read, [event]);
    else await client.query(`INSERT INTO orm_rows(table_name,id,payload,study_position)
      VALUES ('studentAdminEvents',$1,$2,nextval('registration_position'))`, [event.id, event]);
    return result(read, user);
  });
}
