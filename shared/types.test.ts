import { describe, expect, test } from 'bun:test';
import { changedFileKey, parseChangedFileKey } from './types.ts';

describe('changed file keys', () => {
  test('keeps the phase separate from the path', () => {
    expect(changedFileKey({ path: 'sub/a.txt', phase: 'committed' })).toBe('committed:sub/a.txt');
    expect(changedFileKey({ path: 'a.txt' })).toBe('a.txt');
  });

  test('reads a key back', () => {
    expect(parseChangedFileKey('uncommitted:sub/a.txt')).toEqual({ phase: 'uncommitted', path: 'sub/a.txt' });
    expect(parseChangedFileKey('src/committed:x.ts')).toEqual({ path: 'src/committed:x.ts' });
  });
});
