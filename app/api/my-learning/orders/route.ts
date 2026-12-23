import { currentProductUser } from "@/services/productAuth";
import { listManagedOrders, returnOrderStatus } from "@/services/orderPaymentService";
import { orderManagementFailure, orderManagementResponse } from "@/services/orderManagementHttp";
import { OrderManagementError } from "@/contracts/order-management";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  const started = performance.now();
  let locale: "en-GB" | "zh-CN" = new URL(request.url).searchParams.get("locale") === "zh-CN" ? "zh-CN" : "en-GB";
  try {
    const user = await currentProductUser();
    if (!user) throw new OrderManagementError("unauthenticated", 401);
    locale = new URL(request.url).searchParams.has("locale") ? locale : user.locale;
    const id = new URL(request.url).searchParams.get("orderId");
    const orders = id === null ? await listManagedOrders(user.id) : [await returnOrderStatus(user.id, id)];
    const response = orderManagementResponse({ ok: true, data: { orders } });
    response.headers.set("Server-Timing", `orders;dur=${Math.round(performance.now() - started)}`);
    return response;
  } catch (error) { return orderManagementFailure(error, locale); }
}
