import { backofficeOrderId, orderQueryVersion } from "@/contracts/backoffice-orders";
import { orderIntegration } from "@/modules/order-management/backofficeHttp";
import { backofficeOrderDetail } from "@/modules/order-management/backofficeService";

export const dynamic = "force-dynamic";

export function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return orderIntegration(request, async () => backofficeOrderDetail(
    backofficeOrderId((await context.params).id), orderQueryVersion(new URL(request.url).searchParams),
  ));
}
