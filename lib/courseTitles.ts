/** Return the published translation when present, otherwise the existing default title. */
export function localizedTitle(
  fallbackTitle: string,
  titlesByLanguage: Record<string, string> | undefined,
  locale: string,
): string {
  return titlesByLanguage?.[locale]?.trim() || fallbackTitle;
}
