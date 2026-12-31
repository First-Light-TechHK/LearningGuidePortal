// A stale tab may share a cookie with a newly signed-in user. This optional
// precondition can only reject a request. Never derive an identity from it.
const header = "X-LG-Expected-User";

export function expectedUserHeaders(userId?: string): Record<string, string> {
  return userId === undefined ? {} : { [header]: encodeURIComponent(userId) };
}

export function expectedUserJsonHeaders(userId?: string): Record<string, string> {
  return { "Content-Type": "application/json", ...expectedUserHeaders(userId) };
}

export function matchesExpectedUser(request: Pick<Request, "headers">, userId: string): boolean {
  const expected = request.headers.get(header);
  return expected === null || expected === encodeURIComponent(userId);
}
