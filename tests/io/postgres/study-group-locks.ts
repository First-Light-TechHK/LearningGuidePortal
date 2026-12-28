import { setTimeout as pause } from "node:timers/promises";
import { Client } from "pg";
import { requireDatabaseUrl } from "./harness";

// Detect an actual wait on the private transaction. Wall time alone can
// report a false lock violation while PostgreSQL waits for the external disk.
export async function withoutGroupTables(tables: string, action: () => Promise<void>) {
  const blocker = new Client({ connectionString: requireDatabaseUrl() });
  await blocker.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query(`LOCK TABLE ${tables} IN ACCESS EXCLUSIVE MODE`);
    const { rows: [owner] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    let finished = false;
    const work = action();
    const monitor = (async () => {
      while (!finished) {
        const { rows } = await blocker.query(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
          [owner.pid]);
        if (rows.length) throw new Error("action waited on unrelated relations");
        if (!finished) await pause(75);
      }
    })();
    try {
      await Promise.race([work, monitor]);
    } finally {
      finished = true;
      await monitor.catch(() => undefined);
      await blocker.query("ROLLBACK");
      await work.catch(() => undefined);
    }
  } finally {
    await blocker.end();
  }
}
