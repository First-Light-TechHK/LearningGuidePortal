import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "pg";

// Only the pinned Actions service or a disposable cluster provisioned by
// pg-io-postgres.sh. Check the endpoint before connecting, then verify the
// actual server on the same connection that will create databases or schemas.
export function privateTarget(connection: string, env: Readonly<Record<string, string | undefined>>) {
  assert.ok(!env.PGHOSTADDR && !env.PGSERVICE && !env.PGSERVICEFILE, "Unexpected connection override");
  const url = new URL(connection);
  assert.equal(env.DATABASE_SSL, "0");
  assert.ok(url.protocol === "postgres:" || url.protocol === "postgresql:");
  assert.ok(url.username === "lg" && url.pathname === "/study_group_io" && !url.hash);
  const cluster = env.PG_IO_CLUSTER;
  const root = env.PG_IO_PRIVATE_ROOT;
  if (cluster === undefined && root === undefined) {
    assert.ok(env.GITHUB_ACTIONS === "true" && url.hostname === "127.0.0.1" &&
      url.port === "5432" && !url.search, "Expected the workflow PostgreSQL service");
    return { cluster, root };
  }
  assert.ok(cluster && /^lg_io_[0-9a-f]{24}$/.test(cluster), "Missing disposable cluster identity");
  if (root === undefined) {
    assert.ok(url.hostname === "127.0.0.1" && !url.search && url.port &&
      url.port === env.PG_IO_DOCKER_PORT, "Expected the container's published loopback port");
  } else {
    assert.ok(url.hostname === "localhost" && url.port === "5432" &&
      url.searchParams.size === 1 && url.searchParams.get("host") === root, "Unexpected socket directory");
    assert.ok(isAbsolute(root) && realpathSync(root) === root, "Expected a canonical private root");
    const parent = env.RUNNER_TEMP ?? env.TMPDIR ?? tmpdir();
    assert.ok(isAbsolute(parent) && dirname(root) === realpathSync(parent) &&
      /^lg-io-[a-zA-Z0-9]{8}$/.test(basename(root)), "Unexpected temporary root");
    for (const dir of [root, join(root, "pg")]) {
      const stat = lstatSync(dir);
      assert.ok(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
        "Expected private directories owned by this user");
    }
    const socket = lstatSync(join(root, ".s.PGSQL.5432"));
    assert.ok(socket.isSocket() && socket.uid === process.getuid?.(), "Unexpected PostgreSQL socket");
  }
  return { cluster, root };
}

export async function openPrivateDatabase(connection: string) {
  const { cluster, root } = privateTarget(connection, process.env);
  const client = new Client({ connectionString: connection, ssl: false });
  await client.connect();
  try {
    const { rows: [server] } = await client.query(`
      SELECT current_database() AS db, current_user AS owner, inet_server_port() AS port,
        current_setting('cluster_name') AS cluster, current_setting('data_directory') AS data,
        current_setting('unix_socket_directories') AS sockets, current_setting('listen_addresses') AS listen`);
    assert.ok(server.db === "study_group_io" && server.owner === "lg");
    if (cluster) assert.equal(server.cluster, cluster, "Unexpected PostgreSQL cluster");
    if (root) {
      assert.ok(server.port === null && server.listen === "" && server.sockets === root &&
        server.data === join(root, "pg"), "Unexpected private PostgreSQL layout");
    } else {
      assert.equal(server.port, 5432);
    }
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}
