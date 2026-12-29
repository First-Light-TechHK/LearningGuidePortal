import { createHash } from "node:crypto";
import { requireStudentIntegration, studentJson, studentProblem } from "@/modules/student-management/http";
import { deliverCourses, DeliveryProblem } from "@/repositories/courseDelivery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Authenticate before accepting a body. The checksum binds the receipt to
// the exact bytes sent by the outbox, including their original key order.
export async function POST(request: Request) {
  try { requireStudentIntegration(request); }
  catch (error) { return studentProblem(error, "catalogue.delivery"); }
  try {
    const reader = request.body?.getReader();
    if (!reader) throw new DeliveryProblem(400);
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 32 * 1024 * 1024) {
        await reader.cancel();
        throw new DeliveryProblem(413);
      }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (request.headers.get("x-lg-sync-digest") !== digest) throw new DeliveryProblem(400);
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new DeliveryProblem(400); }
    return studentJson(await deliverCourses(body, digest));
  } catch (error) {
    const status = error instanceof DeliveryProblem ? error.status : 503;
    if (status === 503) console.error("course delivery unavailable", (error as { code?: string })?.code);
    return studentJson({ code: status === 409 ? "COURSE_REVISION_CONFLICT" : status === 503 ? "DELIVERY_UNAVAILABLE" : "INVALID_DELIVERY" }, status);
  }
}
