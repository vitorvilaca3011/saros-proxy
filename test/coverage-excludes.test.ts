/**
 * coverage-excludes.test.ts — Coverage excludes must point at real source files.
 *
 * vitest.config.ts is read as text because a dead entry silently shrinks the
 * coverage denominator: the path is no longer measured, so its absence never
 * shows up as a failure. Every literal src path in coverage.exclude, file or
 * directory, has to exist on disk.
 *
 * Run: npx vitest run test/coverage-excludes.test.ts
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CONFIG_PATH = resolve(process.cwd(), 'vitest.config.ts');

/**
 * Returns the paths from the coverage.exclude array that name concrete src
 * entries, file or directory. Globs (for example src/**\/*.test.ts) cannot be
 * checked with existsSync, so they are ignored.
 */
function concreteSourceExcludes(config: string): string[] {
  return [...coverageExcludeBody(config).matchAll(/['"]([^'"]+)['"]/g)]
    .map((match) => match[1])
    .filter((entry) => entry.startsWith('src/') && !/[*?[\]{}]/.test(entry));
}

function coverageExcludeBody(rawConfig: string): string {
  const config = stripComments(rawConfig);
  const coverageStart = config.indexOf('coverage:');
  if (coverageStart === -1) {
    throw new Error('vitest.config.ts has no coverage block');
  }
  const excludeStart = config.indexOf('exclude:', coverageStart);
  if (excludeStart === -1) {
    throw new Error('vitest.config.ts has no coverage.exclude');
  }
  const rest = config.slice(excludeStart + 'exclude:'.length);
  const offset = rest.search(/\S/);
  if (offset === -1 || rest[offset] !== '[') {
    throw new Error('vitest.config.ts coverage.exclude is not an array literal');
  }
  const open = excludeStart + 'exclude:'.length + offset;
  return config.slice(open + 1, closingBracket(config, open));
}

/**
 * Removes line and block comments while preserving string literals: a quoted
 * path or an apostrophe in prose must never look like array syntax.
 */
function stripComments(code: string): string {
  let stripped = '';
  let quote: string | null = null;

  for (let i = 0; i < code.length; i++) {
    const char = code[i];
    const next = code[i + 1];

    if (quote !== null) {
      stripped += char;
      if (char === '\\') {
        stripped += next ?? '';
        i++;
      } else if (char === quote) {
        quote = null;
      }
    } else if (char === "'" || char === '"' || char === '`') {
      quote = char;
      stripped += char;
    } else if (char === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      i--;
      stripped += ' ';
    } else if (char === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end === -1) {
        throw new Error('vitest.config.ts has an unterminated block comment');
      }
      i = end + 1;
      stripped += ' ';
    } else {
      stripped += char;
    }
  }

  return stripped;
}

function closingBracket(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;

  for (let i = open; i < text.length; i++) {
    const char = text[i];
    if (quote !== null) {
      if (char === '\\') i++;
      else if (char === quote) quote = null;
    } else if (char === "'" || char === '"' || char === '`') {
      quote = char;
    } else if (char === '[') {
      depth++;
    } else if (char === ']' && --depth === 0) {
      return i;
    }
  }

  throw new Error('vitest.config.ts coverage.exclude array is not terminated');
}

describe('vitest.config.ts coverage excludes', () => {
  const config = readFileSync(CONFIG_PATH, 'utf-8');

  it('ignores glob patterns and keeps concrete src files', () => {
    const sample = [
      'coverage: {',
      '  include: ["src/**/*.ts"],',
      '  exclude: [',
      "    'src/**/*.test.ts',",
      "    'src/index.ts',",
      '  ],',
      '},',
    ].join('\n');

    expect(concreteSourceExcludes(sample)).toEqual(['src/index.ts']);
  });

  it('throws when coverage.exclude is not an inline array', () => {
    const sample = [
      'const SHARED_EXCLUDES = ["src/index.ts"];',
      'coverage: {',
      '  exclude: SHARED_EXCLUDES,',
      '},',
      'test: {',
      '  exclude: ["src/**/*.test.ts"],',
      '},',
    ].join('\n');

    expect(() => concreteSourceExcludes(sample)).toThrow(
      'vitest.config.ts coverage.exclude is not an array literal',
    );
  });

  it('ignores quoted paths inside comments', () => {
    const sample = [
      'coverage: {',
      '  exclude: [',
      "    // 'src/gone.ts' used to be excluded here",
      "    /* 'src/ghost-dir' too */",
      "    'src/index.ts',",
      '  ],',
      '},',
    ].join('\n');

    expect(concreteSourceExcludes(sample)).toEqual(['src/index.ts']);
  });

  it('keeps entries after comments containing apostrophes', () => {
    const sample = [
      'coverage: {',
      '  exclude: [',
      "    // don't skip the next entry",
      "    'src/index.ts',",
      "    /* isn't a glob */",
      "    'src/legacy-dir',",
      '  ],',
      '},',
    ].join('\n');

    expect(concreteSourceExcludes(sample)).toEqual([
      'src/index.ts',
      'src/legacy-dir',
    ]);
  });

  it('checks concrete directories and skips globs', () => {
    const sample = [
      'coverage: {',
      '  exclude: [',
      "    'src/**/*.test.ts',",
      "    'src/legacy-dir',",
      '  ],',
      '},',
    ].join('\n');

    expect(concreteSourceExcludes(sample)).toEqual(['src/legacy-dir']);
  });

  it('lists only source paths that exist in the working tree', () => {
    const entries = concreteSourceExcludes(config);
    expect(entries).not.toEqual([]);

    const missing = entries.filter(
      (entry) => !existsSync(resolve(process.cwd(), entry)),
    );

    expect(missing).toEqual([]);
  });
});
