import { NextResponse } from "next/server";
import { completeCurrentPortalSessionDevice, currentPortalSession } from "@/services/productAuth";
import { readLoginDeviceLabels } from "@/lib/loginDeviceLabels";
import { requestOriginMatches } from "@/services/adminHost";
import { publicAppOrigin } from "@/services/runtimeConfig";
import { publicUser } from "@/services/productStore";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "private, no-store", Vary: "Cookie" };

export async function GET() {
  const session = await currentPortalSession();
  const user = session?.user;
  return NextResponse.json({
    ok: true,
    user: user ? { ...publicUser(user), avatarUrl: user.avatarPath ? "/api/my-learning/avatar" : null } : null,
    deviceCompletion: session?.deviceCompletion,
  }, { headers: noStore });
}

export async function PATCH(request: Request) {
  const origin = request.headers.get("origin");
  // The same-origin GET supplies the session receipt. Some proxies strip Origin.
  if (origin && !requestOriginMatches(request) && origin !== publicAppOrigin(request)) {
    return new Response(null, { status: 403, headers: noStore });
  }
  const body = await request.json().catch(() => null);
  const labels = readLoginDeviceLabels(body?.browserDevice);
  if (!labels || typeof body?.proof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.proof)) {
    return new Response(null, { status: 400, headers: noStore });
  }
  const valid = await completeCurrentPortalSessionDevice(request, body.proof, labels);
  return new Response(null, { status: valid ? 204 : 409, headers: noStore });
}
