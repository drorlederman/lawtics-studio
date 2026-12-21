import { describe, expect, it } from 'vitest';
import { citation, looksLikeProtocol, parseProtocol, protocolForPrompt } from '../src/documents/protocol';

// פרוטוקול פיקטיבי, בלי פרטים אמיתיים
const page = (n: number, body: string) => `בית משפט השלום בעיר הבדיקה\nת"פ 1111-11-11 מדינת ישראל נ' פלוני\n${body}\nעמוד ${n} מתוך 3`;
const PROTOCOL = [
  page(1, `פרוטוקול
לפני כב' השופטת א' בדיקה
נוכחים:
ב"כ המאשימה עו"ד ישראלי
ב"כ הנאשם: עו"ד כהן
ב"כ המאשימה: אנו מבקשים לשמוע את עד התביעה הראשון.
ב"כ הנאשם: אין התנגדות.
השוטר דני דוגמה, לאחר שהוזהר כחוק משיב בחקירה ראשית:
חקירה ראשית
ש. מה ראית ביום האירוע?
ת. ראיתי את הנאשם עומד ליד הרכב
והוא החזיק משהו ביד.`),
  page(2, `ש: מה החזיק?
ת: לא ראיתי בדיוק.
חקירה נגדית
ש. היית במרחק של עשרים מטר?
ת. בערך.
כב' השופטת: העד יכול לשבת.`),
  page(3, `החלטה
העדות הסתיימה. הדיון נדחה ליום 1.2.2030.
ניתנה והודעה היום.`),
].join('\f');

describe('פענוח פרוטוקול', () => {
  const p = parseProtocol(PROTOCOL);

  it('מזהה דוברים, עד ושלבי חקירה', () => {
    expect(p.pages).toBe(3);
    expect(p.printedPages).toBe(true);
    expect(p.witnesses).toEqual(['השוטר דני דוגמה']);
    const first = p.segments[0];
    expect(first).toMatchObject({ speaker: 'ב"כ המאשימה', page: 1, kind: 'statement' });
    // "ב"כ הנאשם: עו"ד כהן" ברשימת הנוכחים הוא כבר דובר לגיטימי מבחינת הצורה; העיקר שהמטא לפניו לא נכנס
    expect(p.segments.some((s) => s.text.includes('נוכחים') || s.text.includes('לפני'))).toBe(false);
    const q = p.segments.find((s) => s.text.startsWith('מה ראית'))!;
    expect(q).toMatchObject({ kind: 'question', witness: 'השוטר דני דוגמה', exam: 'חקירה ראשית', page: 1 });
    const a = p.segments.find((s) => s.text.startsWith('ראיתי את הנאשם'))!;
    expect(a).toMatchObject({ kind: 'answer', speaker: 'השוטר דני דוגמה' });
    // שורת המשך מצטרפת לתשובה ומרחיבה את טווח השורות
    expect(a.text).toContain('והוא החזיק משהו ביד');
    expect(a.lineEnd).toBe(a.line + 1);
  });

  it('עמוד שני: חקירה נגדית ודברי השופטת', () => {
    const cross = p.segments.find((s) => s.text.startsWith('היית במרחק'))!;
    expect(cross).toMatchObject({ page: 2, exam: 'חקירה נגדית', kind: 'question' });
    expect(p.segments.find((s) => s.text.startsWith('העד יכול'))).toMatchObject({ speaker: "כב' השופטת" });
  });

  it('החלטה מיוחסת לבית המשפט, וכותרות רצות לא נכנסות', () => {
    const d = p.segments.filter((s) => s.kind === 'decision');
    expect(d[0]).toMatchObject({ speaker: 'בית המשפט', page: 3 });
    expect(p.segments.some((s) => s.text.includes('בית משפט השלום בעיר הבדיקה'))).toBe(false);
    expect(p.segments.some((s) => /עמוד \d מתוך/.test(s.text))).toBe(false);
  });

  it('מספרי שורות מודפסים בשוליים', () => {
    const numbered = ['1 ב"כ המאשימה: בוקר טוב.', '2 נבקש דחייה.', '5 ב"כ הנאשם: מתנגדים.', '6 ש. ומה עוד?'].join('\n');
    const r = parseProtocol(numbered);
    expect(r.lineNumbers).toBe('printed');
    expect(r.segments[0]).toMatchObject({ line: 1, lineEnd: 2, text: 'בוקר טוב. נבקש דחייה.' });
    expect(r.segments[1]).toMatchObject({ line: 5, speaker: 'ב"כ הנאשם' });
  });

  it('ציטוט וטקסט לסוכן', () => {
    expect(citation({ page: 5, line: 12, lineEnd: 14 })).toBe("עמ' 5 ש' 12-14");
    const t = protocolForPrompt(p);
    expect(t).toContain('== עדות: השוטר דני דוגמה · חקירה ראשית ==');
    expect(t).toMatch(/\[עמ' 1 ש' \d+(-\d+)?\] ש: מה ראית/);
  });

  it('זיהוי פרוטוקול', () => {
    expect(looksLikeProtocol(PROTOCOL)).toBe(true);
    expect(looksLikeProtocol('הסכם שכירות\n'.repeat(20))).toBe(false);
    expect(looksLikeProtocol('קצר', 'פרוטוקול')).toBe(true);
  });
});
