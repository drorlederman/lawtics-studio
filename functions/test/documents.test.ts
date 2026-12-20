import { describe, expect, it } from 'vitest';
import { normalize, type Classification } from '../src/documents/classify';
import { docTypesFor } from '../src/documents/doctypes';
import { rtfToText } from '../src/documents/extract';
import { mergeClassification } from '../src/documents/merge';

const base: Classification = {
  title: 'כתב תביעה',
  docType: 'כתב תביעה',
  docDate: '2026-03-01',
  party: 'התובע',
  field: 'אזרחי',
  topics: ['חוזים'],
  summary: 'תקציר',
  events: [],
};

describe('rtfToText', () => {
  it('decodes hex and unicode escapes and paragraphs', () => {
    const rtf = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}\f0 abc\par \u1513?\u1500?\u1493?\u1501?}`;
    const out = rtfToText(rtf);
    expect(out).toContain('abc');
    expect(out).toContain('שלום');
  });
});

describe('normalize', () => {
  it('falls back to אחר for unknown types and drops bad dates', () => {
    const n = normalize(
      { ...base, docType: 'משהו', docDate: '1/3/2026', events: [{ date: 'x', description: 'a' }, { date: '2026-01-02', description: ' דיון ' }] },
      docTypesFor('private'),
    );
    expect(n.docType).toBe('אחר');
    expect(n.docDate).toBe('');
    expect(n.events).toEqual([{ date: '2026-01-02', description: 'דיון' }]);
  });
});

describe('mergeClassification', () => {
  it('fills everything when there is no manual override', () => {
    expect(mergeClassification({ title: 'old' }, base)).toMatchObject({ title: 'כתב תביעה', docType: 'כתב תביעה', topics: ['חוזים'] });
  });
  it('keeps manual fields but fills empty ones', () => {
    const out = mergeClassification({ manualOverride: true, title: 'שלי', docType: 'הסכם', topics: ['x'] }, base);
    expect(out.title).toBeUndefined();
    expect(out.docType).toBeUndefined();
    expect(out.topics).toBeUndefined();
    expect(out.docDate).toBe('2026-03-01');
    expect(out.summary).toBe('תקציר');
  });
});

import { searchText, terms } from '../src/documents/textsearch';

describe('searchText', () => {
  it('ignores niqqud and final letters, requires all terms', () => {
    const text = 'בְּיוֹם 1.5.2026 הוגש כתב התביעה נגד הנתבע. בדיון נקבע מועד.';
    expect(searchText(text, terms('ביום'))?.count).toBe(1);
    expect(searchText(text, terms('כתב תביעה'))?.count).toBe(2); // תת-מחרוזת: "התביעה"
    expect(searchText(text, terms('התביעה נתבע'))?.snippets[0]).toContain('כתב התביעה');
    expect(searchText('שלום עולם', terms('עולמ'))?.count).toBe(1);
    expect(searchText(text, terms('ערעור'))).toBeNull();
  });
});

import { applyEntities, findLeaks, regexRedact } from '../src/documents/redact';

describe('redaction', () => {
  it('removes ids, phones, emails and plates', () => {
    const { text, count } = regexRedact('ת"ז 123456782, טל 054-1234567, a.b@x.co.il, רכב 12-345-67');
    expect(text).not.toMatch(/\d{5,}/);
    expect(text).toContain('[טלפון]');
    expect(text).toContain('[דוא"ל]');
    expect(count).toBeGreaterThanOrEqual(4);
  });
  it('applies entities longest first', () => {
    expect(applyEntities('משה כהן ומשה', [{ text: 'משה', kind: 'person' }, { text: 'משה כהן', kind: 'person' }])).toBe(
      '[שם] ו[שם]',
    );
  });
  it('finds leftovers', () => {
    expect(findLeaks('הטלפון 03-1234567')).toEqual(['03-1234567']);
    expect(findLeaks('סעיף 53 לחוק')).toEqual([]);
  });
});

import { addedWords } from '../src/documents/redact';

describe('addedWords', () => {
  const server = 'העורר [שם] הגיש ערר על החלטת בית המשפט מיום [תאריך לידה].';
  it('allows deletions and redaction placeholders', () => {
    expect(addedWords([server], 'העורר [שם] הגיש ערר על החלטת [פרט מזהה].')).toEqual([]);
  });
  it('blocks putting back names or new text', () => {
    expect(addedWords([server], 'העורר משה כהן הגיש ערר')).toEqual(['משה', 'כהן']);
  });
});
