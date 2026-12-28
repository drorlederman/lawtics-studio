/** מטעם מי נכתבה הטיוטה: מה שנקבע לפני הכתיבה, ואם לא נקבע, מה שכתוב בחתימה ("ב"כ המשיבה") */
export function sideOf(d: Record<string, unknown>): string {
  if (typeof d.side === 'string' && d.side.trim()) return d.side.trim().slice(0, 60);
  const role = String((d.draft as { signature?: { role?: string } } | undefined)?.signature?.role ?? '');
  const m = /(?:^|[\s,])(?:ב(?:"|״|'')כ|באת כוח|בא כוח|מטעם|בשם)\s+(.+)$/.exec(role);
  return m && !m[1].includes('[') ? m[1].trim().slice(0, 60) : '';
}

const bare = (s: string) => s.replace(/["'״׳.,!:()]/g, ' ').replace(/\s+/g, ' ').trim();
const noun = (s: string) => bare(s).split(' ').map((w) => w.replace(/^ה/, '')).join(' ');

/**
 * תשובה במילים לשאלה "מטעם מי לכתוב?". ההודעה כולה צריכה להיות התשובה, כדי שבקשה אחרת שמזכירה צד לא תתחיל טיוטה.
 * sure: אחד הצדדים שהוצעו. אחרת זה צד אחר ("מטעם הצד השלישי"), וצריך לאשר אותו. null: זו לא תשובה.
 */
export function sideAnswer(text: string, sides: string[]): { side: string; sure: boolean } | null {
  if (text.includes('?')) return null;
  const m = /^(מטעם|בשם|עבור)?\s*(.+)$/.exec(bare(text));
  if (!m) return null;
  const offered = sides.find((s) => noun(s) === noun(m[2]));
  if (offered) return { side: offered, sure: true };
  return m[1] && m[2].split(' ').length <= 3 ? { side: m[2].slice(0, 40), sure: false } : null;
}
