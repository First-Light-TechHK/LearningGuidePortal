import { NextResponse } from "next/server";
import { localizedCourseCopy, localizedCourseTitle } from "@/lib/courseTitles";
import { isLocale } from "@/lib/i18n/config";
import { listPublishedCourses } from "@/services/productStore";

export function GET(): Promise<NextResponse>;
export function GET(request: Request): Promise<NextResponse>;
export async function GET(request?: Request) {
  const locale = request ? new URL(request.url).searchParams.get("locale") : null;
  if (locale !== null && !isLocale(locale)) return NextResponse.json({ ok: false, code: "invalid_locale" }, { status: 400 });
  const courses = await listPublishedCourses("card");
  // Public catalogue fields only: author assignments and archived content stay private.
  return NextResponse.json({
    ok: true,
    courses: courses.map(course => ({
      id: course.id,
      slug: course.slug,
      title: locale ? localizedCourseTitle(course, locale) : course.title,
      description: locale ? localizedCourseCopy(course, locale).summary : course.description,
      category: course.category,
      thumbnailPath: course.cover || course.thumbnailPath,
      status: course.status,
      createdAt: course.createdAt,
      updatedAt: course.updatedAt,
    })),
  });
}
