import { getPool } from "@/services/persistence/db";

// Use the same search_path and role as productTransaction. A comma-separated
// has_table_privilege list means ANY privilege, so check each operation alone.
// Use the raw pool: the normal query() wrapper can bootstrap the schema.
export async function readDatabaseReadiness() {
  const { rows } = await getPool().query<{ database: boolean; payment: boolean }>(`
    SELECT
      writable AND COALESCE(has_table_privilege(files, 'SELECT')
        AND has_table_privilege(files, 'INSERT')
        AND has_table_privilege(files, 'UPDATE'), false) AS database,
      writable AND COALESCE(has_table_privilege(keys, 'SELECT')
        AND has_table_privilege(keys, 'INSERT')
        AND has_table_privilege(keys, 'UPDATE')
        AND has_table_privilege(receipts, 'SELECT')
        AND has_table_privilege(receipts, 'INSERT'), false) AS payment
    FROM (SELECT current_setting('transaction_read_only') = 'off' AS writable,
                 to_regclass('app_files') AS files,
                 to_regclass('product_payment_keys') AS keys,
                 to_regclass('stripe_payment_receipts') AS receipts) AS tables
  `);
  return { database: rows[0]?.database === true, paymentMigration: rows[0]?.payment === true };
}
