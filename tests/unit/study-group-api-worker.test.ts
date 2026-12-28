import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { GET } from "../../app/api/study-groups/route";
import { startStudyGroupRescheduleWorker } from "../../modules/group-study/runtime";

async function readInWorker() {
  const intervals = mock.method(globalThis, "setInterval");
  const info = mock.method(console, "info", () => {});
  startStudyGroupRescheduleWorker();
  const statuses = [];
  for (const view of ["discover", "mine", "courses"]) {
    const response = await GET(new Request("http://localhost/api/study-groups?view=" + view));
    statuses.push(response.status);
  }
  const health = info.mock.calls.some(({ arguments: args }) => String(args[0]).includes("study_group.livekit_health"));
  parentPort!.postMessage({ statuses, intervals: intervals.mock.callCount(), health });
}

if (!isMainThread) {
  void readInWorker();
} else {
  test("worker reads keep access rules without launching room health or background jobs", async () => {
    const root = process.cwd();
    const execArgv = ["--require", require.resolve("tsx/cjs"), "--require", path.resolve("scripts/register-tsconfig-paths.cjs")];
    const dir = await mkdtemp(path.join(tmpdir(), "lg-worker-"));
    try {
      process.chdir(dir);
      const worker = new Worker(__filename, { execArgv, workerData: { portalApi: true },
        env: { APP_ENV: "DEV", STORAGE_BACKEND: "local", PORTAL_COURSE_SOURCE: "store",
          HOME: dir, TMPDIR: dir, TSX_DISABLE_CACHE: "1", AWS_EC2_METADATA_DISABLED: "true" } });
      try {
        const [result] = await once(worker, "message");
        assert.deepEqual(result, { statuses: [200, 401, 401], intervals: 0, health: false });
      } finally {
        await worker.terminate();
      }
    } finally {
      process.chdir(root);
      await rm(dir, { recursive: true, force: true });
    }
  });
}
