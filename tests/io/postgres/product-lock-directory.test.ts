import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { ensureOrmRuntime, hydrateOrmFromSql, ORM_RUNTIME_DDL, persistProductSnapshot } from '../../../services/ormRuntime';
import { postgresSsl } from '../../../services/persistence/db';

test('a mixed snapshot preserves independent positions, non-product rows and billing updates', {
  skip: !process.env.NOTIFICATION_QA_DATABASE_URL,
}, async () => {
  const url = process.env.NOTIFICATION_QA_DATABASE_URL!;
  const db = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await db.connect();
  try {
    const schema = 'mixed_' + randomUUID().replaceAll('-', '');
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA ' + schema);
    await db.query('SET LOCAL search_path TO ' + schema);
    await db.query(ORM_RUNTIME_DDL);
    await db.query("INSERT INTO orm_rows(table_name,id,payload,updated_at) VALUES ('extension','extra','{}',now()),('quotes','old','{}',now())");
    const snapshot = {
      courses: Array.from({length:999}, (_,i) => ({id:'c'+i})),
      users: [{id:'u1'}, {id:'u2'}, {id:'u1',name:'winner'}],
      orders: [{id:'paid'}], subscriptions: [{id:'s'}], quotes: [],
      dataMigrations: Array.from({length:1001}, (_,i) => 'migration'+i),
      catalogueMigrations: ['migration0'],
    };
    const read = async () => (await db.query("SELECT table_name,id,payload,study_position::text AS pos,ctid::text AS tuple FROM orm_rows WHERE table_name IN ('users','orders','subscriptions','extension','quotes') ORDER BY table_name,id")).rows;
    await persistProductSnapshot(snapshot, db);
    const before = await read();
    assert.deepEqual(before.map(r => [r.table_name,r.id,r.pos]), [
      ['extension','extra',null], ['orders','paid','1'], ['subscriptions','s','1'], ['users','u1','2'], ['users','u2','1'],
    ]);
    assert.equal(before[3].payload.name,'winner');
    await persistProductSnapshot(snapshot, db);
    const after = await read();
    assert.equal(after[3].tuple,before[3].tuple);
    assert.notEqual(after[1].tuple,before[1].tuple);
    assert.notEqual(after[2].tuple,before[2].tuple);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM data_migrations')).rows[0].n,1001);
  } finally {
    try { await db.query('ROLLBACK'); } finally { await db.end(); }
  }
});

test('a mixed checkpoint consumes saved study order but backfills only missing grant positions', {
  skip: !process.env.NOTIFICATION_QA_DATABASE_URL,
}, async () => {
  const url = process.env.NOTIFICATION_QA_DATABASE_URL;
  assert.ok(url);
  const db = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await db.connect();
  try {
    const schema = 'mixed_order_' + randomUUID().replaceAll('-', '');
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA ' + schema);
    await db.query('SET LOCAL search_path TO ' + schema);
    await db.query(ORM_RUNTIME_DDL);
    await db.query('CREATE TABLE app_files(path text, storage text, content text)');
    await db.query(await readFile('db/migrations/073_study_order.sql', 'utf8'));
    await db.query(`INSERT INTO orm_rows(table_name,id,payload)
      SELECT name, id, jsonb_build_object('id',id)
      FROM (VALUES ('studyRecords','z'),('studyRecords','a'),('entitlements','g')) x(name,id)`);
    await db.query("INSERT INTO study_order_batches(start_at,ids) VALUES (0,ARRAY['z'])");
    const snapshot = { studyRecords: [], entitlements: [] };
    await hydrateOrmFromSql(snapshot, db);
    assert.deepEqual(snapshot.studyRecords, [{ id: 'z' }, { id: 'a' }]);
    assert.deepEqual(snapshot.entitlements, [{ id: 'g' }]);
    await persistProductSnapshot(snapshot, db);
    assert.deepEqual((await db.query('SELECT saved_study_order() AS ids')).rows[0].ids, []);
    const { rows } = await db.query(`SELECT id, study_position::text AS pos FROM orm_rows
      WHERE table_name IN ('studyRecords', 'entitlements') ORDER BY id`);
    assert.deepEqual(rows, [{ id: 'a', pos: null }, { id: 'g', pos: '1' }, { id: 'z', pos: null }]);
  } finally {
    try { await db.query('ROLLBACK'); } finally { await db.end(); }
  }
});

// Run only against an explicitly supplied disposable database.
test('PostgreSQL product writes do not require a local lock directory', {skip: !process.env.NOTIFICATION_QA_DATABASE_URL}, async () => {
  const original = process.cwd();
  const directory = await mkdtemp(path.join(tmpdir(), 'lg-pg-lock-test-'));
  process.chdir(directory);
  process.env.DATABASE_URL = process.env.NOTIFICATION_QA_DATABASE_URL;
  process.env.DATA_S3_BUCKET = 'local-test-only';
  process.env.STORAGE_BACKEND = 'postgres';
  try {
    const { editProductData } = await import('../../../services/productStore');
    await editProductData(data => data.users.length);
    await assert.rejects(access(path.join(directory, 'data/knowledge_system/learning_guide/product.json.lock')));
  } finally {
    const { getPool } = await import('../../../services/persistence/db');
    await getPool().end();
    process.chdir(original);
    await rm(directory,{recursive:true,force:true});
  }
});

for (const table of ['studyRecords', 'entitlements'] as const) test(`product snapshots replace only changed ${table} tuples and restore the latest data`, {
  skip: !process.env.NOTIFICATION_QA_DATABASE_URL,
}, async t => {
  const connectionString = process.env.NOTIFICATION_QA_DATABASE_URL;
  assert.ok(connectionString);
  const db = new Client({ connectionString, ssl: postgresSsl(connectionString) });
  await db.connect();
  try {
    // Neither the destructive reconciliation nor its fixtures can touch the shared schema.
    const schema = 'snapshot_' + randomUUID().replaceAll('-', '');
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA ' + schema);
    await db.query('SET LOCAL search_path TO ' + schema);
    await db.query(ORM_RUNTIME_DDL);
    await db.query('CREATE TEMP TABLE app_files(path text, storage text, content text)');
    // Within one transaction xmin and now() stay constant. A physical UPDATE,
    // including a HOT update, must produce a different tuple location.
    const versions = async () => new Map((await db.query<{ id: string; tuple: string }>(
      "SELECT id, ctid::text AS tuple FROM orm_rows WHERE table_name = $1", [table]
    )).rows.map(row => [row.id, row.tuple]));
    const stable = Array.from({ length: 1001 }, (_, n) => ({ id: 'fixed-' + n, point: n }));
    const initial = [
      ...stable, { id: 'order', list: [1, 2] }, { id: 'number', point: 2 },
      { id: 'type', point: 1 }, { id: 'remove' },
    ];
    const data = { [table]: initial, dataMigrations: ['a'], catalogueMigrations: ['a', 'b'] };
    await persistProductSnapshot(data, db);
    await db.query(`UPDATE orm_rows SET payload = '{"point":1.00,"id":"fixed-1"}'::jsonb
      WHERE table_name = $1 AND id = 'fixed-1'`, [table]);
    const before = await versions();
    assert.equal(before.size, initial.length);
    await persistProductSnapshot(data, db);
    const replaced = (prior: Map<string, string>, current: Map<string, string>) => [...current]
      .filter(([id, tuple]) => prior.has(id) && prior.get(id) !== tuple).map(([id]) => id).sort();
    const replay = await versions();
    assert.equal(replaced(before, replay).length, 0, 'an unchanged save created new tuple versions');
    assert.deepEqual(replay, before);

    const changed = [
      { id: 'order', list: [2, 1] }, { id: 'number', point: 3 }, { id: 'type', point: '1' },
    ];
    const latest = [...stable, ...changed, { id: 'new' }];
    await persistProductSnapshot({ [table]: [{ id: 'number', point: 0 }, ...latest] }, db);
    const after = await versions();
    const replacements = replaced(before, after);
    assert.deepEqual(replacements, ['number', 'order', 'type']);
    t.diagnostic(`${table} unchanged save 0/${before.size} replaced, edited save ${replacements.length} replaced`);

    const restored = { studyRecords: [] as { id: string }[], entitlements: [] as { id: string }[], dataMigrations: [] as string[] };
    await hydrateOrmFromSql(restored, db);
    const keyed = (rows: { id: string }[]) => new Map(rows.map(row => [row.id, row]));
    assert.deepEqual(restored[table].map(row => row.id), latest.map(row => row.id),
      'the last occurrence supplies both the value and the ordinal');
    assert.deepEqual(keyed(restored[table]), keyed(latest), 'insert, delete or last duplicate ID was lost');
    assert.deepEqual(restored.dataMigrations.sort(), ['a', 'b']);
    // Swap just two rows across the bulk writer's batch boundary.
    const moved = latest.slice();
    [moved[999], moved[1000]] = [moved[1000], moved[999]];
    await persistProductSnapshot({ [table]: moved }, db);
    const reordered = await versions();
    assert.deepEqual(replaced(after, reordered), ['fixed-1000', 'fixed-999']);
    restored[table] = [];
    await hydrateOrmFromSql(restored, db);
    assert.deepEqual(restored[table], moved);
    await persistProductSnapshot({ [table]: moved }, db);
    assert.deepEqual(await versions(), reordered);
    await persistProductSnapshot({ [table]: [] }, db);
    assert.equal((await versions()).size, 0);
  } finally {
    try { await db.query('ROLLBACK'); } finally { await db.end(); }
  }
});

test('sparse grants survive a checkpoint without renumbering, including tied and historical rows', {
  skip: !process.env.NOTIFICATION_QA_DATABASE_URL,
}, async () => {
  const url = process.env.NOTIFICATION_QA_DATABASE_URL;
  assert.ok(url);
  const db = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await db.connect();
  try {
    const schema = 'grants_' + randomUUID().replaceAll('-', '');
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA ' + schema);
    await db.query('SET LOCAL search_path TO ' + schema);
    await db.query(ORM_RUNTIME_DDL);
    await db.query('CREATE TEMP TABLE app_files(path text, storage text, content text)');
    await db.query(`INSERT INTO orm_rows(table_name,id,payload,study_position)
      SELECT 'entitlements', id, jsonb_build_object('id',id,'userId',id,'state','active'), pos
      FROM (VALUES ('original',1::bigint),('z',9007199254740993),('a',9007199254740993),('b',9007199254740994)) s(id,pos)`);
    const rows = async () => (await db.query<{ id: string; tuple: string; position: string | null }>(
      `SELECT id, ctid::text AS tuple, study_position::text AS position FROM orm_rows
       WHERE table_name='entitlements' ORDER BY study_position NULLS LAST,id COLLATE "C"`)).rows;
    const grant = (id: string) => ({ id, userId: id, state: 'active' });
    const original = ['original', 'a', 'z', 'b'].map(grant);
    const data = { entitlements: [grant('original')] };
    await hydrateOrmFromSql(data, db);
    assert.deepEqual(data.entitlements, original);
    const before = await rows();
    await persistProductSnapshot(data, db);
    assert.deepEqual(await rows(), before, 'no changes should create zero physical updates');
    const updated = [grant('new'), grant('original'), { ...grant('a'), state: 'revoked' }, grant('b'), grant('last')];
    await persistProductSnapshot({ entitlements: updated }, db);
    const after = await rows();
    assert.deepEqual(after.map(r => r.id), updated.map(g => g.id));
    assert.deepEqual(after[1], before[0]);
    assert.deepEqual(after[3], before[3]);
    assert.notEqual(after[2].tuple, before[1].tuple);
    const restored = { entitlements: [] };
    await hydrateOrmFromSql(restored, db);
    assert.deepEqual(restored.entitlements, updated);

    // Legacy NULL positions still need backfill. A real move across a gapless
    // boundary, or an append beyond bigint, must safely reassign positions.
    await db.query(`UPDATE orm_rows SET study_position=NULL WHERE table_name='entitlements' AND id='last'`);
    await persistProductSnapshot({ entitlements: updated }, db);
    assert.deepEqual((await rows()).map(r => r.position), after.map(r => r.position));
    await db.query(`UPDATE orm_rows SET study_position=9223372036854775807 WHERE table_name='entitlements' AND id='last'`);
    const more = [...updated, grant('next')];
    await persistProductSnapshot({ entitlements: more }, db);
    assert.deepEqual((await rows()).map(r => r.id), more.map(r => r.id));
    const moved = [more[3], ...more.slice(0, 3), ...more.slice(4)];
    await persistProductSnapshot({ entitlements: moved }, db);
    const reloaded = { entitlements: [] };
    await hydrateOrmFromSql(reloaded, db);
    assert.deepEqual(reloaded.entitlements, moved);
  } finally {
    try { await db.query('ROLLBACK'); } finally { await db.end(); }
  }
});

test('an upgraded ORM can boot again without locking ordinary readers out', {
  skip: !process.env.NOTIFICATION_QA_DATABASE_URL,
}, async () => {
  const connectionString = process.env.NOTIFICATION_QA_DATABASE_URL;
  assert.ok(connectionString);
  const db = new Client({ connectionString, ssl: postgresSsl(connectionString) });
  const schema = 'orm_upgrade_' + randomUUID().replaceAll('-', '');
  await db.connect();
  try {
    await db.query('CREATE SCHEMA ' + schema);
    await db.query('SET search_path TO ' + schema);
    await db.query(await readFile('db/migrations/010_orm_runtime.sql', 'utf8'));
    await db.query(`INSERT INTO orm_rows(table_name,id,payload) VALUES ('studyEvents','old','{"id":"old"}')`);
    await ensureOrmRuntime(db);
    const upgraded = await db.query("SELECT payload, study_position FROM orm_rows WHERE id='old'");
    assert.deepEqual(upgraded.rows, [{ payload: { id: 'old' }, study_position: null }]);

    // Inspect locks in a fresh transaction, after the one-time ALTER committed.
    // No timing threshold or competing connection is needed.
    await db.query('BEGIN');
    await ensureOrmRuntime(db);
    const locks = await db.query(`SELECT mode FROM pg_locks
      WHERE pid=pg_backend_pid() AND relation='orm_rows'::regclass AND granted
        AND mode='AccessExclusiveLock'`);
    assert.deepEqual(locks.rows, [], 'a no-op boot holds an exclusive table lock until migration commit');
  } finally {
    try {
      await db.query('ROLLBACK');
      await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await db.end(); }
  }
});
