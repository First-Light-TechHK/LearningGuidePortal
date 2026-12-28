import { loadCoursewareFile } from "@/services/courseware";

export async function GET(request: Request, { params }: { params: Promise<{ token: string; path: string[] }> }) {
  const { token, path } = await params;
  const file = await loadCoursewareFile(token, path.join("/"), request.signal).catch(() => undefined);
  if (!file?.ok || !file.body) {
    // Hide invalid tickets and denied access. Temporary failures may be retried with the same ticket.
    const status = file === undefined || (file && file.status >= 500) ? 503 : file?.status === 410 ? 410 : 404;
    return new Response(null, { status, headers: { "Cache-Control": "private, no-store" } });
  }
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
