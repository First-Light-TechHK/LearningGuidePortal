import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { localIntegrationEnv } from "./local-integration-env.mjs";

const portal = fileURLToPath(new URL("../", import.meta.url));
const backoffice = path.resolve(portal, "../Backoffice-dev/server");
const stripe = process.argv.includes("--stripe");
const dev = process.argv.includes("--dev");

function localPort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`${label} must be a valid local port.`);
  return port;
}

async function ensurePortFree(port) {
  const probe = createServer().listen(port, "127.0.0.1");
  try {
    await once(probe, "listening");
  } catch (error) {
    if (error.code === "EADDRINUSE") throw new Error(`Port ${port} is in use. Stop the existing service in its terminal first.`);
    throw error;
  }
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
}

const children = [];
function start(cwd, entry, args, env, ipc = false) {
  const stdio = ipc ? ["inherit", "inherit", "inherit", "ipc"] : "inherit";
  const child = spawn(process.execPath, [entry, ...args], { cwd, env, stdio });
  children.push(child);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (child.connected) child.disconnect();
  else child.kill();
}

try {
  if (dev && !stripe) throw new Error("--dev requires --stripe for the source Sandbox launcher.");
  const portalEnv = parseEnv(await readFile(path.join(portal, ".env.local"), "utf8"));
  const backofficeEnv = parseEnv(await readFile(path.join(backoffice, ".env"), "utf8"));
  const database = new URL(process.env.DATABASE_URL ?? backofficeEnv.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname)) throw new Error("Feedback local startup requires a loopback Backoffice database.");
  const portalPort = localPort(process.env.STRIPE_LOCAL_PORT ?? portalEnv.STRIPE_LOCAL_PORT ?? "3014", "Portal port");
  const backofficePort = localPort(process.env.PORT ?? backofficeEnv.PORT ?? "3038", "Backoffice port");
  if (portalPort === backofficePort) throw new Error("Portal and Backoffice must use different listen ports.");
  await Promise.all([ensurePortFree(portalPort), ensurePortFree(backofficePort)]);
  if (!dev) {
    await access(path.join(portal, process.env.NEXT_DIST_DIR ?? portalEnv.NEXT_DIST_DIR ?? ".next", "BUILD_ID"))
      .catch(() => { throw new Error("Build Portal with npm run build first."); });
  }
  await access(path.join(backoffice, "dist/main.js"))
    .catch(() => { throw new Error("Build Backoffice in server/ with npm run build first."); });

  const backofficeUrl = `http://127.0.0.1:${backofficePort}`;
  const portalUrl = `http://127.0.0.1:${portalPort}`;
  const integrations = localIntegrationEnv({ portalUrl, backofficeUrl, portalEnv, backofficeEnv });
  const portalProcessEnv = {
    ...process.env,
    APP_ENV: "DEV",
    NEXT_DIST_DIR: process.env.NEXT_DIST_DIR ?? portalEnv.NEXT_DIST_DIR ?? ".next",
    NEXT_PUBLIC_APP_URL: portalUrl,
    STRIPE_LOCAL_PORT: String(portalPort),
    ...integrations.portal,
  };
  const interrupted = new Promise(resolve => {
    process.once("SIGINT", () => resolve(0));
    process.once("SIGTERM", () => resolve(0));
    if (process.connected) process.once("disconnect", () => resolve(0));
  });
  console.log(`Starting Portal at ${portalUrl}/en-GB/portal and Backoffice API at ${backofficeUrl}.`);
  process.exitCode = await Promise.race([
    interrupted,
    start(backoffice, "dist/main.js", [], { ...process.env, PORT: String(backofficePort), ...integrations.backoffice }),
    stripe
      ? start(portal, "scripts/local-stripe-sandbox.mjs", dev ? ["--dev"] : [], portalProcessEnv, true)
      : start(portal, "node_modules/next/dist/bin/next", ["start", "--hostname", "127.0.0.1", "--port", String(portalPort)], portalProcessEnv),
  ]);
} catch (error) {
  console.error(error instanceof TypeError ? "A local startup configuration value is invalid." : error.message);
  process.exitCode = 1;
} finally {
  for (const child of children) stop(child);
}
