import { paymentLease } from "./paymentLease";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PaymentQueue, PaymentTask } from "@/contracts/reconciliation";
import { atomicWriteJson } from "@/services/fileStore";
import { persistenceEnabled } from "@/services/persistence/config";
import { ensureSchema, getPool, type query } from "@/services/persistence/db";
import { appEnvironment, isProductionEnvironment } from "@/services/runtimeConfig";
import { stripeSandboxEnvironment } from "@/services/stripeSandboxEnvironment";
import { productDir, withProductFileLock } from "./productRepository";

function queueName() {
  const scope = stripeSandboxEnvironment() || appEnvironment().replace("/", "-");
  if (!/^[A-Z0-9_-]+$/.test(scope)) throw new Error("Unknown payment environment.");
  return "payment-recovery-" + scope + (isProductionEnvironment() ? "-live" : "-test") + ".json";
}

async function localQueue(file: string): Promise<PaymentQueue> {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { jobs: {} };
    throw error;
  }
}

// Mutations are synchronous. Stripe calls and product writes always run outside this lock.
export async function editPaymentQueue<T>(mutate: (queue: PaymentQueue) => T): Promise<T> {
  if (!persistenceEnabled()) {
    return withProductFileLock(async () => {
      const file = path.join(productDir(), queueName());
      const state = await localQueue(file);
      const result = mutate(state);
      await atomicWriteJson(file, state);
      return result;
    });
  }
  await ensureSchema();
  const key = "learning_guide/" + queueName();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO app_files(path, storage, content, byte_size, content_type)
      VALUES ($1, 'db', '{"jobs":{}}', 11, 'application/json') ON CONFLICT(path) DO NOTHING`, [key]);
    const { rows } = await client.query("SELECT content FROM app_files WHERE path=$1 FOR UPDATE", [key]);
    const queue: PaymentQueue = JSON.parse(rows[0].content);
    const result = mutate(queue);
    const content = JSON.stringify(queue);
    if (content !== rows[0].content) await client.query(
      "UPDATE app_files SET content=$2,byte_size=$3,updated_at=NOW() WHERE path=$1", [key, content, Buffer.byteLength(content)]);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function readPaymentQueue(read?: typeof query): Promise<PaymentQueue> {
  // Validate the lease on the product transaction's connection and hold it until commit.
  if (read) {
    const result = await read("SELECT content FROM app_files WHERE path=$1 FOR UPDATE", ["learning_guide/" + queueName()]);
    return result.rows.length ? JSON.parse(result.rows[0].content) : { jobs: {} };
  }
  if (!persistenceEnabled()) return localQueue(path.join(productDir(), queueName()));
  await ensureSchema();
  const result = await getPool().query("SELECT content FROM app_files WHERE path=$1", ["learning_guide/" + queueName()]);
  return result.rows.length ? JSON.parse(result.rows[0].content) : { jobs: {} };
}

export function runClaimed<T>(task: PaymentTask, operation: () => Promise<T>) {
  return paymentLease.run(async read => {
    if (!ownsTask(await readPaymentQueue(read), task)) throw new Error("Recovery lease expired.");
  }, operation);
}

export function ownsTask(queue: PaymentQueue, task: PaymentTask) {
  const lease = queue.jobs[task.key]?.lease;
  return Boolean(lease && lease.until > Date.now() && lease.token === task.lease?.token);
}
