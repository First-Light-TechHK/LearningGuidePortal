import { backofficeOrderId, BackofficeOrderProblem } from "@/contracts/backoffice-orders";
import { orderIntegration } from "@/modules/order-management/backofficeHttp";
import { resolveHistoricalPayment } from "@/modules/order-management/historicalResolution";

export function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return orderIntegration(request, async () => {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || Object.keys(body).some(key => !["operatorId", "revision", "action"].includes(key))
      || !("operatorId" in body) || !("revision" in body) || typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision)
      || !("action" in body) || body.action !== "accept_historical" && body.action !== "verify_refund") {
      throw new BackofficeOrderProblem("invalid_input");
    }
    return resolveHistoricalPayment(backofficeOrderId((await context.params).id), backofficeOrderId(body.operatorId), body.action, body.revision);
  });
}
