import { backofficeOrderId, BackofficeOrderProblem } from "@/contracts/backoffice-orders";
import { orderIntegration } from "@/modules/order-management/backofficeHttp";
import { confirmOrderRefund } from "@/modules/order-management/backofficeService";

export function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return orderIntegration(request, async () => {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || Object.keys(body).some(key => !["operatorId", "revision"].includes(key))
      || !("revision" in body) || typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision)) {
      throw new BackofficeOrderProblem("invalid_input");
    }
    return confirmOrderRefund(backofficeOrderId((await context.params).id), backofficeOrderId((body as { operatorId?: unknown }).operatorId), body.revision);
  });
}
