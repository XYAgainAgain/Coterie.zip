/* IM Fell draws the keyboard " as a closing mark, so names get typographic quotes: one that
   opens a word curls open, any other curls closed (apostrophes included). */
export function smartQuotes(text: string): string {
  return text
    .replace(/(^|[\s([{–—-])"/g, '$1“').replace(/"/g, '”')
    .replace(/(^|[\s([{–—])'/g, '$1‘').replace(/'/g, '’');
}
