import { describe, expect, it } from 'vitest';
import { normalizeErrors } from './graphql-errors';
import { MARK_VIEWED } from './mutations';
import {
  VIEWED_BATCH_SIZE,
  readViewedBatch,
  viewedBatchDocument,
  viewedBatches,
} from './viewed-batch';

describe('viewedBatchDocument', () => {
  it('names the field once per file, each under its own alias and variable', () => {
    const document = viewedBatchDocument(3, true);

    expect(document.startsWith('mutation MarkViewedBatch($pullRequestId: ID!, ')).toBe(true);
    expect(document).toContain('$p0: String!, $p1: String!, $p2: String!');
    expect(document.match(/markFileAsViewed\(/g)).toHaveLength(3);
    expect(document).toContain(
      'f2: markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $p2 })',
    );
  });

  it('takes the mark back with the other mutation', () => {
    const document = viewedBatchDocument(2, false);

    expect(document.startsWith('mutation UnmarkViewedBatch(')).toBe(true);
    expect(document.match(/unmarkFileAsViewed\(/g)).toHaveLength(2);
    expect(document).not.toMatch(/\bmarkFileAsViewed\(/);
  });

  it('selects what the one-file document selects', () => {
    // MARK_VIEWED's payload field was introspected against the live schema.
    // The batch is the same field many times, so it must ask for the same.
    expect(MARK_VIEWED).toContain('pullRequest { id }');
    expect(viewedBatchDocument(1, true)).toContain('pullRequest { id }');
  });
});

describe('viewedBatches', () => {
  it(`puts at most ${VIEWED_BATCH_SIZE} files in a document`, () => {
    const paths = Array.from({ length: 120 }, (_, i) => `src/${i}.ts`);

    const batches = viewedBatches('PR_1', paths, true);

    expect(batches.map((batch) => batch.paths.length)).toEqual([50, 50, 20]);
    expect(batches.flatMap((batch) => batch.paths)).toEqual(paths);
    // Each document numbers its own variables from zero.
    expect(batches[2]?.variables).toMatchObject({ pullRequestId: 'PR_1', p0: 'src/100.ts' });
    expect(batches[2]?.variables['p20']).toBeUndefined();
  });

  it('carries the paths as variables, never inside the document', () => {
    const [batch] = viewedBatches('PR_1', ['a "quoted" \\ path.ts'], true);

    expect(batch?.document).not.toContain('quoted');
    expect(batch?.variables['p0']).toBe('a "quoted" \\ path.ts');
  });

  it('sends a file once however often it was asked for', () => {
    const batches = viewedBatches('PR_1', ['a.ts', 'b.ts', 'a.ts'], true);

    expect(batches).toHaveLength(1);
    expect(batches[0]?.paths).toEqual(['a.ts', 'b.ts']);
  });

  it('sends nothing for nothing', () => {
    expect(viewedBatches('PR_1', [], true)).toEqual([]);
  });
});

describe('readViewedBatch', () => {
  const [batch] = viewedBatches('PR_1', ['a.ts', 'b.ts', 'c.ts'], true);
  if (batch === undefined) throw new Error('no batch');

  it('counts every alias that came back with its payload as done', () => {
    const data = {
      f0: { pullRequest: { id: 'PR_1' } },
      f1: { pullRequest: { id: 'PR_1' } },
      f2: { pullRequest: { id: 'PR_1' } },
    };

    expect(readViewedBatch(batch, data, [])).toEqual({
      done: ['a.ts', 'b.ts', 'c.ts'],
      failed: [],
    });
  });

  it('fails only the file GitHub refused, with GitHub’s own reason', () => {
    // The shape GitHub answers a partly refused document with: every alias in
    // `data`, the refused one null, and an error whose path is that alias.
    const denied = normalizeErrors([
      { type: 'NOT_FOUND', path: ['f1'], message: 'Could not resolve to a path.' },
    ]);
    const data = { f0: { pullRequest: { id: 'PR_1' } }, f1: null, f2: { pullRequest: { id: 'PR_1' } } };

    expect(readViewedBatch(batch, data, denied)).toEqual({
      done: ['a.ts', 'c.ts'],
      failed: [{ path: 'b.ts', message: 'Could not resolve to a path.' }],
    });
  });

  it('does not read a null alias with no error as done', () => {
    // The rule mutations keep everywhere else: a null payload has not
    // happened, whether or not anything said why.
    const data = { f0: { pullRequest: { id: 'PR_1' } }, f1: null };

    const outcome = readViewedBatch(batch, data, []);

    expect(outcome.done).toEqual(['a.ts']);
    expect(outcome.failed.map((entry) => entry.path)).toEqual(['b.ts', 'c.ts']);
    expect(outcome.failed[0]?.message).toBe('GitHub did not confirm the change.');
  });

  it('matches an error raised beneath an alias to that alias', () => {
    const denied = normalizeErrors([
      { type: 'FORBIDDEN', path: ['f2', 'pullRequest'], message: 'Not allowed.' },
    ]);
    const data = { f0: {}, f1: {}, f2: null };

    expect(readViewedBatch(batch, data, denied).failed).toEqual([
      { path: 'c.ts', message: 'Not allowed.' },
    ]);
  });

  it('fails everything when there is no data to read', () => {
    expect(readViewedBatch(batch, null, []).failed).toHaveLength(3);
  });
});
