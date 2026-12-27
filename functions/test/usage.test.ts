import { describe, expect, it } from 'vitest';
import { CLASSIFY_MODEL, DRAFT_MODEL, FALLBACK_MODEL, REDACT_MODEL } from '../src/config';
import { DEFAULT_PRICING, costOf, priceFor } from '../src/lib/usage';

describe('usage cost', () => {
  it('prices tokens per million, including cache reads and writes', () => {
    const p = priceFor(DEFAULT_PRICING, 'claude-opus-5-5');
    expect(costOf(p, { input_tokens: 1_000_000, output_tokens: 100_000 })).toBeCloseTo(4 + 2);
    expect(costOf(p, { cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 })).toBeCloseTo(0.2 + 5);
  });
  it('has a price for every default model, so usage is never recorded as free', () => {
    for (const p of [CLASSIFY_MODEL, REDACT_MODEL, DRAFT_MODEL, FALLBACK_MODEL]) expect(priceFor(DEFAULT_PRICING, String(p.options.default)), p.name).not.toBeNull();
  });
  it('matches versioned model names to their base price, unknown models cost 0', () => {
    expect(priceFor(DEFAULT_PRICING, 'claude-haiku-5-5@20261001')).toEqual(DEFAULT_PRICING.models['claude-haiku-5-5']);
    expect(costOf(priceFor(DEFAULT_PRICING, 'other'), { input_tokens: 5 })).toBe(0);
  });
});
