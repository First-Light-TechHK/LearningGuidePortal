import { backofficeOrderId } from "@/contracts/backoffice-orders";
import { orderIntegration } from "@/modules/order-management/backofficeHttp";
import { backofficeOrderReceipt } from "@/modules/order-management/backofficeService";

export const dynamic = "force-dynamic";

export function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return orderIntegration(request, async () => backofficeOrderReceipt(backofficeOrderId((await context.params).id)));
}
