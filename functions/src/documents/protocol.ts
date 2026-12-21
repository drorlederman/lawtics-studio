/**
 * פענוח פרוטוקול דיון: חלוקה לדוברים, עדים ושלבי חקירה, עם עמוד ושורה לכל קטע,
 * כדי שאפשר יהיה לצטט במדויק ("עמ' 5 ש' 12-14").
 * הפענוח דטרמיניסטי (בלי מודל): מהיר, חינמי וניתן לבדיקה. העמודים מופרדים בתו \f שנשמר בחילוץ הטקסט.
 */

export type SegmentKind = 'statement' | 'question' | 'answer' | 'decision';

export interface ProtocolSegment {
  page: number;
  line: number;
  lineEnd: number;
  speaker: string;
  kind: SegmentKind;
  witness?: string;
  exam?: string;
  text: string;
}

export interface Protocol {
  pages: number;
  /** מספרי העמודים לקוחים מהמספור המודפס בפרוטוקול (ולא ממיקום העמוד בקובץ) */
  printedPages: boolean;
  /** מספרי השורות מודפסים בשוליים, או שנספרו לפי סדר השורות בעמוד */
  lineNumbers: 'printed' | 'counted';
  segments: ProtocolSegment[];
  speakers: Array<{ name: string; count: number }>;
  witnesses: string[];
}

const COURT = 'בית המשפט';

/** כותרות שנראות כמו "דובר:" אבל אינן דוברים */
const META_LABELS = new Set([
  'לפני', 'נוכחים', 'בעניין', 'בענין', 'נגד', 'תאריך', 'ישיבה', 'פרוטוקול', 'מס', 'תיק', 'מספר', 'הודעה', 'נושא',
  'בשם המאשימה', 'בשם הנאשם', 'בשם הנאשמים', 'בשם התובע', 'בשם התובעת', 'בשם הנתבע', 'בשם הנתבעת', 'בשם המבקש',
  'בשם המשיב', 'בשם העותר', 'בשם המשיבה', 'בשם המבקשת', 'קלדנית', 'קלדן', 'מזכירה', 'מתורגמנית נוכחת', 'מתורגמן נוכח',
]);

const DECISION_HEADINGS = /^(החלטה|הכרעת דין|גזר דין|פסק דין|פסק-דין|החלטה ביניים)\s*:?$/;
const EXAM = /^(חקירה\s+(?:ראשית|נגדית|חוזרת|נוספת|צולבת)|חקירת בית המשפט|שאלות בית המשפט)(.*)$/;
const WITNESS = /^(.{2,60}?)\s*,?\s*(?:לאחר שהוזהר(?:ה)?|לאחר שהצהיר(?:ה)?|מוזהר(?:ת)?|משיב(?:ה)?\s+בחקירה|נחקר(?:ת)?\s+(?:חקירה|בחקירה))/;
const WITNESS_TITLE = /^(?:עד(?:ת)?\s+(?:תביעה|הגנה|מטעם)[^:]*?|ע"[תה]\s*\d*)\s*(?:מס'|מספר)?\s*\d*\s*[-:–]\s*(.{2,60})$/;
const QA = /^(ש|ת)\s*[.:]\s*(.*)$/;
const SPEAKER = /^([^:\d\n]{2,45}?)\s*:\s*(.*)$/;
const PRINTED_PAGE = /(?:^|\s)(?:עמוד|עמ')\s*(\d{1,4})\s*(?:מתוך|מ-|\/)\s*\d{1,4}(?:\s|$)|^-\s*(\d{1,4})\s*-$/;

const norm = (s: string) => s.replace(/[״”“]/g, '"').replace(/[׳’‘`]/g, "'").replace(/\s+/g, ' ').trim();

function isSpeakerLabel(label: string): boolean {
  const l = norm(label);
  if (!/[\u0590-\u05FF]/.test(l)) return false;
  if (l.split(' ').length > 6) return false;
  if (META_LABELS.has(l) || META_LABELS.has(l.replace(/^ה/, ''))) return false;
  // משפט שמסתיים בנקודתיים ("להלן הדברים:") אינו דובר
  if (/^(להלן|כדלקמן|כלהלן|ולכן|לפיכך|אני|אנו|הוא|היא)/.test(l)) return false;
  return true;
}

interface PageLines {
  page: number;
  lines: Array<{ n: number; text: string }>;
  printedPage?: number;
  printedLines: boolean;
}

/** שורות בעמוד, בלי שורות כותרת/תחתית שחוזרות בכל העמודים, ועם מספרי שורות מהשוליים כשיש */
function pageLines(pages: string[]): PageLines[] {
  const raw = pages.map((p) => p.split('\n').map(norm).filter(Boolean));
  // שורה שמופיעה ביותר ממחצית העמודים (שם בית המשפט, מספר התיק) היא כותרת רצה
  const freq = new Map<string, number>();
  for (const lines of raw) for (const l of new Set(lines)) freq.set(l, (freq.get(l) ?? 0) + 1);
  const running = (l: string) => raw.length >= 3 && (freq.get(l) ?? 0) > raw.length / 2 && l.length < 120;

  return raw.map((lines, idx) => {
    let printedPage: number | undefined;
    const kept: string[] = [];
    for (const l of lines) {
      const m = PRINTED_PAGE.exec(l);
      if (m && l.length < 40) {
        printedPage ??= Number(m[1] ?? m[2]);
        continue;
      }
      if (running(l)) continue;
      // מספר שורה בודד בשוליים (Document AI מוציא אותם לפעמים כשורות נפרדות)
      if (/^\d{1,2}$/.test(l)) continue;
      kept.push(l);
    }
    // מספור שורות מודפס: רוב השורות מתחילות במספר, והמספרים עולים
    const prefixed = kept.map((l) => /^(\d{1,2})\s+(.+)$/.exec(l));
    const nums = prefixed.filter(Boolean).map((m) => Number(m![1]));
    const increasing = nums.every((n, i) => i === 0 || n > nums[i - 1]);
    const printedLines = kept.length > 0 && nums.length >= Math.max(3, kept.length * 0.6) && increasing;
    const out = kept.map((l, i) => {
      const m = prefixed[i];
      return printedLines && m ? { n: Number(m[1]), text: m[2] } : { n: i + 1, text: l };
    });
    // שורות בלי מספר בין שורות ממוספרות מקבלות את המספר הקודם
    if (printedLines) for (let i = 1; i < out.length; i++) if (!prefixed[i]) out[i].n = out[i - 1].n;
    return { page: idx + 1, lines: out, printedPage, printedLines };
  });
}

export function parseProtocol(text: string): Protocol {
  const pagesText = text.replace(/\r\n?/g, '\n').split('\f');
  const pages = pageLines(pagesText);

  // מספור עמודים מודפס, רק אם הוא עקבי (עולה בדיוק אחד בכל עמוד)
  const withNum = pages.filter((p) => p.printedPage !== undefined);
  const offset = withNum.length ? withNum[0].printedPage! - withNum[0].page : 0;
  const printedPages = withNum.length >= Math.max(1, pages.length * 0.6) && withNum.every((p) => p.printedPage! - p.page === offset);
  const pageNo = (p: PageLines) => (printedPages ? p.page + offset : p.page);

  const segments: ProtocolSegment[] = [];
  let speaker = '';
  let kind: SegmentKind = 'statement';
  let witness: string | undefined;
  let exam: string | undefined;
  let cur: ProtocolSegment | null = null;

  const start = (page: number, line: number, text: string) => {
    cur = { page, line, lineEnd: line, speaker: speaker || 'לא מזוהה', kind, text, ...(witness ? { witness } : {}), ...(exam ? { exam } : {}) };
    segments.push(cur);
  };

  for (const p of pages) {
    const pn = pageNo(p);
    // קטע שנמשך לעמוד הבא נפתח מחדש, כדי שלכל קטע יהיה עמוד אחד לציטוט
    let continued = !!cur;
    for (const { n, text: line } of p.lines) {
      const exm = EXAM.exec(line);
      if (exm && line.length < 80) {
        exam = norm(exm[1]);
        cur = null;
        continue;
      }
      const w = WITNESS.exec(line) ?? WITNESS_TITLE.exec(line);
      if (w && line.length < 160) {
        witness = norm(w[1]).replace(/^(העד|העדה|עד|עדה)\s+/, '').replace(/[,.:]+$/, '');
        exam = undefined;
        speaker = witness;
        kind = 'statement';
        cur = null;
        continue;
      }
      if (DECISION_HEADINGS.test(line)) {
        speaker = COURT;
        kind = 'decision';
        witness = undefined;
        exam = undefined;
        cur = null;
        continue;
      }
      const qa = QA.exec(line);
      if (qa) {
        kind = qa[1] === 'ש' ? 'question' : 'answer';
        speaker = kind === 'answer' ? (witness ?? 'העד') : 'שאלה';
        start(pn, n, qa[2]);
        continue;
      }
      const sp = SPEAKER.exec(line);
      if (sp && isSpeakerLabel(sp[1])) {
        // רשימת הנוכחים בראש הפרוטוקול ("ב"כ הנאשם: עו"ד כהן") אינה דיבור
        if (!segments.length && sp[2].length < 50 && /^(עו"ד|עוה"ד|עו"ס|מר|גב'|גברת|רס"[במר]|פקד|רפ"ק|סנ"צ|נצ"מ|מתמחה|התובע|התובעת)\s/.test(norm(sp[2]))) continue;
        speaker = norm(sp[1]);
        kind = 'statement';
        if (speaker === 'ביהמ"ש' || speaker === 'בימ"ש') speaker = COURT;
        start(pn, n, sp[2]);
        continue;
      }
      // מטא-דאטה בראש הפרוטוקול (לפני הדובר הראשון) לא נכנס לקטעים
      if (!speaker) continue;
      if (cur && !continued) {
        const c: ProtocolSegment = cur;
        c.text = c.text ? `${c.text} ${line}` : line;
        c.lineEnd = n;
      } else {
        start(pn, n, line);
        continued = false;
      }
    }
    continued = false;
    cur = null;
  }

  const clean = segments.filter((s) => s.text.trim());
  const counts = new Map<string, number>();
  for (const s of clean) if (s.kind !== 'question') counts.set(s.speaker, (counts.get(s.speaker) ?? 0) + 1);
  return {
    pages: pages.length,
    printedPages,
    lineNumbers: pages.some((p) => p.printedLines) ? 'printed' : 'counted',
    segments: clean,
    speakers: [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    witnesses: [...new Set(clean.map((s) => s.witness).filter((w): w is string => !!w))],
  };
}

/** האם הטקסט נראה כמו פרוטוקול (גם כשהסיווג לא קבע "פרוטוקול") */
export function looksLikeProtocol(text: string, docType?: string): boolean {
  if (docType === 'פרוטוקול') return true;
  const lines = text.split(/[\n\f]/).map(norm).filter(Boolean);
  if (lines.length < 8) return false;
  const speakerLines = lines.filter((l) => QA.test(l) || (SPEAKER.test(l) && isSpeakerLabel(SPEAKER.exec(l)![1]))).length;
  const head = text.slice(0, 3000);
  return (/פרוטוקול/.test(head) && speakerLines >= 5) || (speakerLines >= 15 && speakerLines >= lines.length * 0.1);
}

export function citation(s: Pick<ProtocolSegment, 'page' | 'line' | 'lineEnd'>): string {
  return `עמ' ${s.page} ש' ${s.line === s.lineEnd ? s.line : `${s.line}-${s.lineEnd}`}`;
}

/** הטקסט שנשלח לסוכן הניסוח: כל קטע עם סימון מקום, דובר, עד ושלב חקירה */
export function protocolForPrompt(p: Protocol): string {
  const out: string[] = [];
  let lastHeader = '';
  for (const s of p.segments) {
    const header = [s.witness && `עדות: ${s.witness}`, s.exam].filter(Boolean).join(' · ');
    if (header && header !== lastHeader) out.push(`== ${header} ==`);
    lastHeader = header;
    const who = s.kind === 'question' ? 'ש' : s.kind === 'answer' ? `ת (${s.speaker})` : s.speaker;
    out.push(`[${citation(s)}] ${who}: ${s.text}`);
  }
  return out.join('\n');
}
