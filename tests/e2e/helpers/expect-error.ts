import { expect, type APIResponse } from "playwright/test";

export async function expectError(response: APIResponse, status: number, error: string) {
  expect(response.status(), response.url()).toBe(status);
  expect(await response.json()).toEqual({ ok: false, error });
}
