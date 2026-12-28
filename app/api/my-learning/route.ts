import { NextResponse } from "next/server";
import { isLocale } from "@/lib/i18n/config";
import { currentProductUser } from "@/services/productAuth";
import { getLearningDashboard, publicUser } from "@/services/productStore";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const user = await currentProductUser(request);
  if (!user) return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401 });
  const locale = new URL(request.url).searchParams.get("locale");
  if (locale !== null && !isLocale(locale)) return NextResponse.json({ ok: false, code: "invalid_locale" }, { status: 400 });
  return NextResponse.json({ ok: true, user: publicUser(user), overview: (await getLearningDashboard(user.id, locale ?? undefined)).overview }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}
