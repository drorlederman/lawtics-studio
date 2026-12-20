import { createHash } from 'node:crypto';

const NIQQUD = /[\u0591-\u05C7]/g;

/** מפתח יציב להפניה: בלי ניקוד, רווחים ופיסוק, כדי ששתי טיוטות לא ייצרו כפילות */
export function citationKey(citation: string): string {
  const norm = citation
    .replace(NIQQUD, '')
    .replace(/["'״׳.,;:()[\]\-–\s]+/g, '')
    .toLowerCase();
  if (norm.length < 3) return '';
  return createHash('sha256').update(norm).digest('hex').slice(0, 32);
}
