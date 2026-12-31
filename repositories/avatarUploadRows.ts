import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";

export type AvatarUploadIntent = { key: string; user_id: string; object_key: string };

export async function reserveAvatarUpload(userId: string, key: string, objectKey: string | undefined) {
  if (!objectKey || !persistenceEnabled()) return false;
  // A bounded publication window allows another instance to fence a dead
  // writer. Longer uploads can fail safely without replacing the old image.
  await query(`INSERT INTO avatar_upload_intents(key,user_id,object_key,publish_until,recover_after)
    VALUES ($1,$2,$3,clock_timestamp()+interval '15 minutes',clock_timestamp()+interval '15 minutes')`,
    [key,userId,objectKey]);
  return true;
}

export async function finishAvatarUpload(read: typeof query, userId: string, key: string) {
  const { rowCount } = await read(`DELETE FROM avatar_upload_intents WHERE key=$1 AND user_id=$2
    AND abandoned_at IS NULL AND publish_until>clock_timestamp()`, [key,userId]);
  if (rowCount !== 1) throw new Error("Avatar upload is no longer publishable.");
}

export async function abandonAvatarUpload(userId: string, key: string) {
  const { rows: [intent] } = await query<AvatarUploadIntent>(`UPDATE avatar_upload_intents
    SET abandoned_at=COALESCE(abandoned_at,clock_timestamp()), recover_after=clock_timestamp()
    WHERE key=$1 AND user_id=$2 RETURNING key,user_id,object_key`, [key,userId]);
  return intent;
}

export async function claimAbandonedAvatarUploads(userId?: string) {
  const { rows } = await query<AvatarUploadIntent>(`WITH due AS (
    SELECT key FROM avatar_upload_intents WHERE recover_after<=clock_timestamp()
      AND ($1::text IS NULL OR user_id=$1)
    ORDER BY recover_after,key LIMIT 20 FOR UPDATE SKIP LOCKED
  ) UPDATE avatar_upload_intents i SET abandoned_at=COALESCE(i.abandoned_at,clock_timestamp()),
    recover_after=clock_timestamp()+interval '1 minute' FROM due WHERE i.key=due.key
    RETURNING i.key,i.user_id,i.object_key`, [userId ?? null]);
  return rows;
}

export async function avatarUploadIsReferenced(intent: AvatarUploadIntent) {
  const { rows: [result] } = await query<{ found: boolean }>(`SELECT EXISTS (
    SELECT FROM auth_users WHERE id=$1 AND extra->>'avatarPath'=$2
    UNION ALL SELECT FROM orm_rows WHERE table_name='users' AND id=$1 AND payload->>'avatarPath'=$2
    UNION ALL SELECT FROM orm_rows r, LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(r.payload)='array' THEN r.payload ELSE '[]'::jsonb END) u
      WHERE r.table_name='doc:users' AND u->>'id'=$1 AND u->>'avatarPath'=$2
  ) AS found`, [intent.user_id,intent.key]);
  return result?.found === true;
}

export async function settleAvatarUploadCleanup(intent: AvatarUploadIntent, uploadFinished = false) {
  // A lost PUT result can be followed by a late object. Keep the fence for
  // another cleanup at the end of the uncertainty window.
  const keys = [intent.key, intent.user_id, intent.object_key];
  const { rowCount } = await query(`DELETE FROM avatar_upload_intents WHERE key=$1 AND user_id=$2 AND object_key=$3
    AND abandoned_at IS NOT NULL AND ($4 OR abandoned_at<=clock_timestamp()-interval '15 minutes')`,
    [...keys, uploadFinished]);
  if (!rowCount && !uploadFinished) await query(`UPDATE avatar_upload_intents
    SET recover_after=GREATEST(recover_after,abandoned_at+interval '15 minutes')
    WHERE key=$1 AND user_id=$2 AND object_key=$3 AND abandoned_at IS NOT NULL`, keys);
}
