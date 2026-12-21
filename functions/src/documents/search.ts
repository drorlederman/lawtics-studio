import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getStorage } from 'firebase-admin/storage';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db } from '../lib/firebase';
import { writeAudit } from '../lib/audit';
import { getMember, parse, requireUser } from '../lib/guard';
import { isActive } from '../lib/roles';
import { normalize, searchText, terms } from './textsearch';

const MAX_DOCS = 300;
const MAX_RESULTS = 50;

/**
 * חיפוש בתוך התיק: בטקסט שחולץ מהמסמכים ובשדות הסיווג.
 * הטקסט נשמר ב-Storage תחת generated/, ולכן החיפוש רץ בשרת אחרי בדיקת הרשאה לתיק.
 */
export const searchCase = onCall(
  { region: REGION, memory: '512MiB', enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() },
  async (req) => {
    const user = requireUser(req);
    const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
    const input = parse(z.object({ orgId: id, caseId: id, query: z.string().trim().min(2).max(200) }), req.data);

    const casePath = `orgs/${input.orgId}/cases/${input.caseId}`;
    const [member, access] = await Promise.all([
      getMember(input.orgId, user.uid),
      db.doc(`${casePath}/access/${user.uid}`).get(),
    ]);
    // חומות סיניות: רק מי שיש לו הרשאה בתיק עצמו
    if (!isActive(member) || !access.exists) throw new HttpsError('permission-denied', 'אין הרשאה לתיק');

    // נרשם בלי תוכן החיפוש עצמו, שעלול לכלול פרטים מהתיק
    await writeAudit(input.orgId, { action: 'case.searched', actorUid: user.uid, caseId: input.caseId });
    const qTerms = terms(input.query);
    if (!qTerms.length) return { results: [] };

    const docs = await db.collection(`${casePath}/documents`).orderBy('uploadedAt', 'desc').limit(MAX_DOCS).get();
    const bucket = getStorage().bucket();
    const results = await Promise.all(
      docs.docs.map(async (d) => {
        const data = d.data();
        const meta = [data.title, data.name, data.docType, data.party, data.summary, ...(data.topics ?? [])]
          .filter(Boolean)
          .join(' \n ');
        let text = '';
        if (typeof data.textPath === 'string' && data.textPath.startsWith(`${casePath}/generated/text/`)) {
          try {
            [text] = (await bucket.file(data.textPath).download()).map((b) => b.toString('utf8').replace(/\f/g, '\n'));
          } catch {
            text = '';
          }
        }
        const inText = searchText(text, qTerms);
        const inMeta = !inText && qTerms.every((t) => normalize(meta).includes(t));
        if (!inText && !inMeta) return null;
        return {
          docId: d.id,
          title: data.title || data.name,
          docType: data.docType ?? null,
          docDate: data.docDate ?? null,
          count: inText?.count ?? 0,
          snippets: inText?.snippets ?? (data.summary ? [String(data.summary).slice(0, 200)] : []),
        };
      }),
    );
    const found = results.filter((r): r is NonNullable<typeof r> => !!r).sort((a, b) => b.count - a.count);
    return { results: found.slice(0, MAX_RESULTS), total: found.length };
  },
);
