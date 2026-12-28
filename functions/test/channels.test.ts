import { describe, expect, it } from 'vitest';
import { caption, fileName, openPoints, REMINDER } from '../src/channels/deliver';
import { sideAnswer, sideOf } from '../src/drafting/side';
import { fileType } from '../src/channels/files';
import { keywordRoute } from '../src/channels/route';
import { SecretMissingError, SecretUnreadableError } from '../src/lib/secrets';
import { BadTokenError, looksLikeToken, setupProblem } from '../src/channels/setup';
import { parseUpdate, secretMatches, TelegramError, webhookSecret } from '../src/channels/telegram';

const from = { id: 7, first_name: 'דנה', last_name: 'כהן' };
const chat = { id: 7, type: 'private' };

describe('telegram updates', () => {
  it('reads text, captioned documents and buttons from a private chat', () => {
    expect(parseUpdate({ update_id: 1, message: { from, chat, text: ' שלום ' } })).toMatchObject({ chatId: '7', name: 'דנה כהן', text: 'שלום', file: null });
    expect(
      parseUpdate({ message: { from, chat, caption: 'תקן', document: { file_id: 'f', file_name: 'a.docx', mime_type: 'x', file_size: 5 } } }),
    ).toMatchObject({ text: 'תקן', file: { id: 'f', name: 'a.docx', size: 5 } });
    expect(parseUpdate({ callback_query: { id: 'q', from, data: 'go:1', message: { chat } } })).toMatchObject({ button: { data: 'go:1', callbackId: 'q' } });
  });
  it('takes the largest version of a photo and names it as an image', () => {
    const r = parseUpdate({
      message: { from, chat, date: 1_790_000_000, photo: [{ file_id: 's', width: 90, height: 90 }, { file_id: 'l', width: 1280, height: 960 }] },
    });
    expect(r?.file?.id).toBe('l');
    expect(fileType(r!.file!.name, r!.file!.mime)?.mime).toBe('image/jpeg');
  });
  it('ignores groups, bots and mismatched senders', () => {
    expect(parseUpdate({ message: { from, chat: { id: -5, type: 'group' }, text: 'x' } })).toBeNull();
    expect(parseUpdate({ message: { from: { ...from, is_bot: true }, chat, text: 'x' } })).toBeNull();
    expect(parseUpdate({ message: { from, chat: { id: 8, type: 'private' }, text: 'x' } })).toBeNull();
    expect(parseUpdate({})).toBeNull();
  });
  it('flags messages it cannot read', () => {
    expect(parseUpdate({ message: { from, chat } })?.unsupported).toBe(true);
  });
  it('verifies the webhook secret and never exposes the bot token in it', () => {
    const s = webhookSecret('123:abc');
    expect(s).toMatch(/^[0-9a-f]{64}$/);
    expect(secretMatches(s, s)).toBe(true);
    expect(secretMatches(undefined, s)).toBe(false);
    expect(secretMatches(webhookSecret('other'), s)).toBe(false);
  });
});

describe('file types', () => {
  it('goes by extension, and by mime only when there is none', () => {
    expect(fileType('a.PDF', 'application/octet-stream')).toEqual({ ext: 'pdf', mime: 'application/pdf' });
    expect(fileType('מסמך', 'application/pdf')?.ext).toBe('pdf');
    expect(fileType('a.exe', 'application/pdf')).toBeNull();
    expect(fileType('a', 'text/html')).toBeNull();
  });
});

describe('keyword routing', () => {
  it.each([
    ['תוסיף סעיף על הוצאות', true, 'edit'],
    ['אפשר לתקן את סעיף 4?', true, 'edit'],
    ['תוסיף סעיף על הוצאות', false, 'unclear'],
    ['צריך תשובה לתביעה', true, 'draft'],
    ['תכין לי ערר', false, 'draft'],
    ['כתב הגנה בבקשה', false, 'draft'],
    ['תודה רבה', true, 'unclear'],
    ['מטעם מי נכתבה התגובה? מטעם התובעת (המבקשת) או מטעם המשיבה (הנתבעת)?', true, 'ask'],
    ['כמה כסף ביקשו בתביעה?', false, 'ask'],
    ['מה צריך לכתוב בערר?', false, 'draft'],
    ['אפשר לקצר את הפתיחה?', true, 'edit'],
  ] as const)('%s (file: %s) -> %s', (text, hasFile, action) => {
    expect(keywordRoute(text, hasFile)).toBe(action);
  });
});

describe('which side a document is written for', () => {
  const sides = ['התובעת', 'הנתבעת'];
  it.each([
    ['מטעם הנתבעת', { side: 'הנתבעת', sure: true }],
    ['תובעת.', { side: 'התובעת', sure: true }],
    ['מטעם הצד השלישי', { side: 'הצד השלישי', sure: false }],
    ['תתקן את שם הנתבעת', null],
    ['הנתבעת לא שילמה לי כלום', null],
    ['בשם הנתבעת תוסיף סעיף הוצאות', null],
    ['עבור התיק הזה אני צריך סיכום קצר', null],
    ['לא התובעת אלא הנתבעת', null],
    ['למה לא הנתבעת?', null],
    ['תודה', null],
  ])('%s -> %s', (text, side) => {
    expect(sideAnswer(text, sides)).toEqual(side);
  });
  it('is taken from the choice, then from the signature', () => {
    const draft = { signature: { role: 'ב"כ המשיבה' } };
    expect(sideOf({ side: 'המבקשת', draft })).toBe('המבקשת');
    expect(sideOf({ draft })).toBe('המשיבה');
    expect(sideOf({ draft: { signature: { role: 'ב"כ [להשלמה: הצד]' } } })).toBe('');
    expect(sideOf({ draft: { signature: { role: 'שופט' } } })).toBe('');
    expect(caption('draft', { docType: 'תגובה', draft }, 'תיק')).toContain('נכתבה מטעם: המשיבה');
  });
});

describe('delivery texts', () => {
  it('always carries the responsibility reminder and stays under the caption limit', () => {
    const draft = caption('draft', { docType: 'ע'.repeat(400) }, 'ת'.repeat(400));
    const edit = caption('edit', { applied: 3, failedCount: 1, summary: 'ס'.repeat(2000) }, 'ת'.repeat(400));
    for (const c of [draft, edit]) {
      expect(c).toContain(REMINDER);
      expect(c.length).toBeLessThanOrEqual(1024);
    }
    expect(edit).toContain('לא הצלחתי להכניס: 1');
  });
  it('lists open issues and warns about unverified citations', () => {
    const t = openPoints({ draft: { openIssues: ['חסר תאריך'], citations: [{}] } });
    expect(t).toContain('חסר תאריך');
    expect(t).toContain('לא אומתו');
    expect(openPoints({ draft: { openIssues: [], citations: [] } })).toBe('');
  });
  it('builds a safe file name', () => {
    expect(fileName('ערר: "א/ב"\n')).toBe('ערר א ב.docx');
    expect(fileName('///')).toBe('מסמך.docx');
  });
});

describe('bot setup errors', () => {
  const sa = 'x@developer.gserviceaccount.com';
  it.each([
    [new SecretMissingError('m'), 'לא נמצא'],
    [new SecretUnreadableError('api-disabled', 'm'), 'Enable'],
    [new SecretUnreadableError('denied', 'm'), sa],
    [new SecretUnreadableError('other', 'm'), 'Enabled'],
    [new BadTokenError('m'), 'אינו טוקן תקף'],
    [new TelegramError('getMe', 401), 'אינו טוקן תקף'],
    [new TelegramError('setWebhook', 400), 'דחתה'],
    [new TelegramError('getMe', 0, 'network'), 'לא ענתה'],
  ])('%s says exactly what is missing', (err, text) => {
    expect(setupProblem(err, sa)).toContain(text);
  });
  it('recognises the shape of a bot token', () => {
    expect(looksLikeToken(`123456789:${'a'.repeat(35)}`)).toBe(true);
    expect(looksLikeToken('t.me/my_bot')).toBe(false);
  });
});
