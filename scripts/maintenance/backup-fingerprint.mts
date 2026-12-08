import { createHash } from 'node:crypto';

import { MAX_RELATIONS_PER_SCHEMA } from './backup-manifest.mjs';

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface RowsFingerprint {
  readonly rowCount: number;
  readonly sha256: string;
  readonly firstPrimaryKey: readonly JsonValue[] | null;
  readonly lastPrimaryKey: readonly JsonValue[] | null;
}

const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_JSON_DEPTH = 64;

/**
 * Fingerprints an already ordered row stream without retaining the full dataset.
 * The caller must order rows by the manifest primary-key columns using database
 * ordering semantics before passing them to this helper.
 */
export async function fingerprintOrderedRows(
  rows: AsyncIterable<unknown>,
  primaryKeyColumns: readonly string[]
): Promise<RowsFingerprint> {
  if (!isAsyncIterable(rows)) {
    throw new Error('Backup rows must be an AsyncIterable');
  }
  assertDenseArray(primaryKeyColumns);
  if (primaryKeyColumns.length === 0) {
    throw new Error('Primary-key columns must be a non-empty array');
  }
  if (primaryKeyColumns.length > MAX_RELATIONS_PER_SCHEMA) {
    throw new Error('Primary-key column list exceeds the manifest safety cap');
  }
  for (const column of primaryKeyColumns) {
    if (typeof column !== 'string' || !IDENTIFIER_PATTERN.test(column)) {
      throw new Error('Primary-key columns must be lowercase SQL identifiers');
    }
  }
  if (new Set(primaryKeyColumns).size !== primaryKeyColumns.length) {
    throw new Error('Primary-key columns contain a duplicate');
  }

  const hash = createHash('sha256');
  hash.update('INSIGHT-ORDERED-ROWS-V1\n', 'utf8');
  hash.update(canonicalJson(primaryKeyColumns), 'utf8');
  hash.update('\n', 'utf8');

  let rowCount = 0;
  let firstPrimaryKey: readonly JsonValue[] | null = null;
  let lastPrimaryKey: readonly JsonValue[] | null = null;
  let previousPrimaryKeyJson: string | null = null;

  for await (const value of rows) {
    const rowJson = canonicalJson(value);
    const record = asRowRecord(value);
    const primaryKey = primaryKeyColumns.map((column) => {
      const descriptor = Object.getOwnPropertyDescriptor(record, column);
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
        throw new Error('A row is missing a primary-key column');
      }
      if (descriptor.value === null) {
        throw new Error('A row contains a null primary-key value');
      }
      return descriptor.value as JsonValue;
    });
    const primaryKeyJson = canonicalJson(primaryKey);
    if (primaryKeyJson === previousPrimaryKeyJson) {
      throw new Error('Ordered backup stream contains an adjacent duplicate primary key');
    }
    previousPrimaryKeyJson = primaryKeyJson;

    const boundary = deepFreezeJson(JSON.parse(primaryKeyJson) as JsonValue[]);
    if (firstPrimaryKey === null) {
      firstPrimaryKey = boundary;
    }
    lastPrimaryKey = boundary;

    if (rowCount === Number.MAX_SAFE_INTEGER) {
      throw new Error('Backup row count exceeds the safe integer range');
    }
    rowCount += 1;
    hash.update(rowJson, 'utf8');
    hash.update('\n', 'utf8');
  }

  return Object.freeze({
    rowCount,
    sha256: hash.digest('hex'),
    firstPrimaryKey,
    lastPrimaryKey,
  });
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    Symbol.asyncIterator in value &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

function assertDenseArray(value: unknown): asserts value is readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error('Primary-key columns must be an array');
  }
  const ownNames = Object.getOwnPropertyNames(value);
  if (Object.getOwnPropertySymbols(value).length !== 0 || ownNames.length !== value.length + 1) {
    throw new Error('Primary-key columns must not contain holes or extra properties');
  }
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw new Error('Primary-key columns must contain only enumerable data values');
    }
  }
}

function asRowRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Every backup row must be a plain JSON object');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('Every backup row must be a plain JSON object');
  }
  return value as Record<string, unknown>;
}

function canonicalJson(value: unknown, ancestors = new Set<object>(), depth = 0): string {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error('Backup row exceeds the maximum JSON nesting depth');
  }
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Backup rows may contain only finite JSON numbers');
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value !== 'object') {
    throw new Error('Backup rows must contain only JSON-safe values');
  }
  if (ancestors.has(value)) {
    throw new Error('Backup rows may not contain cyclic values');
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const ownNames = Object.getOwnPropertyNames(value);
      const ownSymbols = Object.getOwnPropertySymbols(value);
      if (ownSymbols.length !== 0 || ownNames.length !== value.length + 1) {
        throw new Error('Backup row arrays must not contain extra or hidden properties');
      }
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
          throw new Error('Backup row arrays must not contain holes or accessors');
        }
        items.push(canonicalJson(descriptor.value, ancestors, depth + 1));
      }
      return '[' + items.join(',') + ']';
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('Backup rows must contain only plain JSON objects');
    }
    if (Object.getOwnPropertySymbols(value).length !== 0) {
      throw new Error('Backup row objects must not contain symbol properties');
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Object.keys(descriptors).sort();
    const entries = keys.map((key) => {
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !('value' in descriptor)) {
        throw new Error('Backup row objects must not contain hidden properties or accessors');
      }
      return JSON.stringify(key) + ':' + canonicalJson(descriptor.value, ancestors, depth + 1);
    });
    return '{' + entries.join(',') + '}';
  } finally {
    ancestors.delete(value);
  }
}

function deepFreezeJson<T extends JsonValue>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) {
      deepFreezeJson(child);
    }
    Object.freeze(value);
  }
  return value;
}
