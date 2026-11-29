/**
 * Marking many files viewed in one request.
 *
 * GitHub has no bulk form of `markFileAsViewed` — the input is one pull
 * request and one path, and that is all it takes. What GraphQL does have is
 * aliases: one mutation document may name the same field as many times as it
 * likes, each under its own alias with its own arguments, and the server runs
 * them one after another in the order they are written. So a folder of fifty
 * files is one round trip, not fifty. Ticking a folder used to send one request
 * per file, four at a time, and it read as exactly that on screen.
 *
 * Each alias succeeds or fails on its own. GitHub answers with `data` holding
 * every alias — the ones that landed carrying their payload, the ones that did
 * not carrying `null` — and an `errors` entry whose `path` is that alias. That
 * is why this is read alias by alias rather than as pass or fail: a refusal of
 * the seventh file says nothing about the other forty-nine, and rolling them
 * all back would untick files GitHub has in fact marked.
 *
 * The rule that a mutation must not opt into a partial response still holds,
 * and this is what keeping it looks like here. The danger it names is a null
 * payload read as success. Nothing below does that: an alias counts as landed
 * only when its own payload came back, and every other alias is a failure with
 * whatever reason GitHub gave for it.
 *
 * Pure: building the documents and reading the answers. The worker sends them.
 */

import type { DeniedField } from './graphql-errors';

/**
 * How many files go into one document.
 *
 * GitHub runs a document's mutations in series and gives the whole request a
 * time limit, so a document with no ceiling is a large folder that times out
 * halfway with nothing to say which half. Fifty keeps one request comfortably
 * inside that while still making a folder of a few hundred a handful of
 * requests rather than a few hundred.
 */
export const VIEWED_BATCH_SIZE = 50;

/** One document, and the paths it carries in alias order. */
export interface ViewedBatch {
  document: string;
  variables: Record<string, string>;
  /** `paths[i]` is the file behind alias `f{i}`. */
  paths: readonly string[];
}

/** What became of one batch, file by file. */
export interface ViewedBatchOutcome {
  done: string[];
  failed: { path: string; message: string }[];
}

const alias = (index: number): string => `f${index}`;

/**
 * The document for `count` files.
 *
 * The operation is named, as every document this extension sends is, so that
 * a request log reads as what it did. The paths travel as variables rather
 * than inside the document: a path is arbitrary text, and escaping it into a
 * GraphQL string literal is a parser's job, not this file's.
 *
 * The payload selection is the one `MARK_VIEWED` uses, introspected on
 * 2026-09-01 — `pullRequest` is the field both mutations return.
 */
export function viewedBatchDocument(count: number, viewed: boolean): string {
  const field = viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed';
  const name = viewed ? 'MarkViewedBatch' : 'UnmarkViewedBatch';
  const params = Array.from({ length: count }, (_, i) => `$p${i}: String!`).join(', ');
  const fields = Array.from(
    { length: count },
    (_, i) =>
      `  ${alias(i)}: ${field}(input: { pullRequestId: $pullRequestId, path: $p${i} }) {\n` +
      '    pullRequest { id }\n' +
      '  }',
  ).join('\n');
  return `mutation ${name}($pullRequestId: ID!, ${params}) {\n${fields}\n}`;
}

/**
 * Split a set of paths into documents of at most {@link VIEWED_BATCH_SIZE}.
 *
 * Duplicates are dropped: marking a file twice in one document costs a write
 * and would make the second alias's answer the only one anybody read.
 */
export function viewedBatches(
  pullRequestId: string,
  paths: readonly string[],
  viewed: boolean,
  size: number = VIEWED_BATCH_SIZE,
): ViewedBatch[] {
  const unique = [...new Set(paths)];
  const batches: ViewedBatch[] = [];
  for (let start = 0; start < unique.length; start += size) {
    const chunk = unique.slice(start, start + size);
    const variables: Record<string, string> = { pullRequestId };
    chunk.forEach((path, i) => {
      variables[`p${i}`] = path;
    });
    batches.push({
      document: viewedBatchDocument(chunk.length, viewed),
      variables,
      paths: chunk,
    });
  }
  return batches;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * Which files of one batch GitHub marked, and why the rest were not.
 *
 * `denied` is what the client collected for this request. An error is matched
 * to its alias by path — `f7`, or anything beneath it — and an alias that came
 * back null with no error of its own still counts as a failure, with a
 * sentence saying GitHub did not confirm it, because "no error" is not the
 * same as "done".
 */
export function readViewedBatch(
  batch: ViewedBatch,
  data: unknown,
  denied: readonly DeniedField[],
): ViewedBatchOutcome {
  const outcome: ViewedBatchOutcome = { done: [], failed: [] };
  const answers = isRecord(data) ? data : {};

  batch.paths.forEach((path, i) => {
    const key = alias(i);
    if (isRecord(answers[key])) {
      outcome.done.push(path);
      return;
    }
    const reason = denied.find(
      (entry) => entry.path === key || (entry.path?.startsWith(`${key}.`) ?? false),
    );
    outcome.failed.push({
      path,
      message: reason?.message ?? 'GitHub did not confirm the change.',
    });
  });

  return outcome;
}
