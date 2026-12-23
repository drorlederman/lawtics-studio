/** סוגי הקבצים המותרים, כמו בכללי האבטחה של Storage. הסיומת קובעת, כי הסוג שהשולח מצהיר עליו לא אמין. */
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: DOCX_MIME,
  doc: 'application/msword',
  rtf: 'application/rtf',
  txt: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  webp: 'image/webp',
};

export function fileType(name: string, mime: string): { ext: string; mime: string } | null {
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1].toLowerCase() ?? '';
  if (TYPES[ext]) return { ext, mime: TYPES[ext] };
  if (ext) return null;
  const byMime = Object.entries(TYPES).find(([, m]) => m === mime);
  return byMime ? { ext: byMime[0], mime } : null;
}
