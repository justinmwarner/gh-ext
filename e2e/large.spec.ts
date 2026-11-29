/**
 * Pull requests of the size that used to come up empty.
 *
 * The rest of the browser suite reviews nineteen files. These review a few
 * hundred, generated, and served the two ways GitHub serves a pull request
 * that size: as one unified diff while it is under GitHub's limit, and past
 * it through the files endpoint — which answers in pages of a hundred and
 * sends each patch as bare hunks with no `diff --git` above them. Nothing
 * else in the suite had ever sent that second shape, and it was the one
 * every card on a large pull request came up empty for.
 */

import type { BrowserContext, Page } from '@playwright/test';
import { fileOrder } from '../ui/treeRows';
import { HEAD_SHA, PR } from './fixture';
import { expect, largePaths, reviewUrl, test } from './extension';

const VIEW = '.diff-view';

const diffFor = (page: Page, path: string) =>
  page.locator('diffs-container').filter({ has: page.locator(`[data-file-card="${path}"]`) });

const additionIn = (page: Page, path: string) =>
  diffFor(page, path).locator('[data-line-type="change-addition"]').first();

async function openReview(page: Page, extensionId: string): Promise<void> {
  await page.goto(reviewUrl(extensionId));
  await expect(page.locator('.shell')).toBeVisible();
  await expect(page.locator('[data-file-card]').first()).toBeVisible();
}

/**
 * Down to the last card.
 *
 * More than once, because the column is sized from estimates until cards are
 * measured, and the bottom moves as they are.
 */
async function toBottom(page: Page, last: string): Promise<void> {
  await expect(async () => {
    await page.evaluate((selector) => {
      const view = document.querySelector(selector);
      view?.scrollTo({ top: view.scrollHeight });
    }, VIEW);
    await expect(page.locator(`[data-file-card="${last}"]`)).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 20_000 });
}

const diffRequests = (urls: readonly string[]) =>
  urls.filter((url) => url === `/repos/${PR.owner}/${PR.repo}/pulls/${PR.number}`);

const filesRequests = (urls: readonly string[]) =>
  urls.filter((url) => url.startsWith(`/repos/${PR.owner}/${PR.repo}/pulls/${PR.number}/files`));

test('a pull request too large for a unified diff draws every file’s lines', async ({
  context,
  extensionId,
  api,
}) => {
  api.largePr = { files: 450, diff: 'files-api' };
  const order = fileOrder(largePaths(450));
  const first = order[0] ?? '';
  const last = order.at(-1) ?? '';

  const page = await context.newPage();
  await openReview(page, extensionId);

  await expect(page.getByText(/GitHub would not generate a unified diff/)).toBeVisible();
  // The card used to be a header over nothing: Pierre found no file in a
  // patch without a header, so there were no lines to draw.
  await expect(additionIn(page, first)).toBeVisible();
  await toBottom(page, last);
  await expect(additionIn(page, last)).toBeVisible();

  // Five pages, each asked for once.
  const pages = filesRequests(api.urls).map((url) => new URL(url, 'https://x').searchParams.get('page'));
  expect(pages.sort()).toEqual(['1', '2', '3', '4', '5']);
});

test('a few hundred files on the unified diff draw from the first to the last', async ({
  context,
  extensionId,
  api,
}) => {
  api.largePr = { files: 300, diff: 'unified' };
  const order = fileOrder(largePaths(300));
  const last = order.at(-1) ?? '';

  const page = await context.newPage();
  await openReview(page, extensionId);

  await expect(additionIn(page, order[0] ?? '')).toBeVisible();
  await toBottom(page, last);
  await expect(additionIn(page, last)).toBeVisible();
  expect(diffRequests(api.urls)).toHaveLength(1);
  expect(filesRequests(api.urls)).toHaveLength(0);
});

test('a folder of more than fifty files is ticked in two requests', async ({
  context,
  extensionId,
  api,
}) => {
  // `markFileAsViewed` takes one path. One document can carry it fifty times,
  // so the 57 files under one folder are two requests rather than 57.
  api.largePr = { files: 450, diff: 'unified' };
  const folder = largePaths(450).filter((path) => path.startsWith('pkg/mod0/'));
  expect(folder).toHaveLength(57);

  const page = await context.newPage();
  await openReview(page, extensionId);

  await page.locator('[data-path="pkg/mod0/"] [data-check]').click();
  await expect(page.locator('[data-path="pkg/mod0/"] [data-check]')).toHaveAttribute(
    'data-check',
    'checked',
  );

  const batches = api.operations.flatMap((operation, at) =>
    operation === 'MarkViewedBatch' ? [api.variables[at] ?? {}] : [],
  );
  expect(batches).toHaveLength(2);
  expect(api.operations).not.toContain('MarkViewed');
  const sent = batches.flatMap((variables) =>
    Object.entries(variables)
      .filter(([name]) => name !== 'pullRequestId')
      .map(([, path]) => String(path)),
  );
  expect(sent.sort()).toEqual([...folder].sort());
  expect([...api.viewedPaths].sort()).toEqual([...folder].sort());
});

/** What the worker has in session storage, by key. */
async function sessionKeys(context: BrowserContext): Promise<string[]> {
  const worker = context.serviceWorkers()[0];
  if (worker === undefined) throw new Error('the extension worker is not running');
  return worker.evaluate(async () => {
    const api = (globalThis as unknown as {
      chrome: { storage: { session: { get(keys: null): Promise<Record<string, unknown>> } } };
    }).chrome;
    return Object.keys(await api.storage.session.get(null));
  });
}

/** Let the short-lived slots run out, as a minute away from the tab would. */
async function expireLiveSlots(context: BrowserContext): Promise<void> {
  const worker = context.serviceWorkers()[0];
  if (worker === undefined) throw new Error('the extension worker is not running');
  await worker.evaluate(async () => {
    const api = (globalThis as unknown as {
      chrome: {
        storage: {
          session: {
            get(keys: null): Promise<Record<string, unknown>>;
            remove(keys: string[]): Promise<void>;
          };
        };
      };
    }).chrome;
    const live = ['pr:', 'threads:', 'commits:', 'checks:', 'truncated:', 'denied:'];
    const keys = Object.keys(await api.storage.session.get(null));
    await api.storage.session.remove(keys.filter((key) => live.some((p) => key.startsWith(p))));
  });
}

test('reopening a review on the same commit does not download its diff again', async ({
  context,
  extensionId,
  api,
}) => {
  api.largePr = { files: 300, diff: 'unified' };
  const first = fileOrder(largePaths(300))[0] ?? '';

  const page = await context.newPage();
  await openReview(page, extensionId);
  await expect(additionIn(page, first)).toBeVisible();

  // Compressed, in its own budgeted share of the area.
  const diffKey = `bulk:diff:${PR.owner}/${PR.repo}/${PR.number}@${HEAD_SHA}`;
  await expect.poll(() => sessionKeys(context)).toContain(diffKey);
  expect(await sessionKeys(context)).not.toContain(
    `diff:${PR.owner}/${PR.repo}/${PR.number}@${HEAD_SHA}`,
  );

  await page.close();
  await expireLiveSlots(context);

  const again = await context.newPage();
  await openReview(again, extensionId);
  await expect(additionIn(again, first)).toBeVisible();

  // Threads, viewed states and checks are read again; the diff is not.
  expect(api.operations.filter((operation) => operation === 'PullRequestReview')).toHaveLength(2);
  expect(diffRequests(api.urls)).toHaveLength(1);
});
