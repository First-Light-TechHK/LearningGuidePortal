import { parseBackofficeOrderQuery } from "@/contracts/backoffice-orders";
import { orderIntegration } from "@/modules/order-management/backofficeHttp";
import { listBackofficeOrderRecords } from "@/modules/order-management/backofficeService";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return orderIntegration(request, () => listBackofficeOrderRecords(parseBackofficeOrderQuery(new URL(request.url).searchParams)));
}
