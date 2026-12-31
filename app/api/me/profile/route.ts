import { matchesExpectedUser } from "@/lib/expectedUser";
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
  if (!matchesExpectedUser(request, user.id)) {
    return NextResponse.json({ ok: false, code: "account_changed" }, { status: 403 });
  }
  try {
    const body = await request.json() as ProfileUpdateRequest;
    const updated = await updateUserProfile({ ...body, userId: user.id });
    return NextResponse.json({ ok: true, user: publicUser(updated) });
  } catch (error) {
    if (error instanceof ProfileError && error.code === "ACCOUNT_INACTIVE") {
      return NextResponse.json({ ok: false, error: error.message }, { status: 401 });
    }
    const failure = new URL(request.url).pathname.endsWith("/my-learning/settings") ? "Settings update failed." : "Profile update failed.";
    return NextResponse.json({ ok: false, code: error instanceof ProfileError ? error.code : "PROFILE_UPDATE_FAILED", error: error instanceof Error ? error.message : failure }, { status: 400 });
  }
}
