import { createHash, timingSafeEqual } from "node:crypto";
import { BackofficeOrderProblem } from "@/contracts/backoffice-orders";

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export async function orderIntegration(request: Request, work: () => Promise<unknown>, status = 200) {
  try {
    const expected = process.env.PORTAL_ORDERS_TOKEN?.trim();
    if (!expected) throw new BackofficeOrderProblem("integration_disabled");
    const token = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") || "")?.[1];
    if (!token || !timingSafeEqual(digest(token), digest(expected))) throw new BackofficeOrderProblem("invalid_token");
    return Response.json(await work(), { status, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const problem = error instanceof BackofficeOrderProblem ? error
      : new BackofficeOrderProblem(error instanceof SyntaxError ? "invalid_input" : "orders_unavailable");
    if (problem.code === "orders_unavailable") console.error("BackOffice order integration failed", error instanceof Error ? error.name : "unknown");
    return Response.json({ code: problem.code }, { status: problem.status, headers: { "Cache-Control": "private, no-store" } });
  }
}
