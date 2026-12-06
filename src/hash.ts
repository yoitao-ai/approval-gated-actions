import { createHash } from 'node:crypto';
import type { FieldDiff, ReadBackResult } from './types.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function serializeValue(value: unknown, seen: WeakSet<object>): string {
  if (value === null) {
    return 'null';
  }

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`Cannot canonically serialize non-finite number: ${String(value)}`);
      }
      // Normalize -0 to 0 to match JSON semantics deterministically
      return Object.is(value, -0) ? '0' : JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'undefined':
      return 'null';
    case 'bigint':
      throw new TypeError('Cannot canonically serialize bigint values.');
    case 'function':
    case 'symbol':
      throw new TypeError(`Cannot canonically serialize ${typeof value} values.`);
    case 'object': {
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
          throw new TypeError('Cannot canonically serialize an invalid Date.');
        }
        return JSON.stringify(value.toISOString());
      }

      if (seen.has(value)) {
        throw new TypeError('Cannot canonically serialize circular structures.');
      }
      seen.add(value);

      try {
        if (Array.isArray(value)) {
          const items = value.map((item) =>
            item === undefined ? 'null' : serializeValue(item, seen),
          );
          return `[${items.join(',')}]`;
        }

        const record = value as Record<string, unknown>;
        const keys = Object.keys(record)
          .filter((key) => record[key] !== undefined)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

        const entries = keys.map(
          (key) => `${JSON.stringify(key)}:${serializeValue(record[key], seen)}`,
        );
        return `{${entries.join(',')}}`;
      } finally {
        seen.delete(value);
      }
    }
    default:
      throw new TypeError(`Unsupported value type: ${typeof value}`);
  }
}

/**
 * Produces a deterministic canonical JSON string with lexicographically sorted object keys
 * at every nesting level.
 */
export function canonicalSerialize(value: unknown): string {
  return serializeValue(value, new WeakSet<object>());
}

/**
 * Computes a deterministic lowercase hex SHA-256 digest of a canonically serialized payload.
 */
export function computePayloadHash(payload: unknown): string {
  const canonical = canonicalSerialize(payload);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === undefined && right === undefined) {
    return true;
  }
  if (left === undefined || right === undefined) {
    return false;
  }
  return canonicalSerialize(left) === canonicalSerialize(right);
}

function collectDiffs(
  before: unknown,
  after: unknown,
  prefix: string,
  diffs: FieldDiff[],
): void {
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort(
      (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    );

    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      collectDiffs(before[key], after[key], path, diffs);
    }
    return;
  }

  if (isPlainObject(before) && after === undefined) {
    const keys = Object.keys(before).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (keys.length === 0 && prefix) {
      diffs.push({ path: prefix, before: deepClone(before), after: undefined });
      return;
    }
    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      collectDiffs(before[key], undefined, path, diffs);
    }
    return;
  }

  if (before === undefined && isPlainObject(after)) {
    const keys = Object.keys(after).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (keys.length === 0 && prefix) {
      diffs.push({ path: prefix, before: undefined, after: deepClone(after) });
      return;
    }
    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      collectDiffs(undefined, after[key], path, diffs);
    }
    return;
  }

  if (!valuesEqual(before, after)) {
    diffs.push({
      path: prefix,
      before: deepClone(before),
      after: deepClone(after),
    });
  }
}

/**
 * Computes a deterministic, field-level diff between optional `before` and `after` states.
 */
export function computeFieldDiffs(
  before?: Record<string, unknown>,
  after?: Record<string, unknown>,
): FieldDiff[] {
  if (!before && !after) {
    return [];
  }
  const diffs: FieldDiff[] = [];
  collectDiffs(before, after, '', diffs);
  return diffs;
}

function collectExpectedMismatches(
  expected: unknown,
  observed: unknown,
  prefix: string,
  mismatches: FieldDiff[],
): void {
  if (isPlainObject(expected)) {
    const keys = Object.keys(expected).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const observedObj = isPlainObject(observed) ? observed : undefined;

    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      const expectedChild = expected[key];
      const observedChild = observedObj ? observedObj[key] : undefined;
      collectExpectedMismatches(expectedChild, observedChild, path, mismatches);
    }
    return;
  }

  if (!valuesEqual(expected, observed)) {
    mismatches.push({
      path: prefix,
      before: deepClone(expected),
      after: deepClone(observed),
    });
  }
}

/**
 * Compares expected post-write state against the actual state read back from the target system.
 * In returned mismatches, `before` holds the expected value and `after` holds the observed value.
 */
export function verifyExpectedState(
  expected: Record<string, unknown>,
  observed: Record<string, unknown>,
  checkedAt: string,
): ReadBackResult {
  const mismatches: FieldDiff[] = [];
  collectExpectedMismatches(expected, observed, '', mismatches);

  if (mismatches.length === 0) {
    return {
      status: 'verified',
      observed: deepClone(observed),
      checkedAt,
    };
  }

  return {
    status: 'mismatch',
    mismatches,
    observed: deepClone(observed),
    checkedAt,
  };
}

export function deepClone<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== 'object') {
    return value;
  }
  return structuredClone(value);
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const prop = (value as Record<string, unknown>)[key];
    if (prop !== null && typeof prop === 'object' && !Object.isFrozen(prop)) {
      deepFreeze(prop);
    }
  }
  return value;
}
