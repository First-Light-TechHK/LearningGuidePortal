import { NextResponse } from "next/server";
import { ProfileError, type ProfileUpdateRequest } from "@/contracts/profile";
import { currentProductUser } from "@/services/productAuth";
import { publicUser, updateUserProfile } from "@/services/productStore";

export async function GET() {
  const user = await currentProductUser();
  if (!user) return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401 });
  return NextResponse.json({ ok: true, user: publicUser(user) });
}

export async function PATCH(request: Request) {
  const user = await currentProductUser();
  if (!user) return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401 });
  try {
    const body = await request.json() as ProfileUpdateRequest;
    const updated = await updateUserProfile({
      userId: user.id,
      nickname: body.nickname || "",
      locale: body.locale === "zh-CN" ? "zh-CN" : "en-GB",
      country: body.country,
      ageRange: body.ageRange,
      education: body.education,
      educationalBackground: body.educationalBackground,
      areasOfInterest: body.areasOfInterest,
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
    });
    return NextResponse.json({ ok: true, user: publicUser(updated) });
  } catch (error) {
    return NextResponse.json({ ok: false, code: error instanceof ProfileError ? error.code : "PROFILE_UPDATE_FAILED", error: error instanceof Error ? error.message : "Profile update failed." }, { status: 400 });
  }
}
