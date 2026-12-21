import { backofficeOrderId, BackofficeOrderProblem } from "@/contracts/backoffice-orders";
import { orderIntegration } from "@/modules/order-management/backofficeHttp";
import { previewOrderRefund } from "@/modules/order-management/backofficeRefund";

export function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return orderIntegration(request, async () => {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || !("operatorId" in body)) throw new BackofficeOrderProblem("invalid_input");
    backofficeOrderId(body.operatorId);
    return previewOrderRefund(backofficeOrderId((await context.params).id));
  });
}
