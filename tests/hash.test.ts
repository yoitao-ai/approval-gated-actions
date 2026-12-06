import { describe, expect, it } from 'vitest';
import {
  canonicalSerialize,
  computeFieldDiffs,
  computePayloadHash,
  verifyExpectedState,
} from '../src/index.js';

describe('canonicalSerialize & computePayloadHash', () => {
  it('produces identical canonical JSON and SHA-256 hash regardless of nested key order', () => {
    const payloadA = {
      merchant: 'Northwind Supply',
      metadata: { source: 'cycle-count', batch: 7 },
      updates: {
        'SKU-1002': { warehouse: 'WEST-01', quantity: 25 },
        'SKU-1001': { quantity: 50, warehouse: 'WEST-01' },
      },
    };

    const payloadB = {
      updates: {
        'SKU-1001': { warehouse: 'WEST-01', quantity: 50 },
        'SKU-1002': { quantity: 25, warehouse: 'WEST-01' },
      },
      merchant: 'Northwind Supply',
      metadata: { batch: 7, source: 'cycle-count' },
    };

    expect(canonicalSerialize(payloadA)).toBe(canonicalSerialize(payloadB));
    expect(computePayloadHash(payloadA)).toBe(computePayloadHash(payloadB));
    expect(computePayloadHash(payloadA)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('produces different hashes when nested values or array order change', () => {
    const first = { items: ['SKU-1001', 'SKU-1002'], quantity: 10 };
    const swappedArray = { items: ['SKU-1002', 'SKU-1001'], quantity: 10 };
    const alteredQty = { items: ['SKU-1001', 'SKU-1002'], quantity: 11 };

    expect(computePayloadHash(first)).not.toBe(computePayloadHash(swappedArray));
    expect(computePayloadHash(first)).not.toBe(computePayloadHash(alteredQty));
  });

  it('omits undefined object keys and normalizes Date and -0 deterministically', () => {
    const date = new Date('2026-12-06T00:00:00.000Z');
    const left = { a: 1, b: undefined, count: -0, createdAt: date };
    const right = { a: 1, count: 0, createdAt: '2026-12-06T00:00:00.000Z' };

    expect(canonicalSerialize(left)).toBe(canonicalSerialize(right));
    expect(computePayloadHash(left)).toBe(computePayloadHash(right));
  });

  it('rejects non-finite numbers and circular references', () => {
    expect(() => canonicalSerialize({ value: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalSerialize({ value: Number.POSITIVE_INFINITY })).toThrow(TypeError);

    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    expect(() => canonicalSerialize(circular)).toThrow(TypeError);
  });
});

describe('computeFieldDiffs & verifyExpectedState', () => {
  it('computes deterministic nested field diffs sorted by path', () => {
    const before = {
      'SKU-1002': { quantity: 18, warehouse: 'WEST-01' },
      'SKU-1001': { quantity: 42, warehouse: 'WEST-01' },
    };
    const after = {
      'SKU-1001': { quantity: 50, warehouse: 'WEST-01' },
      'SKU-1002': { quantity: 18, warehouse: 'WEST-01' },
      'SKU-1003': { quantity: 10, warehouse: 'EAST-02' },
    };

    const diffs = computeFieldDiffs(before, after);
    expect(diffs).toEqual([
      { path: 'SKU-1001.quantity', before: 42, after: 50 },
      { path: 'SKU-1003.quantity', before: undefined, after: 10 },
      { path: 'SKU-1003.warehouse', before: undefined, after: 'EAST-02' },
    ]);
  });

  it('returns verified when observed target state matches expected fields even with extra metadata', () => {
    const result = verifyExpectedState(
      { 'SKU-1001': { quantity: 50 } },
      { 'SKU-1001': { quantity: 50, warehouse: 'WEST-01', revision: 9 } },
      '2026-12-06T05:00:00.000Z',
    );

    expect(result.status).toBe('verified');
    expect(result.mismatches).toBeUndefined();
    expect(result.checkedAt).toBe('2026-12-06T05:00:00.000Z');
  });

  it('returns mismatch with exact field paths when observed state drifts', () => {
    const result = verifyExpectedState(
      {
        'SKU-1001': { quantity: 50, warehouse: 'WEST-01' },
        'SKU-1003': { quantity: 85, warehouse: 'EAST-02' },
      },
      {
        'SKU-1001': { quantity: 50, warehouse: 'WEST-01' },
        'SKU-1003': { quantity: 81, warehouse: 'EAST-02' },
      },
      '2026-12-06T05:00:00.000Z',
    );

    expect(result.status).toBe('mismatch');
    expect(result.mismatches).toEqual([
      { path: 'SKU-1003.quantity', before: 85, after: 81 },
    ]);
  });
});
