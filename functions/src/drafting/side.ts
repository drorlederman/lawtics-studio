/** מטעם מי נכתבה הטיוטה: מה שנקבע לפני הכתיבה, ואם לא נקבע, מה שכתוב בחתימה ("ב"כ המשיבה") */
export function sideOf(d: Record<string, unknown>): string {
  if (typeof d.side === 'string' && d.side.trim()) return d.side.trim().slice(0, 100);
  const role = String((d.draft as { signature?: { role?: string } } | undefined)?.signature?.role ?? '');
  const m = /(?:^|[\s,])(?:ב(?:"|״|'')כ|באת כוח|בא כוח|מטעם|בשם)\s+(.+)$/.exec(role);
  return m && !m[1].includes('[') ? m[1].trim().slice(0, 100) : '';
}
