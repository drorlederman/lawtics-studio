import { createHash } from 'node:crypto';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { auditInBatch } from '../lib/audit';
import { db, FieldValue } from '../lib/firebase';
import { getMember, parse, requireUser } from '../lib/guard';
import { imageSize } from './image';

/**
 * תבנית Word של הארגון: גופן, ריווח, שוליים, מספור, נייר מכתבים (שורות כותרת ולוגו) ותחתית.
 * נשמרת ב-orgs/{orgId}/templates/default, נכתבת רק דרך הפונקציה (מנהל ארגון), ומשמשת בכל ייצוא ל-Word.
 */
export const FONTS = ['David', 'Arial', 'Times New Roman', 'Frank Ruehl', 'Narkisim', 'Miriam', 'Calibri'] as const;

/** לוגו כ-base64. התקרה שומרת את המסמך הרבה מתחת למגבלת 1MB של Firestore */
export const MAX_LOGO_BYTES = 300 * 1024;

const logoSchema = z.object({
  data: z.string().max(Math.ceil((MAX_LOGO_BYTES * 4) / 3) + 4),
  contentType: z.enum(['image/png', 'image/jpeg']),
  widthMm: z.number().min(10).max(120),
});

export const templateSchema = z.object({
  font: z.enum(FONTS),
  fontSize: z.number().int().min(10).max(16),
  lineSpacing: z.union([z.literal(1), z.literal(1.15), z.literal(1.5), z.literal(2)]),
  marginMm: z.number().min(10).max(40),
  numbering: z.enum(['decimal', 'hebrew']),
  header: z.object({
    lines: z.array(z.string().max(120)).max(6),
    align: z.enum(['start', 'center', 'end']),
    logo: logoSchema.nullable(),
    rule: z.boolean(),
  }),
  footer: z.object({
    text: z.string().max(200),
    pageNumbers: z.boolean(),
  }),
});

export type DocTemplate = z.infer<typeof templateSchema>;

/** ברירת המחדל מהאפיון: David 12, ריווח 1.5, שוליים 2.54 ס"מ, מספור 1. 2. 3., "עמוד X מתוך Y" */
export const DEFAULT_TEMPLATE: DocTemplate = {
  font: 'David',
  fontSize: 12,
  lineSpacing: 1.5,
  marginMm: 25.4,
  numbering: 'decimal',
  header: { lines: [], align: 'center', logo: null, rule: false },
  footer: { text: '', pageNumbers: true },
};

export async function getOrgTemplate(orgId: string): Promise<DocTemplate> {
  const snap = await db.doc(`orgs/${orgId}/templates/default`).get();
  if (!snap.exists) return DEFAULT_TEMPLATE;
  const r = templateSchema.safeParse(snap.get('template'));
  return r.success ? r.data : DEFAULT_TEMPLATE;
}

/** בדיקת תוכן הלוגו לפי החתימה של הקובץ, לא רק לפי השדה שהלקוח שלח */
export function checkLogo(logo: DocTemplate['header']['logo']): void {
  if (!logo) return;
  const bytes = Buffer.from(logo.data, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_LOGO_BYTES) {
    throw new HttpsError('invalid-argument', 'הלוגו גדול מדי (עד 300KB)');
  }
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if ((logo.contentType === 'image/png' && !png) || (logo.contentType === 'image/jpeg' && !jpeg)) {
    throw new HttpsError('invalid-argument', 'קובץ הלוגו אינו PNG או JPEG תקין');
  }
  const size = imageSize(bytes);
  if (!size || size.width < 1 || size.height < 1 || size.width > 10_000 || size.height > 10_000) {
    throw new HttpsError('invalid-argument', 'לא ניתן לקרוא את מידות הלוגו');
  }
}

const callOpts = () => ({ region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() });
const orgIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

async function requireOrgAdmin(orgId: string, uid: string) {
  const m = await getMember(orgId, uid);
  if (!m || m.status !== 'active' || m.role !== 'admin') {
    throw new HttpsError('permission-denied', 'רק מנהל הארגון יכול לשנות את תבנית המסמכים');
  }
}

export const setOrgTemplate = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ orgId: orgIdSchema, template: templateSchema.nullable() }), req.data);
  await requireOrgAdmin(input.orgId, user.uid);
  if (input.template) checkLogo(input.template.header.logo);

  const ref = db.doc(`orgs/${input.orgId}/templates/default`);
  const batch = db.batch();
  if (input.template) {
    batch.set(ref, { template: input.template, updatedAt: FieldValue.serverTimestamp(), updatedBy: user.uid });
  } else {
    batch.delete(ref);
  }
  auditInBatch(batch, input.orgId, {
    action: 'template.updated',
    actorUid: user.uid,
    details: {
      reset: !input.template,
      font: input.template?.font ?? null,
      logo: !!input.template?.header.logo,
      // טביעת אצבע של נייר המכתבים, כדי שאפשר יהיה לזהות החלפה שלו ביומן
      letterhead: input.template
        ? createHash('sha256').update(JSON.stringify([input.template.header.lines, input.template.footer.text, input.template.header.logo?.data ?? ''])).digest('hex').slice(0, 16)
        : null,
    },
  });
  await batch.commit();
  return { ok: true };
});

/** מסמך לדוגמה עם התבנית (לפני שמירה), כדי שהמנהל יראה איך זה ייראה ב-Word */
export const previewOrgTemplate = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ orgId: orgIdSchema, template: templateSchema }), req.data);
  await requireOrgAdmin(input.orgId, user.uid);
  checkLogo(input.template.header.logo);
  const { buildDocx, SAMPLE_DRAFT } = await import('./docx');
  const buf = await buildDocx(SAMPLE_DRAFT, input.template);
  return { base64: buf.toString('base64') };
});
