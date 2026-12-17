/** Format count-sensitive labels using the language of the rendered page. */
export function fillCount(locale: string, forms: { one: string; other: string }, count: number) {
  const form = new Intl.PluralRules(locale).select(count) === "one" ? forms.one : forms.other;
  return form.replaceAll("{count}", String(count));
}
