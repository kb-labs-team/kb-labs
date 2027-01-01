import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../src/core/tools/canonical-json.js';

describe('canonicalJson', () => {
  it('serializes primitives and null using JSON semantics', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(42)).toBe('42');
    expect(canonicalJson('hi')).toBe('"hi"');
  });

  it('sorts object keys recursively while preserving array order', () => {
    const left = { z: 1, a: { d: 4, b: [2, { y: 9, x: 8 }] } };
    const right = { a: { b: [2, { x: 8, y: 9 }], d: 4 }, z: 1 };

    expect(canonicalJson(left)).toBe(canonicalJson(right));
    expect(canonicalJson(left)).toBe('{"a":{"b":[2,{"x":8,"y":9}],"d":4},"z":1}');
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it('handles empty objects and arrays', () => {
    expect(canonicalJson({})).toBe('{}');
    expect(canonicalJson([])).toBe('[]');
  });
});
