/**
 * coverage-excludes.test.ts — Coverage excludes must point at real source files.
 *
 * vitest.config.ts is read as text because a dead entry silently shrinks the
 * coverage denominator: the file is no longer measured, so its absence never
 * shows up as a failure. Every literal src file listed in coverage.exclude has
 * to exist on disk.
 *
 * Run: npx vitest run test/coverage-excludes.test.ts
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CONFIG_PATH = resolve(process.cwd(), 'vitest.config.ts');

/**
 * Returns the paths from the coverage.exclude array that name concrete src
 * files. Globs (for example src/**\/*.test.ts) are not something we can check
 * with existsSync, so they are ignored.
 */
function concreteSourceExcludes(config: string): string[] {
  return [...coverageExcludeBody(config).matchAll(/['"]([^'"]+)['"]/g)]
    .map((match) => match[1])
    .filter(
      (entry) =>
        entry.startsWith('src/') &&
        entry.endsWith('.ts') &&
        !/[*?[\]{}]/.test(entry),
    );
}

function coverageExcludeBody(config: string): string {
  const coverageStart = config.indexOf('coverage:');
  if (coverageStart === -1) {
    throw new Error('vitest.config.ts has no coverage block');
  }
  const excludeStart = config.indexOf('exclude:', coverageStart);
  if (excludeStart === -1) {
    throw new Error('vitest.config.ts has no coverage.exclude');
  }
  const open = config.indexOf('[', excludeStart);
  if (open === -1) {
    throw new Error('vitest.config.ts coverage.exclude is not an array literal');
  }
  return config.slice(open + 1, closingBracket(config, open));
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

  it('lists only source files that exist in the working tree', () => {
    const missing = concreteSourceExcludes(config).filter(
      (entry) => !existsSync(resolve(process.cwd(), entry)),
    );

    expect(missing).toEqual([]);
  });
});
