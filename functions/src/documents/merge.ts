import type { Classification } from './classify';

export interface DocFields {
  title?: string;
  docType?: string;
  docDate?: string;
  party?: string;
  topics?: string[];
  manualOverride?: boolean;
}

/**
 * אילו שדות לעדכן במסמך אחרי סיווג אוטומטי.
 * תיקון ידני (manualOverride) גובר: לא דורסים אותו, רק משלימים שדות ריקים.
 * התקציר תמיד מתעדכן, כי המשתמש לא עורך אותו.
 */
export function mergeClassification(existing: DocFields, c: Classification): Record<string, unknown> {
  const out: Record<string, unknown> = { summary: c.summary };
  const fields: Array<keyof Omit<DocFields, 'manualOverride' | 'topics'>> = ['title', 'docType', 'docDate', 'party'];
  for (const f of fields) {
    const auto = c[f];
    if (!auto) continue;
    if (existing.manualOverride && existing[f]) continue;
    out[f] = auto;
  }
  if (c.topics.length && !(existing.manualOverride && existing.topics?.length)) out.topics = c.topics;
  return out;
}
