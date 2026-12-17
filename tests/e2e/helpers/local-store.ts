import { test } from "playwright/test";

// The Next server and Playwright workers are separate processes. A temporary
// working directory alone does not prevent the worker using remote storage.
export function useLocalStore() {
  let original: string | undefined;
  test.beforeAll(() => {
    original = process.env.STORAGE_BACKEND;
    process.env.STORAGE_BACKEND = "local";
  });
  test.afterAll(() => {
    if (original === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = original;
  });
}
