/** The site language is decided by the URL; switching only rewrites its locale segment.
 * The visitor trial lesson keeps its language-switch flow: switching language is a
 * resume, never a second click on Play, and stale playback parameters are dropped. */
export function lessonLanguageHref(pathname: string, query: string, locale: string) {
  const path = pathname.replace(/^\/(en-GB|zh-CN)(?=\/|$)/, `/${locale}`);
  if (!/\/portal\/courses\/[^/]+\/public-lesson$/.test(pathname)) return path + (query ? `?${query}` : "");
  const params = new URLSearchParams(query);
  params.delete("autoplay");
  params.set("resume", "1");
  params.delete("viewMode");
  params.delete("contentId");
  params.delete("modeSwitch");
  return path + (params.size ? `?${params}` : "");
}
