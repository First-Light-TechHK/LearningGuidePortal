/** Only rewrite the src of an img. Keep the rest of the authored HTML byte-for-byte. */
export function imageSources(html: string) {
  const sources: Array<{ src: string; start: number; end: number }> = [];
  const pattern =
    /<img\b(?:[^>"']|"[^"]*"|'[^']*')*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of html.matchAll(pattern)) {
    const src = match[1] ?? match[2] ?? match[3];
    const end =
      match.index + match[0].length - (match[3] === undefined ? 1 : 0);
    sources.push({ src, start: end - src.length, end });
  }
  return sources;
}

export function mapImageSources(
  html: string,
  rewrite: (src: string) => string,
) {
  const parts: string[] = [];
  let cursor = 0;
  for (const { src, start, end } of imageSources(html)) {
    const next = rewrite(src);
    if (next === src) continue;
    parts.push(html.slice(cursor, start), next);
    cursor = end;
  }
  return cursor ? parts.join('') + html.slice(cursor) : html;
}

export function courseImage(src: string) {
  const match = /^\/api\/backoffice\/courses\/([\w-]+)\/media\/([\w-]+)$/.exec(
    src,
  );
  return match && { owner: match[1], id: match[2] };
}
