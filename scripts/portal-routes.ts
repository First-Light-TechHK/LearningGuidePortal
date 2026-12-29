import type { IncomingHttpHeaders } from "node:http";

export type PortalRoute = "me" | "learning" | "groups" | "bookmarks" | "inbox" | "notificationRead" | { slug: string };
export type Job = {
  id: number;
  route: PortalRoute;
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body?: Uint8Array;
};
export type Reply = { id: number; status: number; headers: Record<string, string>; body: ArrayBuffer };

// Match unambiguous routes only. Leave redirects, body streaming, Next internals,
// unknown endpoints and all other methods to Next's normal request handler.
export function portalRoute(method: string, url: string, headers: IncomingHttpHeaders): PortalRoute | undefined {
  if (headers["transfer-encoding"] || headers.expect || headers.upgrade || headers["content-encoding"]
      || headers.rsc || headers["next-action"] || url.includes("#")) return;
  const target = url.split("?", 1)[0];
  const length = Number(headers["content-length"] || "0");
  if (method === "POST" && target === "/api/study/bookmarks" && length > 0 && length <= 65536) return "bookmarks";
  // The analytics endpoint keeps its pre-authentication rate buckets on Next.
  // Do not take over unframed, streamed or oversized notification updates.
  if (method === "POST" && target === "/api/my-learning/notifications/read"
      && /^[0-9]+$/.test(headers["content-length"] ?? "") && length > 0 && length <= 65536) return "notificationRead";
  if (method !== "GET" || length !== 0) return;
  if (target === "/api/auth/me") return "me";
  if (target === "/api/my-learning/notifications") return "inbox";
  // The overview page revalidates through the same GET under its public alias.
  if (target === "/api/my-learning" || target === "/api/my-learning/overview") return "learning";
  if (target === "/api/study/bookmarks") return "bookmarks";
  if (target === "/api/study-groups") {
    const view = new URL(url, "http://localhost").searchParams.get("view") || "discover";
    if (view === "mine" || view === "discover" || view === "courses") return "groups";
  }
  const course = /^\/api\/portal\/courses\/([a-zA-Z0-9_-]+)$/.exec(target);
  if (course) return { slug: course[1] };
}
