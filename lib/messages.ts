/**
 * The typed protocol spoken between the background service worker and every
 * page that talks to it: the GitHub content script, the review page, and the
 * options page.
 *
 * This module is pure. It names no `chrome.*`/`browser.*` API — the transport
 * lives in `entrypoints/`, and both ends import their types from here so a
 * change to a request shape breaks the sender and the handler together.
 *
 * Everything below crosses `runtime.sendMessage`, which Chrome serializes as
 * JSON. So no `Date`, no `Map`, no `undefined` used as a meaningful value:
 * instants are epoch milliseconds and absence is `null`.
 */

import type { PrSummary } from './dashboard/buckets';
import type { DiscoveredRepo } from './dashboard/repos';
import type { Shortfall } from './dashboard/summary';
import type { BinaryBlobResult } from './github/binary-blobs';
import type { BlobResult } from './github/blobs';
import type { ParsedDiffFile } from './github/diff';
import type { Diagnosis } from './github/diagnosis';
import type { DeniedField } from './github/graphql-errors';
import type { FallbackDiffFile } from './github/files-fallback';
import type { ViewerTeams } from './github/teams';
import type { PrCommit, ReviewThread } from './github/types';
import type { Warning } from './log';
import type { OpenReason } from './review/openTarget';

export type { OpenReason };
/** Re-exported so the UI reads the whole failure shape from one module. */
export type { Diagnosis };

/** A pull request's coordinates. The unit of work for the whole protocol. */
export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * `repository.pullRequest` as PULL_REQUEST_QUERY returns it.
 *
 * Only the fields the plumbing itself reads are named. The query selects a good
 * deal more; the index signature says so honestly rather than pretending this
 * is the complete shape, and the review UI narrows what it needs.
 */
export interface PullRequestNode {
  id: string;
  number: number;
  title: string;
  /** The head commit SHA. Half of every cache key. */
  headRefOid: string;
  [extra: string]: unknown;
}

/**
 * `commits.nodes[0].commit.statusCheckRollup`. Null when the head commit has no
 * checks at all — which is different from checks that are still pending.
 */
export interface CheckRollup {
  state: string;
  [extra: string]: unknown;
}

/**
 * Where the file list came from. GitHub refuses to generate a unified diff for
 * very large pull requests, and the fallback carries strictly less information
 * (see `lib/github/files-fallback.ts`), so the consumer has to know which it
 * got rather than guess.
 */
export type DiffPayload =
  | { source: 'unified'; files: ParsedDiffFile[]; truncated: false }
  | { source: 'files-api'; files: FallbackDiffFile[]; truncated: boolean };

/**
 * Which of the payload's paginated lists stopped short.
 *
 * `files` and `reviewThreads` are followed to the end of their cursors, but not
 * past a hard page cap — a connection that keeps promising more must not be
 * able to spin the worker. When the cap engages the list really is incomplete,
 * and the reviewer has to be told: the difference between "this pull request
 * has no more comments" and "we dropped them" is not one they can infer.
 *
 * Both false on a normal pull request, which is the overwhelming majority.
 */
export interface PrTruncation {
  files: boolean;
  threads: boolean;
  /**
   * True when the commit list is short of what GitHub says exists.
   *
   * Two ways it gets there, and only one of them is the page cap above.
   * `PullRequest.commits` stops at **250 nodes and then reports
   * `hasNextPage: false`** (see `lib/github/commits.ts`), so a pull request
   * with more than that hands back a complete-looking list that is missing
   * hundreds of commits. It is also true when the lookup failed outright: the
   * fact the reviewer needs — "the commits you can pick from are not all of
   * them" — is the same either way.
   */
  commits: boolean;
}

/** Everything the review page needs for a first paint. */
export interface PrPayload {
  ref: PrRef;
  /** The SHA every part of this payload was read at. */
  headSha: string;
  pullRequest: PullRequestNode;
  threads: ReviewThread[];
  /**
   * The pull request's own commits, oldest first — what the reviewer scopes
   * the diff by.
   *
   * Empty when the lookup failed, which `truncated.commits` distinguishes from
   * a list that is merely short. It is never legitimately empty otherwise: a
   * pull request has at least one commit.
   */
  commits: PrCommit[];
  checks: CheckRollup | null;
  diff: DiffPayload;
  /** Lists that hit the page cap. Never omitted, so a consumer cannot forget. */
  truncated: PrTruncation;
  /**
   * Fields GitHub refused to resolve. Empty on a normal read.
   *
   * A GraphQL response is not pass or fail: a token that grants the repository
   * but not, say, the Checks permission gets the whole pull request back with
   * the check runs nulled out and one error per denial. Everything downstream
   * copes with the null — but `checks: null` renders as "No checks", and a
   * reviewer told a pull request has no CI when the truth is that they may not
   * see it has been misinformed rather than merely underserved.
   *
   * So the refusal travels with the payload it damaged. Never omitted, for the
   * same reason `truncated` is not.
   */
  denied: DeniedField[];
}

/**
 * A narrowed diff: everything between two commits of one pull request.
 *
 * Always the unified arm. The compare endpoint either produces a diff or fails
 * — there is no files-endpoint fallback for it — so a caller that got one of
 * these has real patches for every file in it.
 */
export interface CompareDiff {
  base: string;
  head: string;
  files: ParsedDiffFile[];
}

export interface PrefetchAck {
  /**
   * False when a prefetch for this pull request was already running, so the
   * caller knows its request was folded into an existing one rather than
   * dropped.
   */
  started: boolean;
}

export interface OpenReviewAck {
  /**
   * The tab now showing the review, or null if the browser did not report one.
   *
   * Nullable because `tabs.create` and `windows.create` both describe what they
   * made with every field optional, and a caller that cannot be told the tab id
   * is better off knowing that than being handed a number that means nothing.
   */
  tabId: number | null;
  /**
   * True when an existing review tab was revealed or deliberately left alone,
   * rather than a new one created.
   */
  reused: boolean;
}

export interface MutationResult {
  /** The GraphQL `data` object for the mutation that was run. */
  data: JsonValue;
}

/**
 * What became of a batch of viewed marks, by file.
 *
 * Only the failures are listed. A path not named here was marked as asked,
 * which is the common case and the one the page has already drawn.
 */
export interface ViewedBatchResult {
  failed: { path: string; message: string }[];
}

export interface TokenValidation {
  login: string;
}

export interface RateLimitSnapshot {
  remaining: number;
  limit: number;
  /** Epoch milliseconds. */
  resetAt: number;
}

/**
 * Every exchange, as a request shape paired with its response shape.
 *
 * This map is the single source of truth. `MessageOf` and `ResultOf` read off
 * it, so a handler that returns the wrong payload for a kind does not compile.
 */
export interface ProtocolMap {
  /** Content script → worker: start warming the cache for this pull request. */
  'prefetch-pr': { request: { pr: PrRef }; response: PrefetchAck };

  /**
   * Content script → worker: show this pull request on the review page.
   *
   * The worker does the navigating, and chooses where. A content script cannot
   * navigate to an extension page without `review.html` being web-accessible,
   * which would let github.com probe for the extension; and the destination is
   * a stored preference the content script has no business resolving.
   *
   * `reason` separates the reviewer pressing the button from the extension
   * acting on the auto-open setting. It decides focus — see
   * `lib/review/openTarget.ts`.
   */
  'open-review': {
    request: { pr: PrRef; reason: OpenReason };
    response: OpenReviewAck;
  };

  /** Review page → worker: the assembled payload, from cache where possible. */
  'get-pr': {
    request: {
      pr: PrRef;
      /** Bypass the cache and re-read from GitHub. */
      refresh?: boolean;
    };
    response: PrPayload;
  };

  /**
   * Review page → worker: run a GraphQL mutation.
   *
   * `document` is one of the exported constants in `lib/github/mutations.ts` —
   * never a string built at the call site. Supplying `pr` lets the worker drop
   * the now-stale cached threads and checks for that pull request instead of
   * waiting out their TTL.
   */
  mutate: {
    request: {
      document: string;
      variables: Record<string, JsonValue>;
      pr?: PrRef;
    };
    response: MutationResult;
  };

  /**
   * Review page → worker: mark many files viewed, or unmark them, at once.
   *
   * Its own kind rather than `mutate` with a bigger document, because the
   * answer is not pass or fail: each file lands or is refused on its own, and
   * `mutate` treats any refusal as the whole request failing. The documents
   * are built in the worker from `lib/github/viewed-batch.ts`, for the same
   * reason `mutate` only ever carries a constant — the page never writes
   * GraphQL.
   */
  'set-viewed': {
    request: {
      pr: PrRef;
      pullRequestId: string;
      paths: string[];
      viewed: boolean;
    };
    response: ViewedBatchResult;
  };

  /**
   * Review page → worker: the diff between two commits of this pull request.
   *
   * "Changes since my last review", as `base...head`. The fetch belongs here
   * rather than on the page for the same reason every other one does: the
   * worker holds the token, and the review page never calls `fetch`.
   *
   * `base` is the head commit of the reviewer's previous review, read from
   * `viewerLatestReview.commit.oid`; `head` is the pull request's current head.
   * The body comes back in the same unified format the full diff does, so the
   * files are the same `ParsedDiffFile` shape and everything downstream — the
   * parser, the file list, thread anchoring — is unchanged.
   */
  'compare-diff': {
    request: { pr: PrRef; base: string; head: string };
    response: CompareDiff;
  };

  /**
   * Review page → worker: one file's whole contents at one commit.
   *
   * What makes "expand unchanged context" possible. A patch carries only the
   * lines it changed, so Pierre marks the parsed diff `isPartial` and draws no
   * expand affordance at all until it is handed both sides of the file in full;
   * `ref` is the base commit for one call and the head commit for the other.
   *
   * Here rather than on the page for the reason every other fetch is: the page
   * has no token and never calls `fetch`. The reply is a result rather than an
   * error for the three cases that are facts about the file — no such side, too
   * large, not text — because each needs its own sentence on screen.
   */
  'get-blob': {
    request: { pr: PrRef; path: string; ref: string };
    response: BlobResult;
  };

  /**
   * Review page → worker: one file's whole contents at one commit, as bytes.
   *
   * How an image reaches an `<img>`. The page turns these bytes into an object
   * URL, which is a same-process read and not a network call — the alternative,
   * pointing the tag at a remote URL, would be both a fetch from a context that
   * must not make one and a signal to github.com that this extension is here.
   *
   * Base64 rather than a buffer because this channel is JSON: a `Uint8Array`
   * arrives as `{"0":137,"1":80,…}`, four times the size and no longer a
   * buffer. The inflation is why the byte cap is what it is.
   */
  'get-blob-bytes': {
    request: { pr: PrRef; path: string; ref: string };
    response: BinaryBlobResult;
  };

  /**
   * Review page → worker: who the reviewer is, as CODEOWNERS would name them.
   *
   * Their login, and their teams in the organization that owns `pr`'s
   * repository. What "Show only files you own" matches a CODEOWNERS line
   * against — the file itself comes through `get-blob`, like `.gitattributes`.
   * Asked only while that filter is on: the teams a reviewer is on are not
   * something to read out of GitHub on their behalf uninvited.
   */
  'get-viewer-teams': {
    request: { pr: PrRef };
    response: ViewerTeams;
  };

  /** Options page → worker: does the stored token work, and who is it? */
  'validate-token': { request: Record<string, never>; response: TokenValidation };

  /**
   * Options page → worker: the rate limit headers seen on the worker's most
   * recent GitHub request, or null if it has not made one since it started.
   */
  'get-rate-limit': {
    request: Record<string, never>;
    response: RateLimitSnapshot | null;
  };

  /**
   * Options page → worker: the warnings the worker has retained this session.
   *
   * `lib/log.ts` keeps its buffer in module state, and module state is per
   * context: the options page has its own copy and can only ever see what it
   * logged itself. The warnings worth putting in a bug report are almost all
   * the worker's — every GitHub request goes through it — so the diagnostics
   * report has to ask for them across the boundary rather than read a buffer
   * that was never going to hold them.
   */
  'get-warnings': {
    request: Record<string, never>;
    response: readonly Warning[];
  };

  /**
   * Dashboard → worker: every pull request this account is involved in.
   *
   * Four aliased searches in one document. Here rather than on the page for
   * the reason every other read is: the worker holds the token and the review
   * page never calls `fetch`.
   *
   * No `pr`, so a failure gets a diagnosis about the token alone rather than
   * about access to any particular repository — which is right, because this
   * request is not about one.
   */
  'get-dashboard': {
    request: {
      /**
       * The repositories the reviewer opted into. Never empty.
       *
       * The page does not send this message at all until something is ticked,
       * which is what makes "fetch nothing until you ask" literal rather than
       * a no-op the worker performs after being asked. `lib/dashboard/searches.ts`
       * refuses to build an unscoped query for the same reason.
       */
      repos: string[];
      /** Bypass nothing today; kept so the page has one word for "again". */
      refresh?: boolean;
    };
    response: DashboardPayload;
  };

  /**
   * Dashboard → worker: pull requests whose title matches, at any age.
   *
   * The way past the fetch window. It drops the date bound *and* `is:open`,
   * because the pull request somebody is hunting for is usually one that
   * already landed — so these results carry states the buckets have no home
   * for, and the page draws them as a flat list rather than sorting them.
   */
  'search-prs': {
    request: { terms: string; repos: string[] };
    response: SearchResults;
  };

  /**
   * Options page → worker: every repository this account has opened a pull
   * request in.
   *
   * Asked for explicitly rather than refreshed on a timer. It is the reviewer
   * pressing a button on a settings screen, and a background request that
   * enumerates somebody's private repositories is not something to make on
   * their behalf.
   */
  'discover-repos': {
    request: Record<string, never>;
    response: DiscoveredRepos;
  };
}

/**
 * The dashboard's reply.
 *
 * `prs` are unclassified on purpose. The worker could run `classify` before
 * replying and it must not: the staleness horizon is a setting the page
 * already reads, `now` is the page's clock, and the overrides live in storage
 * the page owns. Sorting on one side of the channel and drawing on the other
 * is how the two end up disagreeing about what a row says.
 */
export interface DashboardPayload {
  /** Who GitHub says this token belongs to. Needed to read thread authorship. */
  viewerLogin: string;
  prs: PrSummary[];
  /**
   * Which searches returned fewer pull requests than they counted.
   *
   * Never inferred from `pageInfo`. GitHub's search answers
   * `hasNextPage: false` past its thousandth result, so a client trusting that
   * flag concludes it has the whole list — this is derived from `issueCount`
   * against the nodes actually returned.
   */
  truncated: Shortfall[];
  /** Fields GitHub refused, for the same reason `PrPayload` carries them. */
  denied: DeniedField[];
  /** When the worker read this, epoch ms. The page shows the age. */
  fetchedAt: number;
}

/** The reply to `search-prs`. */
export interface SearchResults {
  viewerLogin: string;
  prs: PrSummary[];
  /**
   * How many GitHub counted, against however many came back.
   *
   * Shown when the two differ. A search that quietly returned the first fifty
   * of four hundred is the same failure the dashboard's own truncation notice
   * exists to prevent, one screen over.
   */
  total: number;
}

/** The reply to `discover-repos`. */
export interface DiscoveredRepos {
  repos: DiscoveredRepo[];
  /**
   * How many GitHub said there were, against how many came back.
   *
   * The query asks for a hundred and does not paginate. A hundred
   * repositories somebody has personally opened a pull request in is well
   * outside what this feature is for, but the number is carried so the
   * shortfall can be stated rather than hidden if it ever happens.
   */
  total: number;
}

export type MessageKind = keyof ProtocolMap;

/** The full wire shape of one request: its payload plus its discriminant. */
export type MessageOf<K extends MessageKind> = { kind: K } & ProtocolMap[K]['request'];

/** The payload a handler for `K` must produce. */
export type ResultOf<K extends MessageKind> = ProtocolMap[K]['response'];

/** The request union. What `runtime.onMessage` receives. */
export type Message = { [K in MessageKind]: MessageOf<K> }[MessageKind];

export type ProtocolErrorKind =
  | 'auth'
  | 'rate-limit'
  | 'not-found'
  | 'bad-request'
  | 'unknown';

/**
 * A failure, flattened for the wire. `Error` instances do not survive
 * `sendMessage`, so the worker classifies before it replies and the UI switches
 * on `kind` rather than matching on message text.
 */
export interface ProtocolError {
  kind: ProtocolErrorKind;
  message: string;
  /**
   * Epoch milliseconds when the GitHub quota refills. Only ever set for
   * `rate-limit`, and null even then when GitHub sent no usable reset header.
   */
  resetAt: number | null;
  /**
   * What went wrong, worked out from the evidence rather than guessed at from
   * the sentence above.
   *
   * `kind` stays what it always was — the coarse routing that picks between the
   * setup page, the unlock page and the error page — because widening it would
   * churn every switch that reads it. This carries the specifics that routing
   * never needed and the words on screen always did: which of several
   * identical-looking 404s this is, whether we proved it or inferred it, which
   * permission to change, and what we actually saw.
   *
   * Optional because not every failure passes through the classifier. A
   * malformed message never reaches GitHub at all, and inventing a diagnosis
   * for it would be the same fabrication this field exists to end.
   */
  diagnosis?: Diagnosis;
}

/**
 * A failure raised by the worker itself, already classified for the wire.
 *
 * The only class in this module. It lives here rather than in the worker
 * because `ProtocolErrorKind` does: the pure modules the worker delegates to
 * have to be able to say "not found" without importing an entrypoint, and
 * `toProtocolError` has to be able to recognise it.
 */
export class ProtocolFailure extends Error {
  constructor(
    readonly protocolKind: ProtocolErrorKind,
    message: string,
    /**
     * The refusals behind it, when GitHub gave any.
     *
     * A `not-found` raised because `repository.pullRequest` came back null is
     * usually GitHub declining the whole subtree, and the `type` and `path` on
     * those refusals are what name the permission. They used to be folded into
     * the message and could not be recovered from it.
     */
    readonly denied: readonly DeniedField[] = [],
  ) {
    super(message);
  }
}

export type Ok<T> = { ok: true; data: T };
export type Err = { ok: false; error: ProtocolError };

/** The reply to a `K` request. */
export type ResponseOf<K extends MessageKind> = Ok<ResultOf<K>> | Err;

/** The response union. */
export type Response = { [K in MessageKind]: ResponseOf<K> }[MessageKind];

/**
 * Every declared kind, as a lookup table.
 *
 * Typed as `Record<MessageKind, true>` on purpose: adding a kind to
 * `ProtocolMap` without adding it here is a compile error, so the runtime guard
 * can never silently fall behind the types.
 */
const MESSAGE_KINDS: Record<MessageKind, true> = {
  'prefetch-pr': true,
  'open-review': true,
  'get-pr': true,
  mutate: true,
  'set-viewed': true,
  'compare-diff': true,
  'get-blob': true,
  'get-blob-bytes': true,
  'get-viewer-teams': true,
  'validate-token': true,
  'get-rate-limit': true,
  'get-warnings': true,
  'get-dashboard': true,
  'discover-repos': true,
  'search-prs': true,
};

/**
 * Build a request.
 *
 * The only supported way to produce one. Callers name a kind that has to exist
 * in `ProtocolMap`, and the payload is checked against that kind — so neither
 * end ever writes a bare message string.
 */
export function message<K extends MessageKind>(
  kind: K,
  payload: ProtocolMap[K]['request'],
): MessageOf<K> {
  return { kind, ...payload } as MessageOf<K>;
}

/**
 * Narrow a reply to a failure.
 *
 * Callers get back `unknown` from `sendMessage` — including `undefined` when
 * the worker was not listening at all — so both ends check rather than assume.
 */
export function isErr(value: unknown): value is Err {
  return typeof value === 'object' && value !== null && (value as Err).ok === false;
}

/**
 * Narrow an untrusted value to a request.
 *
 * The worker validates before dispatching. `runtime.onMessage` only carries
 * messages from this extension, but an older content script left over from a
 * previous version is still a plausible sender.
 */
export function isMessage(value: unknown): value is Message {
  if (typeof value !== 'object' || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  // hasOwnProperty, not `in`: `{ kind: 'toString' }` would otherwise pass.
  return (
    typeof kind === 'string' && Object.prototype.hasOwnProperty.call(MESSAGE_KINDS, kind)
  );
}
