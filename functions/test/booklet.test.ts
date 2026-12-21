import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import { AnnexError, annexLabel, buildBooklet, hebrewNumeral, tocPageCount, visualOrder, type BookletMeta } from '../src/annex/pdf';

const meta: BookletMeta = { title: 'חוברת בדיקה', caseName: 'תיק בדיקה', numbering: 'decimal', startNumber: 1 };

async function samplePdf(pages: number, rotate = false) {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    const p = d.addPage([595, 842]);
    p.drawText(`page ${i + 1}`, { x: 50, y: 700, size: 20, font: f });
    if (rotate && i === 0) p.setRotation(degrees(90));
  }
  return d.save();
}

describe('חוברת נספחים', () => {
  it('מספור עברי', () => {
    expect([1, 9, 10, 15, 16, 20, 99, 100, 115, 400].map(hebrewNumeral)).toEqual(['א', 'ט', 'י', 'טו', 'טז', 'כ', 'צט', 'ק', 'קטו', 'ת']);
    expect(annexLabel(3, 'hebrew')).toBe('נספח ג');
    expect(annexLabel(3, 'decimal')).toBe('נספח 3');
  });

  it('סידור חזותי: עברית הפוכה, מספרים ולטינית נשמרים, סוגריים במראה', () => {
    expect(visualOrder('ערר (בדיקה) סוף')).toBe('ףוס (הקידב) ררע');
    expect(visualOrder('ת"פ 1234-05-25')).toBe('1234-05-25 פ"ת');
    expect(visualOrder('The defendant (John)')).toBe('The defendant (John)');
  });

  it('עמודי תוכן עניינים לפי מספר הנספחים', () => {
    expect(tocPageCount(1)).toBe(1);
    expect(tocPageCount(80)).toBeGreaterThan(1);
  });

  it('שער, תוכן עניינים, דף מפריד ומספרי עמודים נכונים', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const out = await buildBooklet({ ...meta, numbering: 'hebrew' }, [
      { title: 'כתב אישום', source: { kind: 'pdf', bytes: await samplePdf(3, true) } },
      { title: 'תמונה', source: { kind: 'image', format: 'png', bytes: png } },
      { title: 'מכתב', source: { kind: 'text', text: 'שורה ראשונה\nשורה שנייה (2)' } },
    ]);
    // שער + תוכן + (מפריד+3) + (מפריד+1) + (מפריד+1)
    expect(out.pageCount).toBe(10);
    expect(out.items.map((i) => [i.label, i.startPage, i.pageCount])).toEqual([
      ['נספח א', 3, 4],
      ['נספח ב', 7, 2],
      ['נספח ג', 9, 2],
    ]);
    const back = await PDFDocument.load(out.bytes);
    expect(back.getPageCount()).toBe(10);
    expect(back.getPage(3).getRotation().angle).toBe(90);
    expect(back.getTitle()).toBe('חוברת בדיקה');
  });

  it('PDF פגום נכשל עם שם הנספח; טקסט ריק נכשל', async () => {
    await expect(buildBooklet(meta, [{ title: 'פגום', source: { kind: 'pdf', bytes: new Uint8Array([1, 2, 3]) } }])).rejects.toBeInstanceOf(AnnexError);
    await expect(buildBooklet(meta, [{ title: 'ריק', source: { kind: 'text', text: '  ' } }])).rejects.toMatchObject({ code: 'empty', index: 0 });
  });

  it('PDF שאי אפשר לקרוא עם טקסט חלופי: מצורף הטקסט ומסומן', async () => {
    const out = await buildBooklet(meta, [
      { title: 'מוגן', source: { kind: 'pdf', bytes: new Uint8Array([1, 2, 3]), fallbackText: 'הטקסט שחולץ' } },
    ]);
    expect(out.items[0].fromText).toBe(true);
  });
});
