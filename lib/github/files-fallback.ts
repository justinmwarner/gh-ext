import type { ParsedDiffFile } from './diff';
import type { PatchStatus } from './types';

/**
 * A file from the REST files endpoint, used when GitHub refuses to generate the
 * unified diff for an oversized pull request.
 */
export interface FallbackDiffFile extends ParsedDiffFile {
  changeType: PatchStatus;
  /**
   * GitHub did not send a patch for this file — it does that for very large
   * files. The file is still listed so the reviewer can see it exists; `patch`
   * is empty.
   */
  patchOmitted: boolean;
}

export interface FallbackDiff {
  files: FallbackDiffFile[];
  /** GitHub's 3000-file cap was hit, so this list is incomplete. */
  truncated: boolean;
}

/** The maximum the files endpoint accepts. */
const PER_PAGE = 100;

/** GitHub returns at most 3000 files, however many pages you ask for. */
const MAX_FILES = 3000;

/** The page count that cap works out to. */
const MAX_PAGES = MAX_FILES / PER_PAGE;

/**
 * How many pages to have in flight at once once the page count is known.
 *
 * The pages are independent, so walking them one after another spent thirty
 * round trips of a 3000-file pull request in series — the slowest page load
 * this extension has, on the pull requests that most need to be fast. Four
 * rather than all of them, because a burst of thirty concurrent reads is the
 * shape GitHub's secondary rate limit exists to refuse.
 */
const PAGE_CONCURRENCY = 4;

const STATUS_TO_CHANGE_TYPE: Record<string, PatchStatus> = {
  added: 'ADDED',
  removed: 'DELETED',
  modified: 'MODIFIED',
  renamed: 'RENAMED',
  copied: 'COPIED',
  changed: 'CHANGED',
};

interface RestFile {
  filename: string;
  status: string;
  /** Absent on very large files. */
  patch?: string | null;
  /** Present only on renames and copies. */
  previous_filename?: string;
  additions?: number;
  deletions?: number;
}

const pageUrl = (owner: string, repo: string, number: number, page: number): string =>
  `https://api.github.com/repos/${owner}/${repo}/pulls/${number}/files` +
  `?per_page=${PER_PAGE}&page=${page}`;

/**
 * The last page number GitHub's `Link` header names, or null.
 *
 * GitHub sends `<…&page=31>; rel="last"` on every page but the last, which is
 * the one fact that lets the remaining pages be asked for together rather
 * than discovered one at a time. Null — no header, or one without `last` —
 * means a single page, or a server that does not say; the caller walks on
 * the short-page rule in that case, exactly as it always has.
 */
export function lastPageOf(link: string | null): number | null {
  if (link === null) return null;
  for (const part of link.split(',')) {
    if (!/rel="last"/.test(part)) continue;
    const url = /<([^>]+)>/.exec(part)?.[1];
    if (url === undefined) continue;
    const page = /[?&]page=(\d+)/.exec(url)?.[1];
    if (page !== undefined) return Number(page);
  }
  return null;
}

/**
 * Fetch a pull request's files through REST, paginating to GitHub's cap.
 *
 * `fetchImpl` is injected and is expected to already carry authorization — this
 * module does no auth of its own.
 */
export async function fetchFilesFallback(
  owner: string,
  repo: string,
  number: number,
  fetchImpl: typeof fetch,
): Promise<FallbackDiff> {
  const readPage = async (page: number): Promise<{ batch: RestFile[]; link: string | null }> => {
    const res = await fetchImpl(pageUrl(owner, repo, number, page), {
      headers: { accept: 'application/vnd.github+json' },
    });
    // Without this the JSON parse of an error body would either throw
    // something unreadable or yield an empty list that looks like a PR with no
    // files at all.
    if (!res.ok) throw new Error(`GitHub files request failed: ${res.status}`);
    return { batch: (await res.json()) as RestFile[], link: res.headers.get('link') };
  };

  const first = await readPage(1);
  const last = lastPageOf(first.link);

  let pages: RestFile[][];
  let truncated: boolean;

  if (last !== null && last > 1) {
    // The page count is known, so the rest go out together, a few at a time,
    // and are put back in page order however they arrive.
    const wanted = Math.min(last, MAX_PAGES);
    const rest: RestFile[][] = new Array<RestFile[]>(wanted - 1);
    let cursor = 2;
    const worker = async (): Promise<void> => {
      while (cursor <= wanted) {
        const page = cursor;
        cursor += 1;
        rest[page - 2] = (await readPage(page)).batch;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PAGE_CONCURRENCY, wanted - 1) }, () => worker()),
    );
    pages = [first.batch, ...rest];
    const final = rest[rest.length - 1] ?? [];
    truncated = last > MAX_PAGES || (wanted === MAX_PAGES && final.length >= PER_PAGE);
  } else {
    // No `Link` to go by: walk until a short page, as GitHub's own pagination
    // guide describes. A single-page pull request ends here on the first.
    pages = [first.batch];
    truncated = false;
    let batch = first.batch;
    for (let page = 2; batch.length >= PER_PAGE; page += 1) {
      if (page > MAX_PAGES) {
        truncated = true;
        break;
      }
      batch = (await readPage(page)).batch;
      pages.push(batch);
    }
  }

  return { files: pages.flat().map(toFallbackFile), truncated };
}

/**
 * The files endpoint's patch, given the header the unified diff would carry.
 *
 * GitHub sends this endpoint's `patch` as bare hunks — `@@ -1 +1 @@` and the
 * lines under it, with no `diff --git`, no `---` and no `+++`. Everything that
 * reads a patch here was written against the unified diff, where each file's
 * block starts with exactly those lines, and `ReviewFile.patch` promises them.
 * The one that matters most is Pierre: `parsePatchFiles` keys a file on its
 * header, and handed bare hunks it returns no file at all. Every card on an
 * oversized pull request — the only pull requests this path exists for — was
 * drawn as a header over nothing.
 *
 * So the header is written back. The paths come from the same response, which
 * is the only source that knows them, and they are written unquoted: Pierre's
 * name comes from the `---`/`+++` lines, which it reads to the end of the line,
 * so a path with a space in it survives where git would have quoted it.
 *
 * The mode is not something this endpoint reports. `100644` is written for an
 * added or deleted file because the line has to carry one to be read, and
 * nothing here renders it; what the line is *for* is saying which side exists,
 * which `changeSides` reads before it trusts `changeType`.
 */
export function fallbackPatch(file: RestFile): string {
  const path = file.filename;
  const oldPath = file.previous_filename ?? path;
  const added = file.status === 'added';
  const removed = file.status === 'removed';

  const header = [`diff --git a/${oldPath} b/${path}`];
  if (added) header.push('new file mode 100644');
  if (removed) header.push('deleted file mode 100644');
  if (file.status === 'renamed' && oldPath !== path) {
    // Pierre types a git patch as a rename from `similarity index` and nothing
    // else, and drops the old name from anything it has not typed as one —
    // which sends "expand" after the new path at the base commit, where it
    // does not exist. This endpoint does not report the similarity, and the
    // only thing read from the number is whether it is 100%: a rename with no
    // hunks is the pure one.
    const similarity = (file.patch ?? '') === '' ? 100 : 50;
    header.push(`similarity index ${similarity}%`, `rename from ${oldPath}`, `rename to ${path}`);
  }
  if (file.status === 'copied' && oldPath !== path) {
    header.push(`copy from ${oldPath}`, `copy to ${path}`);
  }

  const hunks = file.patch ?? '';
  if (hunks === '') return header.join('\n');

  header.push(added ? '--- /dev/null' : `--- a/${oldPath}`);
  header.push(removed ? '+++ /dev/null' : `+++ b/${path}`);
  return `${header.join('\n')}\n${hunks}`;
}

/**
 * A rename that changed no line, which GitHub sends without a patch.
 *
 * Not a withheld patch, and it must not be reported as one: "too large for the
 * files endpoint" on a file with no changes at all sends the reviewer to
 * GitHub to read nothing. Counts of zero are what separate it — GitHub still
 * counts the lines of a file whose patch it declined to send.
 */
const isPureRename = (file: RestFile): boolean =>
  file.status === 'renamed' &&
  (file.additions ?? 0) === 0 &&
  (file.deletions ?? 0) === 0 &&
  (file.patch === undefined || file.patch === null || file.patch === '');

function toFallbackFile(file: RestFile): FallbackDiffFile {
  const pureRename = isPureRename(file);
  const omitted = !pureRename && (file.patch === undefined || file.patch === null);
  return {
    path: file.filename,
    oldPath: file.previous_filename ?? file.filename,
    isRename: file.status === 'renamed',
    // The files endpoint carries no binary marker. An absent patch is reported
    // through patchOmitted instead of being guessed at here.
    isBinary: false,
    // Empty rather than a bare header when GitHub sent nothing: an omitted
    // patch is drawn from `patchOmitted`, and readers that test for "no patch"
    // test for the empty string.
    patch: omitted ? '' : fallbackPatch(file),
    patchOmitted: omitted,
    changeType: STATUS_TO_CHANGE_TYPE[file.status] ?? 'MODIFIED',
  };
}
