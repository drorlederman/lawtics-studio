import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * האמולטור מריץ שאילתות גם בלי אינדקס, ובייצור הן נכשלות. לכן בודקים כאן שלכל שאילתת
 * collectionGroup בקוד יש אינדקס מתאים ב-firestore.indexes.json.
 */
const root = join(__dirname, '../..');
interface Field { fieldPath: string }
const conf = JSON.parse(readFileSync(join(root, 'firestore.indexes.json'), 'utf8')) as {
  indexes: { collectionGroup: string; queryScope: string; fields: Field[] }[];
  fieldOverrides: { collectionGroup: string; fieldPath: string; indexes: { queryScope: string }[] }[];
};

function covered(group: string, fields: string[]): boolean {
  if (!fields.length) return true;
  if (fields.length === 1) return conf.fieldOverrides.some((o) => o.collectionGroup === group && o.fieldPath === fields[0] && o.indexes.some((i) => i.queryScope === 'COLLECTION_GROUP'));
  return conf.indexes.some((i) => i.collectionGroup === group && i.queryScope === 'COLLECTION_GROUP' && i.fields.map((f) => f.fieldPath).join() === fields.join());
}

function queries(source: string): { group: string; fields: string[] }[] {
  return [...source.matchAll(/collectionGroup\('(\w+)'\)((?:\s*\.(?:where|orderBy|limit|select)\([^\n]*?\)(?=\s*[.;,)\n]))*)/g)].map((m) => ({
    group: m[1],
    fields: [...new Set([...m[2].matchAll(/\.(?:where|orderBy)\('([\w.]+)'/g)].map((f) => f[1]))],
  }));
}

describe('collection group indexes', () => {
  const files = (readdirSync(join(root, 'functions/src'), { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
  const found = files.flatMap((f) => queries(readFileSync(join(root, 'functions/src', f), 'utf8')).map((q) => ({ f, ...q })));
  it('finds the queries', () => {
    expect(found.length).toBeGreaterThanOrEqual(6);
    expect(found.every((q) => q.fields.length)).toBe(true);
  });
  it.each(found)('$f: $group by $fields', ({ group, fields }) => {
    expect(covered(group, fields)).toBe(true);
  });
});
