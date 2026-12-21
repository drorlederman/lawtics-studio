import { describe, expect, it } from 'vitest';
import { chunkText, fakeEmbedding, DIM } from '../src/documents/semantic';

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

describe('חיפוש סמנטי', () => {
  it('חיתוך לפי עמודים, בגודל מוגבל ועם עמוד לכל קטע', () => {
    const page1 = Array.from({ length: 30 }, (_, i) => `פסקה מספר ${i} עם קצת טקסט משפטי לבדיקה.`).join('\n');
    const chunks = chunkText(`${page1}\fעמוד שני קצר`);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.text.length <= 1200 + 151)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ page: 2, text: expect.stringContaining('עמוד שני קצר') });
    expect(chunks.map((c) => c.n)).toEqual(chunks.map((_, i) => i));
  });

  it('בלי מפרידי עמודים אין מספר עמוד; פסקה ענקית נחתכת', () => {
    const chunks = chunkText('א'.repeat(5000));
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks[0].page).toBeUndefined();
  });

  it('וקטור האמולטור: מנורמל, וטקסט דומה קרוב יותר', () => {
    const q = fakeEmbedding('עדות השוטר על הרכב הלבן');
    expect(q).toHaveLength(DIM);
    expect(Math.abs(dot(q, q) - 1)).toBeLessThan(1e-9);
    expect(dot(q, fakeEmbedding('השוטר העיד שראה רכב לבן'))).toBeGreaterThan(dot(q, fakeEmbedding('הסכם שכירות לדירה בתל אביב')));
  });
});
