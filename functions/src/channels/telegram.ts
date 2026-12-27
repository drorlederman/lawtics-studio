import { createHmac, timingSafeEqual } from 'node:crypto';
import { isEmulator } from '../config';
import { readSecret } from '../lib/secrets';

/**
 * לקוח ל-Telegram Bot API ותרגום הודעות למבנה אחיד.
 * הטוקן של הבוט הוא חלק מכתובת הבקשה, ולכן כתובות ושגיאות רשת לא נכתבות ליומן כמו שהן.
 */

/** מגבלות ה-Bot API: הורדה עד 20MB, שליחה עד 50MB */
export const MAX_DOWNLOAD = 20 * 1024 * 1024;
export const MAX_SEND = 50 * 1024 * 1024;

export interface Button {
  text: string;
  /** עד 64 בתים (מגבלה של טלגרם) */
  data: string;
}

export interface IncomingFile {
  id: string;
  name: string;
  mime: string;
  size: number;
}

/** הודעה נכנסת, בלי תלות בערוץ. רק השדות האלה נשמרים בתור. */
export interface Incoming {
  chatId: string;
  name: string;
  text: string;
  file: IncomingFile | null;
  button: { data: string; callbackId: string } | null;
  /** סוג הודעה שהבוט לא יודע לקרוא (קול, וידאו, מיקום) */
  unsupported: boolean;
}

interface TgUser {
  id?: number;
  first_name?: string;
  last_name?: string;
  is_bot?: boolean;
}
interface TgMessage {
  from?: TgUser;
  chat?: { id?: number; type?: string };
  text?: string;
  caption?: string;
  date?: number;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  photo?: { file_id: string; file_size?: number; width: number; height: number }[];
}
export interface TgUpdate {
  update_id?: number;
  message?: TgMessage;
  callback_query?: { id: string; from?: TgUser; data?: string; message?: TgMessage };
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

/** מחזיר null להודעה שלא מטפלים בה: קבוצות, ערוצים ובוטים אחרים. בקבוצה אנשים אחרים היו רואים את המסמכים. */
export function parseUpdate(u: TgUpdate): Incoming | null {
  const q = u.callback_query;
  const m = q ? q.message : u.message;
  const from = q ? q.from : u.message?.from;
  if (!m?.chat || m.chat.type !== 'private' || !from?.id || from.is_bot || from.id !== m.chat.id) return null;
  const base = {
    chatId: String(from.id),
    name: [from.first_name, from.last_name].filter((x) => typeof x === 'string').join(' ').slice(0, 100),
  };
  if (q) {
    return { ...base, text: '', file: null, button: { data: str(q.data, 64), callbackId: str(q.id, 100) }, unsupported: false };
  }
  let file: IncomingFile | null = null;
  if (m.document) {
    file = {
      id: str(m.document.file_id, 300),
      name: str(m.document.file_name, 300) || 'מסמך',
      mime: str(m.document.mime_type, 150),
      size: Number(m.document.file_size ?? 0),
    };
  } else if (Array.isArray(m.photo) && m.photo.length) {
    const p = [...m.photo].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    const d = new Date((m.date ?? 0) * 1000).toISOString().slice(0, 10);
    file = { id: str(p.file_id, 300), name: `צילום ${d}.jpg`, mime: 'image/jpeg', size: Number(p.file_size ?? 0) };
  }
  const text = str(m.text ?? m.caption, 4096).trim();
  return { ...base, text, file, button: null, unsupported: !file && !text };
}

// ---------- גישה ל-API ----------

/** באמולטור הבדיקות מרימות שרת טלגרם מדומה בכתובת הזו */
const base = () => (isEmulator() ? 'http://127.0.0.1:9797' : 'https://api.telegram.org');

let cached: { at: number; token: string } | null = null;
export async function botToken(fresh = false): Promise<string> {
  if (isEmulator()) return 'emulator';
  if (!fresh && cached && Date.now() - cached.at < 10 * 60_000) return cached.token;
  cached = { at: Date.now(), token: await readSecret('TELEGRAM_BOT_TOKEN') };
  return cached.token;
}

/** הסוד שטלגרם שולח בכל קריאה ל-webhook. נגזר מטוקן הבוט, כדי שיהיה סוד אחד בלבד להגדיר. */
export const webhookSecret = (token: string) => createHmac('sha256', token).update('lawtics-telegram-webhook').digest('hex');

export function secretMatches(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class TelegramError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    description = '',
  ) {
    super(`telegram ${method} ${status} ${description}`.trim());
  }
}

async function request(method: string, init: RequestInit, token: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${base()}/bot${token}/${method}`, { ...init, method: 'POST', signal: AbortSignal.timeout(60_000) });
  } catch {
    // שגיאת הרשת המקורית עלולה לכלול את הכתובת, ובה הטוקן
    throw new TelegramError(method, 0, 'network');
  }
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
  if (!res.ok || !body.ok) throw new TelegramError(method, res.status, str(body.description, 200));
  return body.result;
}

export async function api<T = unknown>(method: string, data: Record<string, unknown> = {}, token?: string): Promise<T> {
  return (await request(
    method,
    { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) },
    token ?? (await botToken()),
  )) as T;
}

const inline = (rows?: Button[][]) =>
  rows?.length ? { inline_keyboard: rows.map((r) => r.map((b) => ({ text: b.text.slice(0, 60), callback_data: b.data }))) } : undefined;

/** טקסט פשוט בלי parse_mode: שמות תיקים ומסמכים לא יכולים להפוך לקישור או לעיצוב */
export async function sendText(chatId: string, text: string, buttons?: Button[][]): Promise<void> {
  await api('sendMessage', {
    chat_id: chatId,
    text: text.slice(0, 4096),
    link_preview_options: { is_disabled: true },
    ...(buttons?.length ? { reply_markup: inline(buttons) } : {}),
  });
}

/** טקסט שיכול לעבור את המגבלה של טלגרם: מחולק לכמה הודעות, בגבולות שורה */
export function splitText(text: string, max = 4000): string[] {
  const out: string[] = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur && cur.length + line.length + 1 > max) {
      out.push(cur);
      cur = '';
    }
    cur = cur ? `${cur}\n${line}` : line.slice(0, max);
  }
  return cur.trim() ? [...out, cur] : out;
}

/** הכפתורים הקבועים שמתחת לשדה הכתיבה */
export async function sendMenu(chatId: string, text: string, labels: string[][]): Promise<void> {
  await api('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: { keyboard: labels.map((r) => r.map((t) => ({ text: t }))), resize_keyboard: true, is_persistent: true },
  });
}

export async function sendFile(chatId: string, file: Buffer, name: string, mime: string, caption: string): Promise<void> {
  const form = new FormData();
  form.set('chat_id', chatId);
  form.set('caption', caption.slice(0, 1024));
  form.set('document', new Blob([new Uint8Array(file)], { type: mime }), name);
  await request('sendDocument', { body: form }, await botToken());
}

export async function download(fileId: string): Promise<Buffer> {
  const token = await botToken();
  const f = await api<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId }, token);
  if (!f.file_path) throw new TelegramError('getFile', 0, 'no path');
  let res: Response;
  try {
    res = await fetch(`${base()}/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(90_000) });
  } catch {
    throw new TelegramError('download', 0, 'network');
  }
  if (!res.ok) throw new TelegramError('download', res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD) throw new TelegramError('download', 413, 'too large');
  return buf;
}
