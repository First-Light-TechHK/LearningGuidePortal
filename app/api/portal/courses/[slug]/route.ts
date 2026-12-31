import { NextResponse } from "next/server";
import { isLocale } from "@/lib/i18n/config";
import { currentProductUser } from "@/services/productAuth";
import { getCoursePage } from "@/services/productStore";
import type { CoursePageResponse } from "@/contracts/course-page";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const locale = new URL(request.url).searchParams.get("locale");
  if (locale !== null && !isLocale(locale)) return NextResponse.json({ ok: false, code: "invalid_locale" }, { status: 400 });
  const { slug } = await params;
  const user = await currentProductUser(request);
  const page = await getCoursePage(slug, user?.id ?? null, locale ?? undefined);
  return NextResponse.json({ ok: true, page } satisfies CoursePageResponse, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}
