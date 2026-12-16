/** Insert three exhibits after evenly spaced paragraphs, preserving all rich HTML. */
export function textExhibitPositions(paragraphCount: number, exhibitCount = 3): number[] {
  if (paragraphCount < 1) return Array(exhibitCount).fill(0);
  const interior = Math.max(1, paragraphCount - 1);
  return Array.from({ length: exhibitCount }, (_, index) => Math.min(interior, 1 + Math.floor(index * interior / exhibitCount)));
}

/** Read exhibit references on supported rich-text elements. IDs follow the
 * same format as content IDs, including IDs that start with a digit. */
export function textExhibitCardIds(html: string): Set<string> {
  const ids = new Set<string>();
  const tags = /<(?:div|span|img)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  const attributes = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const tag of html.matchAll(tags)) {
    for (const attribute of tag[0].matchAll(attributes)) {
      if (attribute[1].toLowerCase() !== "data-exhibit-card") continue;
      const id = attribute[2] ?? attribute[3] ?? attribute[4] ?? "";
      if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) ids.add(id);
      break;
    }
  }
  return ids;
}
