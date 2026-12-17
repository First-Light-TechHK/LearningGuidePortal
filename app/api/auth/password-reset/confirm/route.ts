import { NextResponse } from "next/server";
import { PasswordValidationError } from "@/lib/passwordValidation";
import { resetPassword } from "@/services/productStore";

export async function POST(request: Request) {
  try {
    const body = await request.json() as { token?: string; newPassword?: string };
    if (!body.token) return NextResponse.json({ ok: false, error: "Reset token is required." }, { status: 400 });
    await resetPassword(body.token, body.newPassword === undefined ? "" : body.newPassword);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, code: error instanceof PasswordValidationError ? error.code : undefined, error: error instanceof Error ? error.message : "Password reset failed." }, { status: 400 });
  }
}
