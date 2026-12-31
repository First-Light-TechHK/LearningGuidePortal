import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOrmMigrationsWithPlan, createMemoryOrm } from "../../services/dataMigrations";
import type { DataMigration } from "../../db/data-migrations/types";
import { compileOrmOps, executeOrmPlan, hydrateOrmFromSql, persistProductSnapshot, recordOrm } from "../../services/ormRuntime";

const wiki: DataMigration = {
  id: "010_compile_wiki",
  description: "Compile extra table and file writes.",
  touches: ["other", "files"],
  apply(orm) {
    const pages = orm.table<{ id: string; title: string }>("wiki_pages");
    pages.insert({ id: "public-policy", title: "Public policy" });
    orm.files.writeText("courses/economics/knowledge/public-policy/wiki/page.md", "# Public policy\n");
    return [{ action: "add", kind: "wiki_pages", id: "public-policy" }];
  },
};

const course: DataMigration = {
  id: "011_compile_course",
  description: "Compile a product course insert.",
  touches: ["courses"],
  apply(orm) {
    orm.table("courses").insert({ id: "roman-history" });
    return [{ action: "add", kind: "course", id: "roman-history" }];
  },
};

test("AWS compile maps extra tables to orm_rows and markdown to app_files SQL", async () => {
  const { report, plan } = await applyOrmMigrationsWithPlan(createMemoryOrm(), [wiki], { store: "sql" });
  assert.deepEqual(report.applied, ["010_compile_wiki"]);
  assert.equal(report.sql, plan.sql.length);
  assert.equal(report.objects, 0);
  assert.match(plan.sql.map((item) => item.text).join("\n"), /INSERT INTO orm_rows/);
  assert.match(plan.sql.map((item) => item.text).join("\n"), /INSERT INTO app_files/);
  assert.match(plan.sql.map((item) => item.text).join("\n"), /INSERT INTO data_migrations/);
  assert.equal(plan.sql.some((item) => item.values.includes("public-policy") && item.values.includes("wiki_pages")), true);
  assert.equal(plan.productTouched, false);
  assert.equal(process.env.DATABASE_URL || "", "");
});

test("AWS compile maps product rows to orm_rows, not only the JSON aggregate", async () => {
  const { plan } = await applyOrmMigrationsWithPlan(createMemoryOrm(), [course], { store: "sql" });
  assert.equal(plan.productTouched, true);
  assert.equal(plan.sql.some((item) => item.text.includes("orm_rows") && String(item.values[0]) === "courses" && String(item.values[1]) === "roman-history"), true);
  assert.equal(plan.sql.some((item) => item.text.includes("data_migrations") && item.values[0] === "011_compile_course"), true);
});

test("binary ORM files compile to S3 objects plus app_files pointers", () => {
  const recorded = recordOrm(createMemoryOrm());
  recorded.orm.files.writeText("covers/stoicism.png", "fakepng");
  const plan = compileOrmOps(recorded.ops, { s3Prefix: "learning-guide/dev" });
  assert.equal(plan.objects.length, 1);
  assert.equal(plan.objects[0].key, "learning-guide/dev/learning_guide/orm/covers/stoicism.png");
  assert.match(plan.sql[0].text, /storage, content, s3_key/);
  assert.equal(plan.sql[0].values[1], plan.objects[0].key);
});

test("executeOrmPlan runs compiled SQL and S3 puts without a real database", async () => {
  const { plan } = await applyOrmMigrationsWithPlan(createMemoryOrm(), [wiki], { store: "sql" });
  const sql: Array<{ text: string; values: unknown[] }> = [];
  const objects: Array<{ path: string; type: string }> = [];
  await executeOrmPlan(plan, {
    query: async (text, values = []) => {
      sql.push({ text, values });
      return { rows: [] };
    },
  }, async (relativePath, _body, contentType) => {
    objects.push({ path: relativePath, type: contentType });
    return relativePath;
  });
  assert.equal(sql.length, plan.sql.length);
  assert.equal(objects.length, plan.objects.length);
  assert.equal(process.env.DATABASE_URL || "", "");
});

test("hydrate merges SQL product rows onto the JSON aggregate without dropping other courses", async () => {
  const data = { courses: [{ id: "epicureanism", title: "Epicureanism" }], users: [{ id: "user-keep" }], dataMigrations: [] as string[] };
  await hydrateOrmFromSql(data, {
    query: async (text) => {
      if (text.includes("FROM data_migrations")) return { rows: [{ id: "001_add_stoicism" }] };
      if (text.includes("FROM orm_rows")) {
        return { rows: [{ table_name: "courses", id: "stoicism", payload: { id: "stoicism", title: "Stoicism" } }] };
      }
      if (text.includes("FROM app_files")) return { rows: [] };
      return { rows: [] };
    },
  });
  assert.deepEqual((data.courses as Array<{ id: string }>).map((item) => item.id).sort(), ["epicureanism", "stoicism"]);
  assert.equal((data.dataMigrations as string[]).includes("001_add_stoicism"), true);
});

test("product snapshot upserts live rows and deletes ids that left the aggregate", async () => {
  const sql: Array<{ text: string; values: unknown[] }> = [];
  await persistProductSnapshot({
    courses: [{ id: "stoicism", title: "Stoicism" }],
    users: [{ id: "user-keep" }],
    portalContent: { supportUrl: "https://example.test" },
    dataMigrations: ["001_add_stoicism"] as string[],
  }, {
    query: async (text, values = []) => {
      sql.push({ text, values });
      return { rows: [] };
    },
  });
  const deletes = sql.filter(item => item.text.includes("DELETE FROM orm_rows") && item.values.includes("courses"));
  assert.equal(deletes.length, 1);
  assert.deepEqual(deletes[0].values[deletes[0].values.indexOf("courses") + 1], ["stoicism"]);
  const batch = sql.find(item => item.text.includes("INSERT INTO orm_rows") && Array.isArray(item.values[0]) && item.values[0].includes("courses"));
  assert.ok(batch);
  assert.deepEqual(batch.values[0], ["courses", "users"]);
  assert.deepEqual(batch.values[1], ["stoicism", "user-keep"]);
  assert.deepEqual(batch.values[3], [1, 1]);
  assert.equal(sql.some((item) => item.text.includes("INSERT INTO orm_rows") && item.values[0] === "doc:portalContent"), true);
  assert.deepEqual(sql.filter(item => item.text.includes("INSERT INTO data_migrations")).map(item => item.values[0]), [["001_add_stoicism"]]);
});

test("Checkout compares locked raw JSON and positions before omitting a complete unchanged collection", async () => {
  const course = { id: "c", title: 'a, b: "quoted" \\ title' };
  const stable = { table_name: "courses", id: "c", original: JSON.stringify(course).replace(',"title"', ', "title"'), study_position: "1" };
  for (const [current, saved, expected] of [
    [[course], [stable], 1],
    [[course], [], 0],
    [[course], [{ ...stable, study_position: "2" }], 0],
    [[course, course], [stable], 0],
    [[course], [{ ...stable, id: "other" }], 0],
    [[{ id: "c", n: 9007199254740992 }], [{ ...stable, original: '{"id":"c","n":9007199254740993}' }], 0],
    [[{ ...course, title: "new" }], [stable], 0],
  ] as const) {
    const sent: string[] = [];
    const delta = { reason: "eligible" as const, checkMs: 0, skippedRows: 0, skippedBytes: 0, submittedRows: 0, submittedBytes: 0, batches: 0 };
    await persistProductSnapshot({ courses: current, users: [{ id: "u" }], orders: [{ id: "o" }] }, {
      query: async (sql, args = []) => {
        if (sql.includes("FOR UPDATE")) return { rows: [...saved] };
        if (sql.includes("FROM unnest($1::text[],") && Array.isArray(args[0])) sent.push(...args[0]);
        return { rows: [] };
      },
    }, delta);
    assert.equal(delta.skippedRows, expected);
    assert.equal(sent.includes("courses"), !expected);
    assert.ok(sent.includes("orders") && sent.includes("users"));
    assert.equal(delta.submittedRows, sent.length);
  }
});

test("large snapshots batch row writes while retaining all identifiers and payloads", async () => {
  const calls: Array<{text:string;values:unknown[]}> = [];
  const rows = Array.from({length: 2501}, (_,i) => ({id:`u${i}`,value:i}));
  await persistProductSnapshot({users:rows}, {query:async(text,values=[])=>{calls.push({text,values});return {rows:[]};}});
  const writes = calls.filter(call => call.text.includes('INSERT INTO orm_rows') && Array.isArray(call.values[0]) && call.values[0].includes('users'));
  assert.ok(writes.length <= 3, `expected bounded batches, got ${writes.length}`);
  assert.equal(writes.flatMap(call => call.values[1] as string[]).length, rows.length);
  assert.deepEqual(writes.flatMap(call => call.values[1] as string[]), rows.map(row => row.id));
  assert.deepEqual(writes.flatMap(call => call.values[3] as number[]), rows.map((_, i) => i + 1));
  const payloads = writes.flatMap(call => call.values[2] as string[]).map(value=>JSON.parse(value));
  assert.deepEqual(payloads,rows);
});

test('hydration keeps first matching duplicate position and appends new rows in order', async () => {
  const data: Record<string, unknown> = { users:[{id:'same',value:1},{id:'same',value:2}] };
  await hydrateOrmFromSql(data,{query:async(text) => ({rows:text.includes('FROM orm_rows') ? [
    {table_name:'users',id:'same',payload:{id:'same',value:3}},
    {table_name:'users',id:'new',payload:{id:'new',value:4}},
  ]:[]})});
  assert.deepEqual(data.users,[{id:'same',value:3},{id:'same',value:2},{id:'new',value:4}]);
});

test("notification overlays preserve prepend order, purge old copies and respect document precedence", async () => {
  for (const table_name of ["notifications", "notificationLog"]) {
    const initial = [{ id: "purged" }, { id: "retained" }];
    const rows = [
      { table_name, id: "first", study_position: "-1", payload: {id:"first"} },
      { table_name, id: "purged", study_position: "0", payload: {id:"purged",noticePurged:true} },
      { table_name, id: "last", study_position: "-2", payload: {id:"last"} },
      { table_name, id: "legacy", payload: {id:"legacy"} },
    ];
    const data: Record<string, unknown> = { [table_name]: initial.slice() };
    const db = { query: async (sql: string) => {
      if (sql.includes("AS has_positions")) return { rows: [{ has_positions: true }] };
      if (!sql.includes("FROM orm_rows")) return { rows: [] };
      assert.match(sql, /SELECT table_name, id, payload, study_position FROM orm_rows/);
      return { rows };
    } };
    await hydrateOrmFromSql(data, db);
    assert.deepEqual(data[table_name], [{id:"last"},{id:"first"},{id:"retained"},{id:"legacy"}]);
    const restored = { [table_name]: initial.slice() };
    await hydrateOrmFromSql(restored, { query: async (sql: string) => ({
      rows: sql.includes("AS has_positions") ? [{ has_positions: true }]
        : sql.includes("FROM orm_rows") ? [{table_name:"doc:" + table_name, id:table_name, payload:initial}, ...rows] : []
    }) });
    assert.deepEqual(restored[table_name], initial);
  }
});
