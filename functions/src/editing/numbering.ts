import type { Document as XDoc, Element as XEl } from '@xmldom/xmldom';

/**
 * חישוב המספר שמוצג ב-Word ליד כל פסקה ממוספרת אוטומטית.
 * המספר לא נמצא בטקסט של הפסקה, ולכן בלי החישוב הזה אי אפשר לדעת מהו "סעיף 4".
 */
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

const child = (el: XEl | null | undefined, name: string): XEl | null =>
  (el ? (Array.from(el.childNodes) as XEl[]).find((n) => n.nodeType === 1 && n.namespaceURI === W && n.localName === name) : null) ?? null;
const val = (el: XEl | null | undefined, attr = 'val'): string | null => {
  const v = el?.getAttributeNS(W, attr);
  return v ? v : null;
};
const all = (d: XDoc | XEl, name: string) => Array.from(d.getElementsByTagNameNS(W, name)) as XEl[];

interface Level {
  start: number;
  fmt: string;
  text: string;
}
interface Num {
  abstractId: string;
  levels: Map<number, Level>;
  /** רמות שהרשימה הזו מתחילה בהן מחדש */
  restart: Map<number, number>;
}

function level(el: XEl): Level {
  return {
    start: Number(val(child(el, 'start')) ?? 1),
    fmt: val(child(el, 'numFmt')) ?? 'decimal',
    text: val(child(el, 'lvlText')) ?? '',
  };
}

function readNums(numbering: XDoc | null): Map<string, Num> {
  const out = new Map<string, Num>();
  if (!numbering) return out;
  const abstracts = new Map<string, Map<number, Level>>();
  for (const a of all(numbering, 'abstractNum')) {
    const levels = new Map<number, Level>();
    for (const l of all(a, 'lvl')) levels.set(Number(val(l, 'ilvl') ?? 0), level(l));
    abstracts.set(val(a, 'abstractNumId') ?? '', levels);
  }
  for (const n of all(numbering, 'num')) {
    const abstractId = val(child(n, 'abstractNumId')) ?? '';
    const levels = new Map(abstracts.get(abstractId) ?? []);
    const restart = new Map<number, number>();
    for (const o of all(n, 'lvlOverride')) {
      const i = Number(val(o, 'ilvl') ?? 0);
      const lvl = child(o, 'lvl');
      if (lvl) levels.set(i, level(lvl));
      const start = val(child(o, 'startOverride'));
      if (start !== null) restart.set(i, Number(start));
    }
    out.set(val(n, 'numId') ?? '', { abstractId, levels, restart });
  }
  return out;
}

interface NumPr {
  numId?: string;
  ilvl?: number;
}

function numPrOf(pPr: XEl | null): NumPr {
  const el = child(pPr, 'numPr');
  const numId = val(child(el, 'numId'));
  const ilvl = val(child(el, 'ilvl'));
  return { ...(numId !== null ? { numId } : {}), ...(ilvl !== null ? { ilvl: Number(ilvl) } : {}) };
}

const ONES = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'];
const TENS = ['', 'י', 'כ', 'ל', 'מ', 'נ', 'ס', 'ע', 'פ', 'צ'];
const HUNDREDS = ['', 'ק', 'ר', 'ש', 'ת'];
const ALPHABET = 'אבגדהוזחטיכלמנסעפצקרשת';

export function hebrewNumeral(n: number): string {
  if (n < 1 || n > 499) return String(n);
  const rest = n % 100;
  const low = rest === 15 ? 'טו' : rest === 16 ? 'טז' : TENS[Math.floor(rest / 10)] + ONES[rest % 10];
  return HUNDREDS[Math.floor(n / 100)] + low;
}

function roman(n: number): string {
  const table: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let out = '';
  for (const [v, s] of table) while (n >= v) { out += s; n -= v; }
  return out;
}

function format(n: number, fmt: string): string {
  // Word חוזר על האות אחרי סוף האלפבית (aa, bb)
  const letters = (abc: string) => (n < 1 ? String(n) : abc[(n - 1) % abc.length].repeat(Math.ceil(n / abc.length)));
  switch (fmt) {
    case 'hebrew1':
      return hebrewNumeral(n);
    case 'hebrew2':
      return letters(ALPHABET);
    case 'lowerLetter':
      return letters('abcdefghijklmnopqrstuvwxyz');
    case 'upperLetter':
      return letters('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    case 'lowerRoman':
      return roman(n);
    case 'upperRoman':
      return roman(n).toUpperCase();
    case 'none':
      return '';
    default:
      return String(n);
  }
}

/** המספר המוצג לכל פסקה ("4", "2.1", "ג"), או מחרוזת ריקה כשאין מספור */
export function numberLabels(paras: XEl[], numbering: XDoc | null, styles: XDoc | null): string[] {
  const nums = readNums(numbering);
  if (!nums.size) return paras.map(() => '');

  const styleEls = new Map<string, XEl>();
  let defaultStyle = '';
  for (const s of styles ? all(styles, 'style') : []) {
    const id = val(s, 'styleId') ?? '';
    styleEls.set(id, s);
    if (val(s, 'type') === 'paragraph' && ['1', 'true', 'on'].includes(val(s, 'default') ?? '')) defaultStyle = id;
  }
  const styleNumPr = (id: string): NumPr => {
    let res: NumPr = {};
    const seen = new Set<string>();
    for (let cur: string | null = id; cur && !seen.has(cur); ) {
      seen.add(cur);
      const el = styleEls.get(cur);
      res = { ...numPrOf(child(el, 'pPr')), ...res };
      cur = val(child(el, 'basedOn'));
    }
    return res;
  };

  const counters = new Map<string, number[]>();
  const started = new Set<string>();
  return paras.map((p) => {
    const pPr = child(p, 'pPr');
    // פסקה שנמחקה במעקב שינויים (כולל סימן הפסקה) לא נספרת
    if (child(child(pPr, 'rPr'), 'del')) return '';
    const { numId, ilvl = 0 } = { ...styleNumPr(val(child(pPr, 'pStyle')) ?? defaultStyle), ...numPrOf(pPr) };
    const num = numId && numId !== '0' ? nums.get(numId) : undefined;
    const lvl = num?.levels.get(ilvl);
    if (!num || !lvl) return '';
    const c = counters.get(num.abstractId) ?? [];
    counters.set(num.abstractId, c);
    if (!started.has(numId!)) {
      started.add(numId!);
      for (const [i, start] of num.restart) c[i] = start - 1;
    }
    for (let i = 0; i < ilvl; i++) c[i] ??= num.levels.get(i)?.start ?? 1;
    c[ilvl] = (c[ilvl] ?? lvl.start - 1) + 1;
    c.length = ilvl + 1;
    if (lvl.fmt === 'bullet') return '';
    return lvl.text
      .replace(/%(\d)/g, (_, d: string) => format(c[Number(d) - 1] ?? 1, num.levels.get(Number(d) - 1)?.fmt ?? 'decimal'))
      .trim()
      .replace(/^[(]|[.):]+$/g, '');
  });
}
