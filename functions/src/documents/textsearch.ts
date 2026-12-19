/** חיפוש טקסט פשוט בעברית: בלי ניקוד, בלי הבדל אותיות סופיות, כל המונחים חייבים להופיע */

const NIQQUD = /[\u0591-\u05C7]/g;
const FINALS: Record<string, string> = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };

/** נרמול תו-לתו, כך שהאינדקסים בטקסט המנורמל תואמים לטקסט המקורי (אחרי הסרת ניקוד) */
export function normalize(s: string): string {
  return s
    .replace(NIQQUD, '')
    .replace(/[ךםןףץ]/g, (c) => FINALS[c])
    .replace(/["'״׳]/g, '"')
    .toLowerCase();
}

export function terms(query: string): string[] {
  return [...new Set(normalize(query).split(/\s+/).map((t) => t.trim()).filter((t) => t.length >= 2))].slice(0, 10);
}

export interface TextHit {
  count: number;
  snippets: string[];
}

export function searchText(text: string, queryTerms: string[], maxSnippets = 3, radius = 70): TextHit | null {
  if (!queryTerms.length) return null;
  const clean = text.replace(NIQQUD, '');
  const norm = normalize(clean);
  let count = 0;
  const positions: Array<[number, number]> = [];
  for (const t of queryTerms) {
    let i = norm.indexOf(t);
    if (i < 0) return null;
    while (i >= 0) {
      count++;
      positions.push([i, t.length]);
      i = norm.indexOf(t, i + t.length);
    }
  }
  positions.sort((a, b) => a[0] - b[0]);
  const snippets: string[] = [];
  let lastEnd = -1;
  for (const [pos, len] of positions) {
    if (snippets.length >= maxSnippets) break;
    if (pos < lastEnd) continue;
    const start = Math.max(0, pos - radius);
    const end = Math.min(clean.length, pos + len + radius);
    snippets.push(
      `${start > 0 ? '…' : ''}${clean.slice(start, end).replace(/\s+/g, ' ').trim()}${end < clean.length ? '…' : ''}`,
    );
    lastEnd = end;
  }
  return { count, snippets };
}
