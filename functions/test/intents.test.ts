import { describe, expect, it } from 'vitest';
import { copyRoute, intent, mentions, newCaseName } from '../src/channels/intents';

const c = (caseId: string, title: string) => ({ orgId: 'o', caseId, title });
const mine = c('1', 'התיק שלי');
const dana = c('2', 'דנה');
const cohen = c('3', 'כהן');
const sons = c('4', 'כהן ובניו');
const garage = c('5', 'תיק המוסך');
const all = [mine, dana, cohen, sons, garage];

describe('intent', () => {
  it('recognizes requests written in words', () => {
    for (const t of ['תעביר את כל המסמכים לתיק נעמת', 'אפשר להעביר את כל המסמכים לתיק "נעמת"?', 'בבקשה תעתיק את הקבצים מהתיק שלי לכאן', 'אני רוצה להעביר הכל לתיק דנה']) expect(intent(t), t).toBe('copy');
    for (const t of ['תעבור לתיק דנה', 'אפשר לעבור לתיק של כהן?', 'להחליף תיק']) expect(intent(t), t).toBe('cases');
    for (const t of ['תפתח תיק חדש', 'לפתוח תיק חדש בשם דנה', 'תפתחי לי תיק: דנה']) expect(intent(t), t).toBe('newCase');
    for (const t of ['כמה נשאר לי?', 'כמה מסמכים נשארו לי?', 'מה המכסה שלי?', 'נתוני שימוש']) expect(intent(t), t).toBe('usage');
    expect(intent('מה הסטטוס?')).toBe('status');
    expect(intent('מה אתה יודע לעשות?')).toBe('help');
  });

  it('leaves requests for a document or a correction alone', () => {
    for (const t of [
      'צריך בקשה להעביר את התיק לבית משפט אחר',
      'תכין בקשה להעברת המסמכים לתיק המוסך',
      'תעבור על התיק ותכין תגובה',
      'תחליף את שם התיק בכותרת',
      'תפתח תיק חקירה נגד השוטר ותכתוב תלונה',
      'מה המצב המשפטי של הנאשם',
      'כמה זמן נשאר להגיש ערר',
      'כמה נשאר לי לשלם לפי פסק הדין',
      'תוסיף סעיף על המסמכים בתיק',
    ]) expect(intent(t), t).toBeNull();
  });

  it('reads the name of a new case', () => {
    expect(newCaseName('תפתח תיק חדש בשם "דנה לוי"')).toBe('דנה לוי');
    expect(newCaseName('תפתח תיק: המוסך')).toBe('המוסך');
    expect(newCaseName('תפתח תיק חדש')).toBe('');
  });
});

describe('copyRoute', () => {
  const route = (t: string, cur: typeof mine | null) => {
    const r = copyRoute(t, all, cur);
    return [r.from?.title, r.to?.title];
  };
  it('reads both sides, and fills the missing one with the current case', () => {
    expect(route('תעביר את כל המסמכים לתיק דנה', mine)).toEqual(['התיק שלי', 'דנה']);
    expect(route('תעביר את כל המסמכים לתיק דנה', dana)).toEqual([undefined, 'דנה']);
    expect(route('תעביר מסמכים מהתיק שלי לדנה', cohen)).toEqual(['התיק שלי', 'דנה']);
    expect(route('תעביר לכאן את המסמכים של דנה', mine)).toEqual(['דנה', 'התיק שלי']);
    expect(route('תעתיק את המסמכים מתיק המוסך', dana)).toEqual(['תיק המוסך', 'דנה']);
    expect(route('תעביר את המסמכים לתיק של דנה', null)).toEqual([undefined, 'דנה']);
    expect(route('', dana)).toEqual([undefined, 'דנה']);
  });
  it('prefers the longer title and does not match part of a word', () => {
    expect(mentions('מתיק כהן ובניו לתיק כהן', all).map((m) => [m.c.title, m.dir])).toEqual([['כהן ובניו', 'from'], ['כהן', 'to']]);
    expect(mentions('כהנים', all)).toEqual([]);
    expect(mentions('המסמכים שלי', all)).toEqual([]);
  });
});
