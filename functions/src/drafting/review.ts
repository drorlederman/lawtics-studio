import { z } from 'zod/v4';
import { captionSchema, citationSchema, draftSchema, signatureSchema, type Draft } from './schema';

/**
 * סבב הביקורת: אחרי הכתיבה המודל קורא שוב את החומר ואת הטיוטה, ומחזיר רק תיקונים נקודתיים.
 * התיקונים מוחלים כאן בקוד, כך שמה שלא תוקן נשאר בדיוק כפי שנכתב.
 */
export const reviewSchema = z.object({
  wrongSide: z.boolean().describe('true רק אם נקבע מטעם מי המסמך נכתב, והטיעונים, הסעדים או החתימה בטיוטה הם בפועל לטובת צד אחר'),
  fixes: z
    .array(
      z.object({
        at: z.string().describe('מזהה המקום כפי שהוא מופיע בטיוטה: "s2.p3" לסעיף, "i1" לפסקת פתיחה, "s2" לפרק'),
        action: z
          .enum(['replace', 'insertAfter', 'delete', 'newSection'])
          .describe('replace: החלפת הסעיף. insertAfter: סעיפים חדשים אחריו. delete: מחיקה. newSection: פרק חדש אחרי הפרק שב-at'),
        heading: z.string().describe('כותרת הפרק החדש ב-newSection, אחרת מחרוזת ריקה'),
        paragraphs: z.array(z.string()).describe('הטקסט המלא והסופי של הסעיפים. ריק ב-delete'),
        reason: z.string().describe('מה היה חסר או שגוי ומה תוקן, במשפט קצר אחד בעברית פשוטה, בלי מזהי מקום'),
      }),
    )
    .describe('התיקונים בגוף המסמך. ריק כשאין מה לתקן'),
  header: z
    .object({
      caption: captionSchema.nullable(),
      title: z.string().nullable(),
      signature: signatureSchema.nullable(),
      reason: z.string(),
    })
    .nullable()
    .describe('תיקון שם, מספר הליך, כותרת או חתימה. כל שדה שלא השתנה הוא null'),
  citationsAdded: z.array(citationSchema).describe('הפניות חדשות שנכנסו בתיקונים'),
  citationsRemoved: z.array(z.string()).describe('הפניות שהוסרו מהמסמך, בדיוק כפי שהן רשומות ב-<citations>'),
  issuesAdded: z.array(z.string()).describe('דברים נוספים שהמשתמש צריך לבדוק'),
  issuesResolved: z.array(z.string()).describe('פריטים מ-<open_issues> שכבר נפתרו, בדיוק כפי שהם רשומים'),
});
export type Review = z.infer<typeof reviewSchema>;

/**
 * מבנה אחד לשתי הקריאות: שינוי של מבנה הפלט מבטל את המטמון, ואז חומר התיק היה מחויב פעמיים במחיר מלא.
 */
const outputSchema = z.object({
  draft: draftSchema.nullable().describe('הטיוטה המלאה במשימת כתיבה. null במשימת ביקורת'),
  review: reviewSchema.nullable().describe('התיקונים במשימת ביקורת. null במשימת כתיבה'),
});
export const writeOutput = outputSchema.refine((o) => !!o.draft);
export const reviewOutput = outputSchema.refine((o) => !!o.review);

export const WRITE_TASK = 'המשימה: כתיבה. כתוב את המסמך המלא והחזר אותו בשדה draft. השדה review הוא null.';

const clean = (s: string) => s.replace(/</g, '‹').replace(/>/g, '›');

export function reviewTask(d: Draft): string {
  const p = (id: string, text: string) => `<p id="${id}">${clean(text)}</p>`;
  const body = [
    ...d.intro.map((t, i) => p(`i${i + 1}`, t)),
    ...d.sections.map(
      (s, i) => `<section id="s${i + 1}" heading="${clean(s.heading).replace(/"/g, "'")}">\n${s.paragraphs.map((t, j) => p(`s${i + 1}.p${j + 1}`, t)).join('\n')}\n</section>`,
    ),
  ].join('\n');
  const list = (tag: string, items: string[]) => `<${tag}>\n${items.map((x) => `- ${clean(x)}`).join('\n')}\n</${tag}>`;
  return `המשימה: ביקורת. לפניך טיוטה שנכתבה לפי החומר וההנחיות שלמעלה. קרא אותה כעורך דין בכיר שלא כתב אותה ואחראי להגשה, והחזר את התיקונים בשדה review. השדה draft הוא null.

קודם כול: אם כתוב למעלה מטעם מי המסמך נכתב, ודא שהטיעונים, הסעדים והחתימה הם לטובת הצד הזה. אם המסמך נכתב לטובת צד אחר, החזר wrongSide: true ואל תתקן. שם אחר לאותו צד (התובעת שהיא המשיבה בבקשה) הוא לא טעות.

בדוק מול החומר, אחד לאחד:
1. טענות: עבור על כל טענה ונימוק מהותיים של הצד השני, או של ההחלטה שתוקפים. לכל אחד צריכה להיות תשובה לגופה. מה שלא נענה, הוסף. בהחלטה שיפוטית בדוק שכל טענה מהותית של שני הצדדים הוכרעה בנימוק.
2. עובדות: כל שם, תאריך, סכום, מספר, ציטוט והפניה לעמוד ושורה תואמים בדיוק למסמכים. מה ששגוי, תקן. מה שאין לו מקור, הסר או סמן [להשלמה: ...].
3. סתירות: אין סתירה בין חלקי המסמך, בינו לבין החומר, או עם עמדת הצד שעבורו הוא נכתב.
4. הפניות משפטיות: הפניה שאינך בטוח בקיומה או בתוכנה, הסר ובסס את הטיעון בלעדיה.
5. הנחיות המשתמש בוצעו במלואן, והסעד מפורט ותואם לטיעונים.
6. חללים: [להשלמה: ...] שהפרט שלו מופיע בחומר, מלא אותו.

תקן רק ליקוי של ממש. אל תשכתב לצורך סגנון, אל תאריך ואל תחזור על מה שכבר נאמר. אם הטיוטה תקינה, החזר רשימות ריקות. ב-replace כתוב את הסעיף המתוקן במלואו, ולכל מזהה לכל היותר replace או delete אחד.

<draft>
<header>${clean(JSON.stringify({ caption: d.caption, title: d.title, signature: d.signature }))}</header>
${body}
${list('citations', d.citations.map((c) => c.citation))}
${list('open_issues', d.openIssues)}
</draft>`;
}

const size = (d: Pick<Draft, 'intro' | 'sections'>) => [...d.intro, ...d.sections.flatMap((s) => s.paragraphs)].reduce((n, t) => n + t.trim().length, 0);

export interface Reviewed {
  draft: Draft;
  /** מה תוקן בפועל, להצגה למשתמש */
  changes: string[];
  /** נכתב לטובת צד אחר מזה שנקבע */
  wrongSide: boolean;
}

/** מחיל את התיקונים. תיקון שהמקום שלו לא קיים לא נבלע: הוא עובר לרשימת הבדיקה של המשתמש. */
export function applyReview(d: Draft, r: Review): Reviewed {
  if (r.wrongSide) return { draft: d, changes: [], wrongSide: true };
  type Slot = { text: string[]; after: string[]; touched: boolean };
  const slot = (t: string): Slot => ({ text: [t], after: [], touched: false });
  const slots = new Map<string, Slot>();
  const intro = d.intro.map(slot);
  intro.forEach((s, i) => slots.set(`i${i + 1}`, s));
  const sections = d.sections.map((s, i) => {
    const paragraphs = s.paragraphs.map(slot);
    paragraphs.forEach((x, j) => slots.set(`s${i + 1}.p${j + 1}`, x));
    return { heading: s.heading, paragraphs, added: [] as Draft['sections'] };
  });

  const changes: string[] = [];
  const missed: string[] = [];
  for (const f of r.fixes) {
    const text = f.paragraphs.map((t) => t.trim()).filter(Boolean);
    const at = f.at.trim();
    const target = slots.get(at);
    const section = sections[Number(/^s(\d+)(?:\.p\d+)?$/.exec(at)?.[1]) - 1];
    let ok = false;
    if (f.action === 'newSection') {
      if (section && text.length) {
        section.added.push({ heading: f.heading.trim(), paragraphs: text });
        ok = true;
      }
    } else if (f.action === 'insertAfter') {
      // at של פרק שלם: הסעיפים נכנסים בסופו
      const last = target ?? (/^s\d+$/.test(at) ? section?.paragraphs.at(-1) : undefined);
      if (last && text.length) {
        last.after.push(...text);
        ok = true;
      }
    } else if (target && !target.touched && (f.action === 'delete' || text.length)) {
      target.text = f.action === 'delete' ? [] : text;
      target.touched = true;
      ok = true;
    }
    (ok ? changes : missed).push(f.reason.trim());
  }

  const flat = (xs: Slot[]) => xs.flatMap((x) => [...x.text, ...x.after]);
  const h = r.header;
  const headerChanged = !!h && !!(h.caption || h.title?.trim() || h.signature);
  if (headerChanged) changes.push(h.reason.trim());
  const key = (s: string) => clean(s).trim();
  const removed = new Set(r.citationsRemoved.map(key));
  const resolved = new Set(r.issuesResolved.map(key));
  const kept = d.citations.filter((c) => !removed.has(key(c.citation)));
  const known = new Set(kept.map((c) => key(c.citation)));

  const draft: Draft = {
    caption: h?.caption ?? d.caption,
    title: h?.title?.trim() || d.title,
    signature: h?.signature ?? d.signature,
    intro: flat(intro),
    sections: sections.flatMap((s) => {
      const paragraphs = flat(s.paragraphs);
      // פרק שכל הסעיפים בו נמחקו יוצא עם הכותרת שלו
      const gone = s.paragraphs.length > 0 && !paragraphs.length;
      return [...(gone ? [] : [{ heading: s.heading, paragraphs }]), ...s.added];
    }),
    citations: [...kept, ...r.citationsAdded.filter((c) => c.citation.trim() && !known.has(key(c.citation)))],
    openIssues: [
      ...d.openIssues.filter((x) => !resolved.has(key(x))),
      ...r.issuesAdded.filter((x) => x.trim()),
      ...missed.filter(Boolean).map((x) => `תיקון שהוצע בסבב הביקורת ולא נכנס למסמך: ${x}`),
    ],
  };
  // ביקורת אמורה לתקן, לא לקצר. מחיקה רחבה היא תקלה, ועדיף הנוסח המקורי
  if (size(draft) < size(d) * 0.6) throw new Error('review-removed-too-much');
  return { draft, changes: changes.filter(Boolean), wrongSide: false };
}
