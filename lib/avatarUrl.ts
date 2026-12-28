export function pictureUrl(version?: string) {
  return version ? "/api/my-learning/avatar?v=" + encodeURIComponent(version) : "/api/my-learning/avatar";
}
