import { describe, expect, it } from 'vitest';
import { boundedInt, boundedListLimit, boundedOffset, boundedSearchLimit } from '../result-limits';

describe('result limits', () => {
  it.each([
    [undefined, 20],
    [null, 20],
    ['30', 20],
    [Number.NaN, 20],
    [Number.POSITIVE_INFINITY, 20],
    [-1, 20],
    [0, 20],
    [0.5, 20],
    [1, 1],
    [12.9, 12],
    [50, 50],
    [51, 50],
    [1e300, 50],
  ])('boundedSearchLimit(%s) is %s', (value, expected) => {
    expect(boundedSearchLimit(value)).toBe(expected);
  });

  it('bounds offsets from 0 and list limits to 100', () => {
    expect([boundedOffset(-1), boundedOffset(0), boundedOffset(1e9)]).toEqual([0, 0, 10_000]);
    expect([boundedListLimit(undefined, 24), boundedListLimit(1e9, 24)]).toEqual([24, 100]);
    expect(boundedInt(7, { max: 5, fallback: 1 })).toBe(5);
  });
});
