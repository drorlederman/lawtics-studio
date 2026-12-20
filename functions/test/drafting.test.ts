import { describe, expect, it } from 'vitest';
import { citationKey } from '../src/drafting/citations';
import { buildDocx } from '../src/drafting/docx';
import type { Draft } from '../src/drafting/schema';
import { userPrompt } from '../src/drafting/agent';

const draft: Draft = {
  caption: {
    court: 'בית המשפט המחוזי בתל אביב-יפו',
    caseNumber: 'עמ"י 1234-05-26',
    extraLines: ['פל"א 123/2026'],
    sideA: [{ label: 'העוררת', name: 'מדינת ישראל', details: ['באמצעות תביעות מרכז'] }],
    sideB: [{ label: 'המשיב', name: '[שם]', details: [] }],
  },
  title: 'הודעת ערר לפי סעיף 53 לחוק סדר הדין הפלילי',
  intro: ['בית המשפט הנכבד מתבקש לקבל את הערר.'],
  sections: [{ heading: 'הרקע העובדתי', paragraphs: ['סעיף ראשון.', 'סעיף שני.'] }],
  signature: { name: 'ישראל ישראלי', title: 'עו"ד', role: 'ב"כ העוררת' },
  citations: [],
  openIssues: [],
};

describe('citationKey', () => {
  it('ignores punctuation and spacing differences', () => {
    expect(citationKey('ע"פ 1234/20 פלוני נ\' מדינת ישראל')).toBe(citationKey('ע״פ 1234/20  פלוני נ׳ מדינת ישראל'));
    expect(citationKey('ע"פ 1234/20')).not.toBe(citationKey('ע"פ 1235/20'));
    expect(citationKey(' - ')).toBe('');
  });
});

describe('buildDocx', () => {
  it('produces an RTL Hebrew docx with numbering and page footer', async () => {
    const buf = await buildDocx(draft);
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('<w:bidi');
    expect(xml).toContain('<w:rtl');
    expect(xml).toContain('הרקע העובדתי');
    expect(xml).toContain('w:numId');
    const footer = Object.keys(zip.files).find((f) => f.startsWith('word/footer'));
    expect(await zip.file(footer!)!.async('string')).toContain('NUMPAGES');
  });
});

describe('userPrompt', () => {
  it('caps source text by budget', () => {
    const p = userPrompt({
      track: 'prosecution',
      docType: 'ערר',
      instructions: '',
      caseInfo: {},
      sources: [{ title: 'א', text: 'x'.repeat(300_000) }],
      examples: [],
    });
    expect(p.length).toBeLessThan(210_000);
  });
});
