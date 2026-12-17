import { loadCoursewareFile } from "@/services/courseware";

export async function GET(request: Request, { params }: { params: Promise<{ token: string; path: string[] }> }) {
  const { token, path } = await params;
  const file = await loadCoursewareFile(token, path.join("/"), request.signal).catch(() => null);
  if (file?.status === 410) return new Response(null, { status: 410, headers: { "Cache-Control": "private, no-store" } });
  if (!file?.ok || !file.body) return new Response(null, { status: 404 });
  return new Response(file.body, {
    headers: {
      "Content-Type": file.headers.get("Content-Type") ?? "application/octet-stream",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Allow-Origin": "null",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; font-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    },
  });
}
