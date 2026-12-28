import { dataMigrations } from "@/db/data-migrations";
export const requiredMigrations = dataMigrations.map(migration => migration.id);

// Only static repository-owned identifiers may enter the SQL. Values, including
// course keys and user IDs, always use parameters. A document overrides a
// collection even when the document itself is an empty array.
export function rowCoverage(tables: readonly string[], param = "$1") {
  if (!/^\$[1-9][0-9]*$/.test(param)) throw new Error("Invalid migration parameter");
  const docs = [...new Set([...tables, "dataMigrations", "catalogueMigrations"])].map(name => {
    if (!/^[a-zA-Z]+$/.test(name)) throw new Error("Invalid collection");
    return `'doc:${name}'`;
  });
  // Only the overlay published atomically with this exact revision is trusted.
  const overlay = tables.includes("adminCatalogueSnapshot")
    ? " AND NOT (table_name='doc:adminCatalogueSnapshot' AND id='adminCatalogueSnapshot' AND payload IS NOT DISTINCT FROM catalogue)"
    : "";
  return `singleton AND ordered_rows
    AND NOT EXISTS (SELECT id FROM unnest(${param}::text[]) AS needed(id) EXCEPT SELECT id FROM data_migrations)
    AND 0 = (SELECT count(*) FROM orm_rows WHERE table_name IN (${docs.join(",")})${overlay})`;
}
