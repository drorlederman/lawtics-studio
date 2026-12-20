import { describe, expect, it } from 'vitest';
import { pageRanges } from '../src/documents/extract';

describe('pageRanges', () => {
  it('collapses consecutive zero-based pages into one-based ranges', () => {
    expect(pageRanges([0, 1, 2, 8, 4])).toBe('1-3, 5, 9');
    expect(pageRanges([])).toBe('');
  });
});
