import { avatarVersion, AvatarChanged, AvatarCleanupPending } from "@/services/avatar";
import { NextResponse } from "next/server";
import { currentProductUser } from "@/services/productAuth";
import { getUserAvatar, removeUserAvatar, saveUserAvatar } from "@/services/productStore";

export const runtime = "nodejs";

class AvatarValidationError extends Error {}

const privateHeaders = { "Cache-Control": "private, no-store", Vary: "Cookie" };

function avatarErrorResponse(error: unknown, fallback: string) {
  if (error instanceof AvatarCleanupPending) {
    return NextResponse.json({ ok: false, removed: true, cleanupPending: true, error: error.message },
      { status: 503, headers: { ...privateHeaders, "X-Avatar-Version": error.version } });
  }
  if (error instanceof AvatarChanged) {
    return NextResponse.json({ ok: false, error: "Avatar changed. Refresh before trying again." }, { status: 409, headers: privateHeaders });
  }
  if (error instanceof AvatarValidationError) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 400, headers: privateHeaders });
  }
  console.error("[my-learning/avatar] storage operation failed");
  return NextResponse.json({ ok: false, error: fallback }, { status: 503, headers: privateHeaders });
}

export async function GET() {
  try {
    const user = await currentProductUser();
    if (!user) return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401, headers: privateHeaders });
    const avatar = await getUserAvatar(user.id);
    if (!avatar) return new Response(null, { status: 404, headers: privateHeaders });
    return new Response(avatar.buffer, { headers: { ...privateHeaders, "Content-Type": avatar.contentType } });
  } catch (error) {
    return avatarErrorResponse(error, "Image retrieval is temporarily unavailable.");
  }
}

export async function POST(request: Request) {
  try {
    const user = await currentProductUser();
    if (!user) return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401, headers: privateHeaders });
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new AvatarValidationError("Select an image file.");
    if (file.size > 5 * 1024 * 1024) throw new AvatarValidationError("The image must be 5 MB or smaller.");
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new AvatarValidationError("Use a JPG, PNG or WebP image.");
    const saved = await saveUserAvatar(user.id, Buffer.from(await file.arrayBuffer()), file.type as "image/jpeg" | "image/png" | "image/webp", request.headers.get("X-Avatar-Version") ?? undefined);
    return NextResponse.json({ ok: true, user: { id: saved.id, avatarUrl: "/api/my-learning/avatar" } }, { headers: { ...privateHeaders, "X-Avatar-Version": avatarVersion(saved) } });
  } catch (error) {
    return avatarErrorResponse(error, "Image upload is temporarily unavailable.");
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await currentProductUser();
    if (!user) return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401, headers: privateHeaders });
    const saved = await removeUserAvatar(user.id, request?.headers.get("X-Avatar-Version") ?? undefined);
    return NextResponse.json({ ok: true }, { headers: { ...privateHeaders, "X-Avatar-Version": avatarVersion(saved) } });
  } catch (error) {
    return avatarErrorResponse(error, "Image removal is temporarily unavailable.");
  }
}
