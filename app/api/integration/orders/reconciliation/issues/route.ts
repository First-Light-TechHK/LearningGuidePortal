import { parseBackofficeOrderQuery } from "@/contracts/backoffice-orders";
import { orderIntegration } from "@/modules/order-management/backofficeHttp";
import { listReconciliationIssues } from "@/services/paymentReconciliation";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return orderIntegration(request, async () => {
    const { page, pageSize } = parseBackofficeOrderQuery(new URL(request.url).searchParams);
    return listReconciliationIssues(page, pageSize);
  });
}
