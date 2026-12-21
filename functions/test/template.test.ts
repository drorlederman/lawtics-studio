import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { buildDocx, imageSize, SAMPLE_DRAFT } from '../src/drafting/docx';
import { checkLogo, DEFAULT_TEMPLATE, templateSchema, type DocTemplate } from '../src/drafting/template';

// PNG שקוף 2x1 שנבנה כאן, בלי קבצים חיצוניים
const PNG_2x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGNgYGD4z8DAwMAAAA0AAf8jn1QAAAAASUVORK5CYII=',
  'base64',
);

const files = async (buf: Buffer) => {
  const zip = await JSZip.loadAsync(buf);
  const read = (n: string) => zip.file(n)?.async('string') ?? Promise.resolve('');
  return { names: Object.keys(zip.files), read };
};

describe('org Word template', () => {
  it('keeps the spec defaults when no template is set', async () => {
    const { names, read } = await files(await buildDocx(SAMPLE_DRAFT));
    const doc = await read('word/document.xml');
    expect(doc).toContain('w:bidi');
    expect(await read('word/styles.xml')).toContain('David');
    expect(names.some((n) => n.startsWith('word/header'))).toBe(false);
    expect(names.some((n) => n.startsWith('word/footer'))).toBe(true);
  });

  it('applies font, Hebrew numbering, letterhead lines, logo and footer text', async () => {
    const t: DocTemplate = {
      ...DEFAULT_TEMPLATE,
      font: 'Arial',
      fontSize: 11,
      numbering: 'hebrew',
      header: { lines: ['משרד לדוגמה', 'רחוב הדוגמה 1, תל אביב'], align: 'center', logo: { data: PNG_2x1.toString('base64'), contentType: 'image/png', widthMm: 40 }, rule: true },
      footer: { text: 'טלפון 03-0000000', pageNumbers: false },
    };
    expect(templateSchema.safeParse(t).success).toBe(true);
    const { names, read } = await files(await buildDocx(SAMPLE_DRAFT, t));
    expect(await read('word/styles.xml')).toContain('Arial');
    expect(await read('word/numbering.xml')).toContain('hebrew1');
    const header = (await Promise.all(names.filter((n) => /^word\/header\d*\.xml$/.test(n)).map(read))).join('');
    expect(header).toContain('משרד לדוגמה');
    expect(header).toContain('<w:drawing>');
    expect(names.some((n) => n.startsWith('word/media/'))).toBe(true);
    const footer = (await Promise.all(names.filter((n) => /^word\/footer\d*\.xml$/.test(n)).map(read))).join('');
    expect(footer).toContain('טלפון 03-0000000');
    expect(footer).not.toContain('PAGE');
  });

  it('reads image dimensions to keep the logo ratio', () => {
    expect(imageSize(PNG_2x1)).toEqual({ width: 2, height: 1 });
    expect(imageSize(Buffer.from('nope'))).toBeNull();
  });

  it('rejects a logo whose bytes do not match its type', () => {
    expect(() => checkLogo({ data: PNG_2x1.toString('base64'), contentType: 'image/jpeg', widthMm: 30 })).toThrow();
    expect(() => checkLogo({ data: Buffer.from('<svg/>').toString('base64'), contentType: 'image/png', widthMm: 30 })).toThrow();
    expect(() => checkLogo({ data: PNG_2x1.toString('base64'), contentType: 'image/png', widthMm: 30 })).not.toThrow();
  });

  it('rejects oversized logos and absurd image dimensions', () => {
    const big = Buffer.concat([PNG_2x1, Buffer.alloc(301 * 1024)]);
    expect(() => checkLogo({ data: big.toString('base64'), contentType: 'image/png', widthMm: 30 })).toThrow();
    const tall = Buffer.from(PNG_2x1);
    tall.writeUInt32BE(1, 16);
    tall.writeUInt32BE(2_000_000_000, 20);
    expect(() => checkLogo({ data: tall.toString('base64'), contentType: 'image/png', widthMm: 30 })).toThrow();
  });
});
