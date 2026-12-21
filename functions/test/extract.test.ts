import { describe, expect, it } from 'vitest';
import { pageRanges } from '../src/documents/extract';

describe('pageRanges', () => {
  it('collapses consecutive zero-based pages into one-based ranges', () => {
    expect(pageRanges([0, 1, 2, 8, 4])).toBe('1-3, 5, 9');
    expect(pageRanges([])).toBe('');
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docToText, heicToJpeg } from '../src/documents/extract';

// קובץ סינתטי שנוצר ב-LibreOffice לבדיקה בלבד, בלי מידע אמיתי
const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name));

describe('docToText', () => {
  it('extracts Hebrew text from a Word 97-2003 .doc', async () => {
    const r = await docToText(fixture('synthetic-hebrew.doc'));
    expect(r.method).toBe('doc');
    expect(r.text).toContain('מדינת ישראל');
    expect(r.text).toContain('טקסט סינתטי לבדיקות');
  });

  it('handles an RTF saved with a .doc name', async () => {
    const r = await docToText(Buffer.from('{\\rtf1\\ansi hello\\par world}', 'latin1'));
    expect(r.method).toBe('rtf');
    expect(r.text).toContain('hello');
  });
});

describe('heicToJpeg', () => {
  it('rejects a file that is not HEIC', async () => {
    await expect(heicToJpeg(Buffer.from('not an image'))).rejects.toThrow();
  });
});
