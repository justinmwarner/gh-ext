import { parsePatchFiles } from '@pierre/diffs';
import { describe, expect, it } from 'vitest';
import { fetchFilesFallback, lastPageOf } from './files-fallback';

interface RestFilePayload {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string | null;
  previous_filename?: string;
}

function recordingFetch(respond: (index: number) => Response) {
  const urls: string[] = [];
  const impl: typeof fetch = async (input) => {
    urls.push(typeof input === 'string' ? input : input.toString());
    return respond(urls.length - 1);
  };
  return { impl, urls };
}

function jsonPage(files: RestFilePayload[], link?: string): Response {
  return new Response(JSON.stringify(files), {
    status: 200,
    headers: link === undefined ? {} : { link },
  });
}

/** GitHub's `Link` header as the files endpoint sends it on a page that is not the last. */
const linkTo = (next: number, last: number): string =>
  `<https://api.github.com/repositories/1/pulls/7/files?per_page=100&page=${next}>; rel="next", ` +
  `<https://api.github.com/repositories/1/pulls/7/files?per_page=100&page=${last}>; rel="last"`;

function restFile(filename: string, extra: Partial<RestFilePayload> = {}): RestFilePayload {
  return {
    filename,
    status: 'modified',
    additions: 1,
    deletions: 1,
    changes: 2,
    patch: '@@ -1 +1 @@\n-a\n+b',
    ...extra,
  };
}

function manyFiles(count: number, offset = 0): RestFilePayload[] {
  return Array.from({ length: count }, (_, i) => restFile(`src/file-${offset + i}.ts`));
}

describe('fetchFilesFallback pagination', () => {
  it('requests 100 per page and stops on a short page', async () => {
    const fake = recordingFetch((i) => jsonPage(i === 0 ? manyFiles(100) : manyFiles(3, 100)));

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(fake.urls).toHaveLength(2);
    expect(fake.urls[0]).toBe(
      'https://api.github.com/repos/octo/repo/pulls/7/files?per_page=100&page=1',
    );
    expect(fake.urls[1]).toBe(
      'https://api.github.com/repos/octo/repo/pulls/7/files?per_page=100&page=2',
    );
    expect(result.files).toHaveLength(103);
    expect(result.truncated).toBe(false);
  });

  it('makes a single request when the first page is already short', async () => {
    const fake = recordingFetch(() => jsonPage(manyFiles(4)));

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(fake.urls).toHaveLength(1);
    expect(result.files).toHaveLength(4);
    expect(result.truncated).toBe(false);
  });

  it('stops at GitHub 3000-file cap and reports truncated', async () => {
    // Every page is full, so only the cap can end the loop. If it does not,
    // this test hangs rather than passing quietly.
    const fake = recordingFetch((i) => jsonPage(manyFiles(100, i * 100)));

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(result.files).toHaveLength(3000);
    expect(result.truncated).toBe(true);
    expect(fake.urls).toHaveLength(30);
  });

  it('asks for the remaining pages together once Link names the last one', async () => {
    // Thirty pages in series was the slowest load on the pull requests that
    // most need to be quick. With the count known, they need not wait on
    // each other — but they must still come back in page order.
    let inFlight = 0;
    let peak = 0;
    const urls: string[] = [];
    const impl: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      const page = Number(/[?&]page=(\d+)/.exec(url)?.[1]);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // Later pages answer sooner, so arrival order is the reverse of page order.
      await new Promise((resolve) => setTimeout(resolve, 20 - page));
      inFlight -= 1;
      return page === 1
        ? jsonPage(manyFiles(100), linkTo(2, 6))
        : jsonPage(manyFiles(page === 6 ? 7 : 100, (page - 1) * 100));
    };

    const result = await fetchFilesFallback('octo', 'repo', 7, impl);

    expect(urls).toHaveLength(6);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(result.files).toHaveLength(507);
    expect(result.files.map((file) => file.path).slice(99, 102)).toEqual([
      'src/file-99.ts',
      'src/file-100.ts',
      'src/file-101.ts',
    ]);
    expect(result.files.at(-1)?.path).toBe('src/file-506.ts');
    expect(result.truncated).toBe(false);
  });

  it('stops at thirty pages when Link names more, and says so', async () => {
    const fake = recordingFetch((i) =>
      i === 0 ? jsonPage(manyFiles(100), linkTo(2, 40)) : jsonPage(manyFiles(100, i * 100)),
    );

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(fake.urls).toHaveLength(30);
    expect(result.files).toHaveLength(3000);
    expect(result.truncated).toBe(true);
  });

  it('rejects rather than returning an empty file list when a page fails', async () => {
    const fake = recordingFetch(() => new Response('nope', { status: 500 }));

    await expect(fetchFilesFallback('octo', 'repo', 7, fake.impl)).rejects.toThrow('500');
  });
});

describe('fetchFilesFallback file mapping', () => {
  it('keeps files whose patch GitHub omitted, flagged rather than dropped', async () => {
    // GitHub omits `patch` on very large files. Dropping them is a file the
    // reviewer never sees, with nothing on screen to say so.
    const fake = recordingFetch(() =>
      jsonPage([
        restFile('src/small.ts'),
        restFile('src/huge.ts', { patch: undefined, additions: 40000, changes: 40000 }),
      ]),
    );

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(result.files).toHaveLength(2);
    expect(result.files[0]).toMatchObject({ path: 'src/small.ts', patchOmitted: false });
    expect(result.files[0]?.patch).toContain('@@ -1 +1 @@');
    expect(result.files[0]?.patch.startsWith('diff --git a/src/small.ts b/src/small.ts\n')).toBe(
      true,
    );
    expect(result.files[1]).toMatchObject({
      path: 'src/huge.ts',
      patchOmitted: true,
      patch: '',
    });
  });

  it('treats a null patch as omitted rather than as an empty diff', async () => {
    // JSON.stringify drops an undefined key, so the test above covers the
    // absent-key case. An explicit null must not render as a file with no
    // changes.
    const fake = recordingFetch(() => jsonPage([restFile('src/huge.ts', { patch: null })]));

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(result.files[0]).toMatchObject({ path: 'src/huge.ts', patchOmitted: true, patch: '' });
  });

  it.each([
    ['added', 'ADDED'],
    ['removed', 'DELETED'],
    ['modified', 'MODIFIED'],
    ['renamed', 'RENAMED'],
    ['copied', 'COPIED'],
    ['changed', 'CHANGED'],
  ])('maps REST status %s onto changeType %s', async (status, changeType) => {
    const fake = recordingFetch(() => jsonPage([restFile('src/a.ts', { status })]));

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(result.files[0]).toMatchObject({ path: 'src/a.ts', changeType });
  });

  it('reports both paths for a rename', async () => {
    const fake = recordingFetch(() =>
      jsonPage([
        restFile('src/new.ts', { status: 'renamed', previous_filename: 'src/old.ts' }),
      ]),
    );

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(result.files[0]).toMatchObject({
      path: 'src/new.ts',
      oldPath: 'src/old.ts',
      isRename: true,
      changeType: 'RENAMED',
    });
  });

  it('uses the same path for both sides when there is no rename', async () => {
    const fake = recordingFetch(() => jsonPage([restFile('src/a.ts')]));

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(result.files[0]).toMatchObject({
      path: 'src/a.ts',
      oldPath: 'src/a.ts',
      isRename: false,
      isBinary: false,
    });
  });

  it('falls back to MODIFIED for a status it does not know', async () => {
    const fake = recordingFetch(() => jsonPage([restFile('src/a.ts', { status: 'unchanged' })]));

    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(result.files[0]).toMatchObject({ changeType: 'MODIFIED' });
  });
});

describe('fetchFilesFallback patch headers', () => {
  /** What Pierre makes of a patch: the one reader that refuses a bare hunk. */
  const parsed = (patch: string) => parsePatchFiles(patch)[0]?.files[0];

  it('writes back the header the files endpoint leaves off, so the card has a diff', async () => {
    // GitHub sends this endpoint's patch as bare hunks. Pierre keys a file on
    // its header and returns nothing for a patch without one, which drew every
    // card of an oversized pull request as a header over nothing.
    expect(parsed('@@ -1 +1 @@\n-a\n+b')).toBeUndefined();

    const fake = recordingFetch(() => jsonPage([restFile('src/a b.ts')]));
    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    const diff = parsed(result.files[0]?.patch ?? '');
    expect(diff?.name).toBe('src/a b.ts');
    expect(diff?.hunks).toHaveLength(1);
    expect(diff?.additionLines.map((line) => line.trimEnd())).toEqual(['b']);
    expect(diff?.deletionLines.map((line) => line.trimEnd())).toEqual(['a']);
  });

  it('marks an added file as new and reads no base side', async () => {
    const fake = recordingFetch(() =>
      jsonPage([restFile('src/new.ts', { status: 'added', patch: '@@ -0,0 +1 @@\n+b' })]),
    );
    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    const patch = result.files[0]?.patch ?? '';
    expect(patch).toMatch(/^new file mode /m);
    expect(patch).toContain('--- /dev/null\n+++ b/src/new.ts');
    expect(parsed(patch)).toMatchObject({ name: 'src/new.ts', type: 'new' });
  });

  it('marks a removed file as deleted and keeps its name', async () => {
    const fake = recordingFetch(() =>
      jsonPage([restFile('src/old.ts', { status: 'removed', patch: '@@ -1 +0,0 @@\n-a' })]),
    );
    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    const patch = result.files[0]?.patch ?? '';
    expect(patch).toMatch(/^deleted file mode /m);
    expect(parsed(patch)).toMatchObject({ name: 'src/old.ts', type: 'deleted' });
  });

  it('names both sides of a rename that changed lines', async () => {
    const fake = recordingFetch(() =>
      jsonPage([restFile('src/new.ts', { status: 'renamed', previous_filename: 'src/old.ts' })]),
    );
    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    // `prevName` is what `blobLoader` reads the base side at. Without it an
    // expander on a renamed file asks for the new path at the base commit.
    expect(parsed(result.files[0]?.patch ?? '')).toMatchObject({
      name: 'src/new.ts',
      prevName: 'src/old.ts',
      type: 'rename-changed',
    });
  });

  it('tells a rename that changed nothing from a patch GitHub withheld', async () => {
    // Both arrive without a patch. Only the counts separate them, and
    // "too large to include" on a file with no changes sends the reviewer to
    // GitHub to read nothing.
    const fake = recordingFetch(() =>
      jsonPage([
        restFile('src/moved.ts', {
          status: 'renamed',
          previous_filename: 'src/was.ts',
          patch: undefined,
          additions: 0,
          deletions: 0,
          changes: 0,
        }),
      ]),
    );
    const result = await fetchFilesFallback('octo', 'repo', 7, fake.impl);

    expect(result.files[0]).toMatchObject({ patchOmitted: false, isRename: true });
    expect(result.files[0]?.patch).toBe(
      'diff --git a/src/was.ts b/src/moved.ts\nsimilarity index 100%\n' +
        'rename from src/was.ts\nrename to src/moved.ts',
    );
  });
});

describe('lastPageOf', () => {
  it('reads the last page out of a Link header', () => {
    expect(lastPageOf(linkTo(2, 31))).toBe(31);
  });

  it('is null without a header, or without a last relation', () => {
    expect(lastPageOf(null)).toBeNull();
    expect(
      lastPageOf('<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=1>; rel="first"'),
    ).toBeNull();
  });

  it('does not mistake per_page for page', () => {
    expect(lastPageOf('<https://api.github.com/x?per_page=100&page=4>; rel="last"')).toBe(4);
    expect(lastPageOf('<https://api.github.com/x?page=4&per_page=100>; rel="last"')).toBe(4);
  });
});
