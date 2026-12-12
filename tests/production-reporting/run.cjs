'use strict'

// Run after npm run build. This entry point never accepts a database URL.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { execFileSync, spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { createServer } = require('node:net')
const { resolve, join } = require('node:path')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const hex = n => randomBytes(n).toString('hex')
const hkDay = (offset = 0) => new Date(Date.now() + 8 * 3600000 + offset * 86400000).toISOString().slice(0, 10)
let stage = 'preflight'
let next, cluster, root
async function port() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const number = String(server.address().port)
  server.close()
  await once(server, 'close')
  return number
}

function cleanup() {
  if (next?.exitCode === null && !next.signalCode) next.kill()
  if (cluster) cluster()
  if (root) fs.rmSync(root, { recursive: true, force: true })
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  try { cleanup() } finally { process.exit(130) }
})

async function run() {
  assert.equal(process.argv.length, 4, 'pass PostgreSQL 16 bin directory and source SHA')
  assert(!Object.keys(process.env).some(key => /^(DATABASE_URL|PG(HOST|HOSTADDR|PORT|USER|PASSWORD|DATABASE|DATA|SERVICE|SERVICEFILE))$/.test(key)))
  process.chdir(resolve(__dirname, '../..'))
  assert(!fs.readdirSync('.').some(name => name.startsWith('.env') && !['.env.example', '.env.sample'].includes(name)))
  const head = process.argv[3]
  assert.match(head, /^[0-9a-f]{40}$/)
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), head)
  for (const name of ['run.cjs', 'contract.cjs']) {
    const archived = execFileSync('git', ['show', head + ':tests/production-reporting/' + name])
    assert(fs.readFileSync(join(__dirname, name)).equals(archived), 'probe differs from the selected commit')
  }
  const contract = require('./contract.cjs')
  const identity = JSON.parse(fs.readFileSync('.next/build-identity.json', 'utf8'))
  const { sourceDigest } = await import('../../scripts/write-build-identity.mjs')
  assert.equal(identity.buildCommit, head)
  assert.equal(identity.sourceDigest, sourceDigest(process.cwd()))
  assert.equal(identity.buildId, fs.readFileSync('.next/BUILD_ID', 'utf8').trim())
  root = fs.realpathSync(fs.mkdtempSync('/tmp/lg-reports-'))
  const bin = resolve(process.argv[2])
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, LANG: 'C', AWS_EC2_METADATA_DISABLED: 'true', NEXT_TELEMETRY_DISABLED: '1' }
  const exec = (cmd, args, extra = {}) => execFileSync(cmd, args, { env: { ...env, ...extra },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })
  const pg = (cmd, args, extra) => exec(join(bin, cmd), args, extra)
  assert.match(pg('postgres', ['--version']), /PostgreSQL\) 16\./)
  stage = 'private-cluster'
  const data = join(root, 'pg')
  const password = hex(32), owner = 'qa_' + hex(12)
  const dbPort = await port(), nextPort = await port()
  assert.notEqual(dbPort, nextPort)
  const pwfile = join(root, 'pw')
  fs.writeFileSync(pwfile, password + '\n', { mode: 0o600 })
  pg('initdb', ['-L', pg('pg_config', ['--sharedir']).trim(), '-D', data, '-U', owner, '-A', 'scram-sha-256',
    '--pwfile', pwfile, '--no-locale', '--encoding=UTF8'])
  fs.unlinkSync(pwfile)
  const stop = () => pg('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop'])
  cluster = () => { if (fs.existsSync(join(data, 'postmaster.pid'))) stop() }
  pg('pg_ctl', ['-D', data, '-l', join(root, 'pg.log'), '-w', '-o',
    `-h 127.0.0.1 -k ${root} -p ${dbPort} -c cluster_name=${owner}`, 'start'])
  const today = hkDay()
  function sql(statement) {
    assert.equal(hkDay(), today)
    const guard = `DO $$ BEGIN IF current_setting('data_directory') <> '${data}'
      OR current_setting('cluster_name') <> '${owner}' OR current_database() <> 'postgres'
      OR current_user <> '${owner}' OR inet_server_addr() <> '127.0.0.1'::inet THEN
      RAISE EXCEPTION 'wrong cluster'; END IF; END $$;`
    return pg('psql', ['-X', '-w', '-h', '127.0.0.1', '-p', dbPort, '-d', 'postgres', '-U', owner,
      '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', 'BEGIN; ' + guard + statement + '; COMMIT;'], { PGPASSWORD: password })
  }
  sql('SELECT 1')
  stage = 'schema'
  const portal = 'http://127.0.0.1:' + nextPort
  const token = hex(32)
  const app = { ...env, APP_ENV: 'DEV', PAYMENT_MODE: 'demo', ADMIN_HOSTS: 'admin.invalid',
    STORAGE_BACKEND: 'postgres', DATA_S3_BUCKET: 'local-fixture.invalid', DATABASE_SSL: '0',
    DATABASE_URL: `postgresql://${owner}:${password}@127.0.0.1:${dbPort}/postgres?sslmode=disable`,
    PORTAL_STUDENTS_TOKEN: token, SESSION_SECRET: hex(32), REPORTING_ANALYTICS_APPROVED: 'true',
    REPORTING_ANALYTICS_START_DATE: hkDay(-10), REPORTING_ANALYTICS_VERIFIED_THROUGH: hkDay(-1) }
  exec(process.execPath, ['--import', 'tsx', '--require', './scripts/register-tsconfig-paths.cjs', '-e',
    "const db=require('./services/persistence/db.ts'); db.ensureSchema().then(()=>db.getPool().end())"], app)
  sql("INSERT INTO app_files(path,storage,content,byte_size) VALUES ('learning_guide/product.json','db','{}',2)")
  stage = 'next-readiness'
  next = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', nextPort],
    { env: app, stdio: 'ignore' })
  for (let i = 0; i < 60; i++) {
    assert.equal(next.exitCode, null)
    const res = await fetch(portal + '/api/integration/reporting/students?period=1', {
      signal: AbortSignal.timeout(2000), redirect: 'error',
    }).catch(() => null)
    if (res?.status === 401) break
    assert(i < 59, 'Next did not become ready')
    await delay(250)
  }
  const result = await contract({ portal, token, sql, today, stage: name => { stage = name } })
  assert.equal(today, hkDay())
  console.log(JSON.stringify({ portalSha: head, portalDigest: identity.sourceDigest, ...result }))
}

run().finally(cleanup).catch(error => {
  const line = error.stack?.match(/(?:contract|run)\.cjs:\d+/)?.[0] ?? ''
  console.error('Reporting regression failed at', stage, line)
  process.exitCode = 1
})
