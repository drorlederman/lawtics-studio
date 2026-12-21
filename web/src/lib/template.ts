import { doc, getDoc } from 'firebase/firestore';
import { call, firebase } from './firebase';

/** תבנית Word של הארגון. נשמרת בשרת דרך setOrgTemplate (מנהל ארגון בלבד) */
export const FONTS = ['David', 'Arial', 'Times New Roman', 'Frank Ruehl', 'Narkisim', 'Miriam', 'Calibri'] as const;
export type Font = (typeof FONTS)[number];

export interface DocTemplate {
  font: Font;
  fontSize: number;
  lineSpacing: 1 | 1.15 | 1.5 | 2;
  marginMm: number;
  numbering: 'decimal' | 'hebrew';
  header: {
    lines: string[];
    align: 'start' | 'center' | 'end';
    logo: { data: string; contentType: 'image/png' | 'image/jpeg'; widthMm: number } | null;
    rule: boolean;
  };
  footer: { text: string; pageNumbers: boolean };
}

export const DEFAULT_TEMPLATE: DocTemplate = {
  font: 'David',
  fontSize: 12,
  lineSpacing: 1.5,
  marginMm: 25.4,
  numbering: 'decimal',
  header: { lines: [], align: 'center', logo: null, rule: false },
  footer: { text: '', pageNumbers: true },
};

export const MAX_LOGO_BYTES = 300 * 1024;

export async function loadTemplate(orgId: string): Promise<{ template: DocTemplate; custom: boolean }> {
  const snap = await getDoc(doc(firebase().db, `orgs/${orgId}/templates/default`));
  const t = snap.exists() ? (snap.get('template') as DocTemplate | undefined) : undefined;
  return t ? { template: { ...DEFAULT_TEMPLATE, ...t, header: { ...DEFAULT_TEMPLATE.header, ...t.header }, footer: { ...DEFAULT_TEMPLATE.footer, ...t.footer } }, custom: true } : { template: DEFAULT_TEMPLATE, custom: false };
}

export const setOrgTemplate = call<{ orgId: string; template: DocTemplate | null }, { ok: true }>('setOrgTemplate');
export const previewOrgTemplate = call<{ orgId: string; template: DocTemplate }, { base64: string }>('previewOrgTemplate');

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export function downloadBase64(base64: string, name: string, type: string) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
