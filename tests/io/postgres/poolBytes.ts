import assert from "node:assert/strict";
import { Socket } from "node:net";
import type { TestContext } from "node:test";
import type { Pool, PoolClient } from "pg";

// Observe only this application's PostgreSQL traffic, including TCP in CI.
// The loopback object store and the separate fixture client must not count.
export function measurePoolBytes(t: TestContext, pool: Pool) {
  const sockets = new Set<Socket>();
  const track = (client: PoolClient) => {
    const stream = client.connection.stream;
    assert.ok(stream instanceof Socket, "Expected a PostgreSQL socket");
    sockets.add(stream);
  };
  pool.on("acquire", track);
  t.after(() => { pool.off("acquire", track); });
  return () => [...sockets].reduce((sum, socket) => sum + socket.bytesRead, 0);
}
