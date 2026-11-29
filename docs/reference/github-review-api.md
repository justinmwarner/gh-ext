# GitHub Review API Reference

**Verified:** 2026-09-01, against the live `api.github.com/graphql` schema and real
PR data. Every query, enum, and input shape below was executed or introspected —
none of it is recalled or inferred.

Validation targets: `pierrecomputer/pierre#1` (query shape),
`microsoft/vscode#333811` (real threads, 40 check contexts, an outdated thread),
`justinmwarner/gh-ext#1` (mutation behaviour, 2026-09-12).

---

## 1. Behaviours that will break naive code

These were found by inspecting real payloads, not by reading docs. Each one is a
bug waiting to happen.

### `line` is `null` on outdated threads

```json
{ "isOutdated": true, "line": null, "startLine": null,
  "originalLine": 194, "originalStartLine": null }
```

Any code that types a thread's `line` as `number` and anchors on it will crash or
mis-anchor the moment someone force-pushes. `line` must be typed `number | null`.

`originalLine` **is** populated on outdated threads, so the UI can still say
"was on line 194". Use it for the collapsed Outdated section.

### `startDiffSide` is `null` for single-line threads

```json
{ "line": 248, "startLine": 248, "diffSide": "RIGHT", "startDiffSide": null }
```

Note that `startLine` equals `line` — it is **not** null. So you cannot detect a
single-line thread by testing `startLine === null`. The reliable tests are
`startLine === line` or `startDiffSide === null`.

Multi-line threads populate both: `startLine: 563, line: 568, startDiffSide: "RIGHT"`.

### `viewerViewedState` has three values, not two

`VIEWED`, `UNVIEWED`, and `DISMISSED`. GitHub moves a file to `DISMISSED` when it
changes *after* you marked it viewed. Treating this as a boolean loses the "this
changed since you looked at it" signal, which is the most useful state of the
three during re-review.

### `subjectType` can be `FILE`

Threads are `LINE` or `FILE`. File-level threads have no meaningful line anchor
and must render in a per-file header region, not in the diff body.

GitHub nevertheless returns `line: 1` and `originalLine: 1` on a thread created
with `subjectType: FILE` — **not** null (executed 2026-09-12, below). So
`subjectType` has to be tested *before* `line`, or a whole-file comment anchors
to the first line of the file and is drawn against whatever is there.

### A line outside the diff is HTTP 200 with a `null` thread

`addPullRequestReviewThread` does not create the thread and does not say so.
There is no `errors` array and no HTTP error — the response is a success
carrying nothing. Any caller that reads `ok` as "posted" loses the comment
without a message. Executed 2026-09-12; §4 has the responses and the method.

---

## 2. Enums

Introspected from the live schema.

| Enum | Values |
|---|---|
| `PullRequestReviewThreadSubjectType` | `LINE` `FILE` |
| `FileViewedState` | `DISMISSED` `VIEWED` `UNVIEWED` |
| `PatchStatus` (file `changeType`) | `ADDED` `DELETED` `RENAMED` `COPIED` `MODIFIED` `CHANGED` |
| `DiffSide` | `LEFT` `RIGHT` |
| `PullRequestReviewState` | `PENDING` `COMMENTED` `APPROVED` `CHANGES_REQUESTED` `DISMISSED` |
| `PullRequestReviewDecision` | `CHANGES_REQUESTED` `APPROVED` `REVIEW_REQUIRED` |
| `PullRequestReviewEvent` | `COMMENT` `APPROVE` `REQUEST_CHANGES` `DISMISS` |
| `PullRequestReviewThreadResolutionReason` | `ADDRESSED` `WONT_FIX` `INVALID` |
| `CheckConclusionState` | `ACTION_REQUIRED` `TIMED_OUT` `CANCELLED` `FAILURE` `SUCCESS` `NEUTRAL` `SKIPPED` `STARTUP_FAILURE` `STALE` |
| `StatusState` | `EXPECTED` `ERROR` `FAILURE` `PENDING` `SUCCESS` |

`changeType` covers `RENAMED` and `COPIED`, which the file tree's git-status
decoration must handle — a rename is not a modify.

---

## 3. The batched read query

Executed successfully as written. This is the single query the service worker
issues on prefetch.

**This block is copied from `lib/github/queries.ts` and re-executed against live
GitHub on 2026-09-01.** It has since gained `baseRefOid` (needed to fetch the
base-side blob when expanding context), `viewerDidAuthor` (to disable Approve on
your own pull request), all five `RequestedReviewer` union members, and shared
fragments. If you change the query, re-copy it here and re-execute it — a stale
reference is worse than none, because this document claims to supersede recall.

```graphql
query PullRequestReview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id number title bodyHTML state isDraft merged
      # baseRefOid as well as headRefOid: expanding unchanged context needs the
      # whole file on *both* sides, and a blob is read at a commit. Added
      # 2026-09-01 for Task 26; it is the base-side counterpart of the field
      # beside it and is a non-null GitObjectID on PullRequest.
      baseRefName headRefName baseRefOid headRefOid
      permalink
      author { login avatarUrl }
      # GitHub rejects an approval of your own pull request. Comparing
      # author.login against the viewer would need the viewer's login, which
      # this query does not otherwise want; the schema answers the question
      # directly. Executed against the live schema on 2026-09-01.
      viewerDidAuthor
      reviewDecision
      viewerLatestReview { id state commit { oid } }
      latestReviews(first: 20) {
        nodes { author { login avatarUrl } state commit { oid } }
      }
      reviewRequests(first: 20) {
        nodes { requestedReviewer { ...RequestedReviewerFields } }
      }
      commits(last: 1) {
        nodes { commit {
          oid
          statusCheckRollup {
            state
            contexts(first: 100) {
              totalCount
              nodes {
                __typename
                ... on CheckRun {
                  name conclusion status detailsUrl
                  checkSuite { app { name } }
                }
                ... on StatusContext {
                  context state targetUrl description
                }
              }
            }
          }
        } }
      }
      files(first: 100) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { ...FileFields }
      }
      reviewThreads(first: 100) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { ...ReviewThreadFields }
      }
    }
  }
}
fragment FileFields on PullRequestChangedFile {
  path additions deletions changeType viewerViewedState
}
fragment ReviewThreadFields on PullRequestReviewThread {
  id isResolved isOutdated isCollapsed
  path line startLine originalLine originalStartLine
  diffSide startDiffSide subjectType
  viewerCanReply viewerCanResolve viewerCanUnresolve
  resolvedBy { login }
  comments(first: 50) {
    totalCount
    nodes { id author { login avatarUrl } body createdAt url }
  }
}
fragment RequestedReviewerFields on RequestedReviewer {
  __typename
  ... on User { login avatarUrl }
  ... on Bot { login avatarUrl }
  ... on Mannequin { login avatarUrl }
  ... on Team { name slug }
  ... on EnterpriseTeam { name slug }
}
```

Notes on real behaviour:

- `statusCheckRollup` is `null` when the head commit has no CI at all. Not an
  error — render "no checks".
- `contexts` is a union of `CheckRun` (GitHub Actions and apps) and
  `StatusContext` (legacy commit statuses). Both appear on real PRs, so both
  fragments are required. vscode#333811 returned 40 contexts.
- `reviewDecision` is `null` when no review has been requested or given.
- Both `files` and `reviewThreads` paginate at 100. Follow `pageInfo` for large
  PRs.

---

## 4. Mutations

Input shapes introspected from the live schema.

### Create a thread — `addPullRequestReviewThread`

```
clientMutationId: String
path: String
body: String!
pullRequestId: ID          # set this for a standalone comment
pullRequestReviewId: ID    # OR set this to attach to a pending review
line: Int
side: DiffSide
startLine: Int
startSide: DiffSide
subjectType: PullRequestReviewThreadSubjectType
```

`pullRequestId` and `pullRequestReviewId` are both optional and mutually
exclusive in practice.

> **Corrected 2026-09-02.** The comment above used to read "set `pullRequestId`
> for a standalone comment". That describes the *input shape* and is wrong about
> the *runtime effect*, and the mistake shipped: the composer told reviewers
> "this will post immediately as a single comment" while doing the opposite.
>
> **`addPullRequestReviewThread` has no standalone mode.** Passing
> `pullRequestId` does not publish a comment — it opens a `PENDING` review to
> hold one. The comment is then invisible to everyone but its author until that
> review is submitted, and because the page never learned the review existed, it
> offered no way to submit it. Observed on a real pull request; the reviewer
> found the review had been "started automatically".
>
> To publish one comment on its own — what GitHub's own **Add single comment**
> button does — takes three round trips:
>
> 1. `addPullRequestReview(pullRequestId:)` with no `event` → a `PENDING` review,
>    and its id.
> 2. `addPullRequestReviewThread(pullRequestReviewId:)` → the comment.
> 3. `submitPullRequestReview(pullRequestReviewId:, event: COMMENT)` → published.
>
> Every one of those documents was already validated against the live schema, so
> composing them needs no field this file has not introspected. See
> `publishThread` in `ui/reviewSession.tsx`.

For a multi-line comment set `startLine` + `startSide` alongside `line` + `side`.
For single-line, omit the `start*` fields.

> **Executed 2026-09-12.** Whether a `line` outside the diff is refused had been
> asserted from general knowledge and never run. It is refused — and the shape of
> the refusal is worse than the assumption it replaces.
>
> Target: `justinmwarner/gh-ext#1`, file `diff-fixtures/docs/guide.md`, whose
> two hunks cover lines 1–6 and 12–18 on `RIGHT`. So lines 7–11 are real lines
> of the head file that no hunk contains.
>
> | Sent | Response |
> |---|---|
> | `line: 9`, `side: RIGHT` — a real line, outside every hunk | `200` `{"data":{"addPullRequestReviewThread":{"thread":null}}}` |
> | `line: 999` — past the end of the file | identical |
> | `line: 3` — inside the first hunk (control) | `thread { line: 3, originalLine: 3, diffSide: RIGHT, isOutdated: false }` |
> | `subjectType: FILE`, no `line` | `thread { line: 1, originalLine: 1, subjectType: FILE }` |
>
> **There is no `errors` array.** Not a 422, not a GraphQL error, not a null
> `data` — HTTP 200 with `data` fully populated and `thread` set to `null`. The
> comment is simply not created, and nothing in the response says a word about
> it. That is the same failure shape §8 describes for a denied field, and it
> breaks the same naive code: `publishThread` in `ui/reviewSession.tsx` treats a
> 200 with no errors as "the comment reached GitHub", reads the thread out, gets
> null, and goes on to submit the review it opened — so the reviewer is told
> their comment posted and it exists nowhere.
>
> This is what makes `commentableLines` in `lib/review/commentable.ts` load
> bearing rather than tidy. It is the only thing standing between a reviewer
> commenting on rendered prose outside a hunk and a comment that vanishes in
> silence; the file-level fallback beside it is not a nicety either.
>
> **Method, since this file writes to a real pull request.** Every attempt went
> into a `PENDING` review opened for the probe with `addPullRequestReview` and
> destroyed afterwards with `deletePullRequestReview`. A pending review is
> visible to nobody but its author and sends no notification, so nothing was
> ever published and the pull request's four reviews and three threads were
> unchanged before and after. Repeat it that way.

### Reply — `addPullRequestReviewThreadReply`

```
pullRequestReviewThreadId: ID!
body: String!
pullRequestReviewId: ID     # optional; attaches the reply to a pending review
```

`pullRequestReviewId` must be sent whenever a review is pending. Without it the
reply publishes on the spot while the line comments beside it sit queued, so the
reviewer submits their review and finds their replies went out some time
earlier — out of order and out of context. Fixed 2026-09-02; it had been
documented here and not done.

### Resolve — `resolveReviewThread` / `unresolveReviewThread`

```
threadId: ID!
resolutionReason: PullRequestReviewThreadResolutionReason   # optional
```

### One pending review per pull request

GitHub allows a reviewer **one** `PENDING` review per pull request and refuses a
second with:

```
User can only have one pending review per pull request
```

Both ways this extension writes a comment begin by opening a review — the single
comment path above opens one, and "Start a review" opens one — so a reviewer
already holding an open review could previously do neither. The review may have
been started in another tab, in GitHub's own UI, or left behind by an earlier
build of this extension.

`viewerLatestReview` is documented as "the latest review **given** from the
viewer", and a review still being written has not been given to anyone. It is
not established that it reports a `PENDING` one, and this extension behaved as
though it does — which is why `initialPendingReview` said Browse while GitHub
held an open review. Not verified either way: it could not be executed against
the live schema at the time. `VIEWER_PENDING_REVIEW` therefore asks **both** ways
and takes whichever answers:

```graphql
viewerLatestReview { id state }
reviews(last: 20, states: [PENDING]) { nodes { id state } }
```

A pending review is visible only to its author, so the `reviews` connection can
only ever return the viewer's own.

That lives in its own document, issued alongside `PULL_REQUEST_QUERY` and
settled rather than unwrapped. The `states` argument has **not** been
introspected: on the main read a mistake would fail validation and take the
whole page down, whereas here it costs the lookup and nothing else. Fold it into
`PULL_REQUEST_QUERY` and save the round trip once it has been executed against
the live schema.

Recovery does not match on GitHub's wording. When opening a review is refused,
the page asks whether one is open and joins it if so — a review being open is
the answer whatever the refusal said, so a reworded message cannot strand the
reviewer again.

### Open a pending review — `addPullRequestReview`

```
pullRequestId: ID!
commitOID: GitObjectID
body: String
event: PullRequestReviewEvent      # OMIT to create a PENDING review
comments: DraftPullRequestReviewComment
threads: DraftPullRequestReviewThread
```

Omitting `event` is what creates the `PENDING` review. Passing `event` submits
immediately.

### What the author may submit on their own pull request

Only `COMMENT`. GitHub refuses the other two, each with its own sentence:

```
Can not approve your own pull request
Can not request changes on your own pull request
```

Both arrive as GraphQL errors at `submitPullRequestReview`, after the review has
been written — so a rejected submit is not harmless. The review stays `PENDING`
with every queued comment still invisible to everyone else.

`ReviewFooter` disables both controls when `viewerDidAuthor` is true, and says
that a comment is still available. Self-review is *not* blocked outright:
leaving notes on your own pull request is ordinary, and `COMMENT` works.

Recorded 2026-09-02. `REQUEST_CHANGES` had been left enabled on the belief that
only approval was blocked — untested, and wrong.

### Submit — `submitPullRequestReview`

```
pullRequestReviewId: ID
pullRequestId: ID
event: PullRequestReviewEvent!     # COMMENT | APPROVE | REQUEST_CHANGES | DISMISS
body: String
```

### Discard a pending review — `deletePullRequestReview`

```
pullRequestReviewId: ID!
```

Added 2026-09-01, after the state machine's `discarded` transition turned out to
have no producer. Clearing only local state would leave the `PENDING` review and
every comment queued on it sitting on GitHub, so the next visit would silently
resume a review the reviewer believes they abandoned.

The widest destructive mutation in the extension. It deletes queued review
comments that exist nowhere else. The UI requires an explicit second
confirmation before calling it — and is currently not offered at all
(`SHOW_DISCARD = false` in `ui/ReviewFooter.tsx`), because a resumed review may
hold comments the page has never seen.

Validated against the live schema with a fabricated review id: returns
`NOT_FOUND` only, so the document is schema-valid.

### Edit a comment — `updatePullRequestReviewComment`

```
clientMutationId: String
pullRequestReviewCommentId: ID!
body: String!
```

Payload field: `pullRequestReviewComment`.

`body` is `String!` and **replaces** the body — there is no patch form, so the
caller sends the finished text. Works on a comment queued on a `PENDING` review
as well as a published one: a draft comment is an ordinary
`PullRequestReviewComment`. No review id is taken and none is wanted; the
comment already belongs to a review.

GitHub keeps the earlier versions (`userContentEdits`), which is why this needs
no confirmation.

### Delete a comment — `deletePullRequestReviewComment`

```
clientMutationId: String
id: ID!
```

Payload fields: `pullRequestReview`, `pullRequestReviewComment`.

**The input field is `id`, not `pullRequestReviewCommentId`.** The update above
takes the long name and this takes the short one; both were introspected on
2026-09-05. A wrong input field name is HTTP 200 with a validation error, so
the mistake reads as a comment that quietly refused to go away.

Only `pullRequestReview` is selected. Reading back the comment that was just
destroyed invites a caller to merge it into state.

**Deleting a thread's last comment deletes the thread.** The caller has to drop
the thread rather than leave an empty one anchored to a line of the diff.

Irreversible, and nothing keeps a copy — `userContentEdits` goes with the
comment. `ThreadCard` asks for an explicit second confirmation before calling
it, and offers the control only where `viewerCanDelete` is true.

### Whether the viewer may edit or delete a comment

`PullRequestReviewComment` implements `Updatable` and `Deletable`, so it carries
`viewerCanUpdate` and `viewerCanDelete` (introspected 2026-09-05). Both are
**per comment**, not per thread — one thread routinely holds a comment the
viewer wrote and four they did not, and there is no thread-level equivalent.

They are selected in `REVIEW_THREAD_FIELDS` and in every mutation document that
returns a comment. The mutations matter as much as the read: without them the
comment a reviewer has just written comes back with both flags falsy, so the
one comment they cannot fix a typo in is the one they just made.

### Viewed state — `markFileAsViewed` / `unmarkFileAsViewed`

```
pullRequestId: ID!
path: String!
```

**There is no bulk form.** The input is one pull request and one path, and REST
has no viewed-state endpoint at all. What GraphQL allows instead is aliasing the
same mutation field many times in one document, each alias with its own
variables; the server runs a document's mutation fields in series, in the order
written. `lib/github/viewed-batch.ts` builds those documents for a folder's tick,
fifty files to a document:

```graphql
mutation MarkViewedBatch($pullRequestId: ID!, $p0: String!, $p1: String!) {
  f0: markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $p0 }) {
    pullRequest { id }
  }
  f1: markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $p1 }) {
    pullRequest { id }
  }
}
```

Each alias succeeds or fails on its own, so the answer is read alias by alias: a
landed alias carries its payload, a refused one is `null` beside an error whose
`path` is the alias (`["f1"]`). An alias that is `null` with no error of its own
is still a failure — the rule from §8 that a null mutation payload has not
happened applies per alias.

**Not yet probed against the live schema.** The field, its input and its payload
selection are exactly `MARK_VIEWED`'s, which §7 verified, and aliasing is plain
GraphQL; but this document has not itself been executed. The cloud session that
wrote it could not reach `api.github.com/graphql`. Run §7's probe on both
documents (`viewedBatchDocument(3, true)` and `viewedBatchDocument(3, false)`) and
record the result here. The expectation is three `NOT_FOUND` errors, with paths
`f0`, `f1` and `f2`.

---

## 5. Fetching the diff

GraphQL does not return patch text. Use REST:

```
GET /repos/{owner}/{repo}/pulls/{number}
Accept: application/vnd.github.diff
```

One request, whole unified diff, no pagination. GitHub refuses to generate it for
exceptionally large diffs.

**"On failure" is the wrong rule, and this document used to say it.** Taken
literally — as `lib/github/assembly.ts` did — every failure triggers the fallback,
so a 403 from a token missing Contents, a 404 for a repository the token cannot
see, or a 429 from a throttle each buy up to thirty more requests against an
endpoint that is already refusing, and the reviewer is shown the *fallback's*
error with the original status discarded. Fall back on the statuses that mean
"this diff exists but I will not render it" — 406, and 500 for a diff large enough
to time out server-side — and rethrow everything else. State it as the statuses
worth retrying rather than the ones to skip: the inverted form silently lets
through every status nobody thought of.

Falling back means:

```
GET /repos/{owner}/{repo}/pulls/{number}/files?per_page=100
```

which caps at 3000 files total and omits `patch` on very large individual files.

Two more things about that endpoint, both of which broke this extension:

- **Its `patch` is bare hunks.** It starts at `@@ -1,3 +1,3 @@`. There is no
  `diff --git`, no `---`, no `+++`, and no `new file mode` or `rename from`.
  Pierre's `parsePatchFiles` keys a file on its header and returns *no file at
  all* for bare hunks, so every card on a pull request large enough to need this
  endpoint was drawn as a header over nothing. `fallbackPatch` in
  `lib/github/files-fallback.ts` writes the header back from the same response's
  `filename`, `previous_filename` and `status`. For a rename it also writes
  `similarity index`: Pierre types a git patch as a rename from that line alone,
  and drops `prevName` from anything it has not typed as one, which would send
  "expand" after the new path at the base commit.
- **A rename with no changes has no `patch` either**, exactly like a file whose
  patch was withheld for size. The counts tell them apart: GitHub still counts
  the lines of a withheld file, and a pure rename has `additions` and
  `deletions` of zero.

Every page but the last carries `Link: <…&page=N>; rel="last"`, so once the first
page has arrived the rest can be asked for together. Walking thirty pages one at
a time was the slowest load this extension had. They go four at a time, because
thirty concurrent reads is what the secondary rate limit refuses.

---

## 5a. The pull request's commits, and scoping the diff to them

**Verified 2026-09-04.** Every claim in this section was executed against
`api.github.com`; the pull requests used are named beside each one.

### `PullRequest.commits` stops at 250 and then says it is finished

This is the one that will break naive code, and it belongs in section 1 in
spirit. `NixOS/nixpkgs#554614` reports `commits.totalCount: 626`. Walking the
connection at `first: 100`:

```
page 1: 100 nodes, hasNextPage true,  endCursor MTAw
page 2: 100 nodes, hasNextPage true,  endCursor MjAw
page 3:  50 nodes, hasNextPage FALSE, endCursor MjUw
```

GitHub stops at 250 and reports the walk complete. So a cursor-following
collector — `lib/github/pagination.ts` — returns `truncated: false` in perfect
good faith while 376 commits are missing, and a commit picker built on it would
offer a history that silently is not the history.

**`totalCount` is the only field that knows.** Select it, and compare it against
the number of nodes the walk delivered. `lib/github/commits.ts` does.

Also observed: `first` above 100 is accepted without a validation error on this
connection (250 was tried), which is *not* a reason to rely on it. The documents
here use `first: 100` like every other connection in this file.

### Ordering

`commits` is **oldest first**. That is why the batched read in section 3 reaches
the head commit's checks with `commits(last: 1)`.

### The shape

`PullRequestCommitConnection` has `edges`, `nodes`, `pageInfo`, `totalCount`.
`PullRequestCommit` has `commit`, `id`, `pullRequest`, `resourcePath`, `url` —
the commit itself is one level down. Introspected 2026-09-04.

The document this extension issues, executed as written against
`pierrecomputer/pierre#1`:

```graphql
query PullRequestCommits($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      commits(first: 100) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { ...PrCommitFields }
      }
    }
  }
}
fragment PrCommitFields on PullRequestCommit {
  commit {
    oid abbreviatedOid messageHeadline committedDate
    author { name user { login } }
    parents(first: 1) { nodes { oid } }
  }
}
```

`author` is a `GitActor`: `name` is the string on the commit, `user` is null
whenever GitHub could not match the address to an account. Select both.

`parents(first: 1)` is not decoration. The only diff endpoint available
compares *two* commits, so "show me just this commit" is the compare between it
and its parent — and the parent has to come from the commit rather than from
its neighbour in the list, because the first commit of a pull request has no
neighbour and a list carrying commits merged in from the base branch can put a
commit beside one that is not its parent.

### `/compare/{a}..{b}` is a 404. Only three-dot exists

```
GET /repos/pierrecomputer/pierre/compare/{a}...{b}   → 200
GET /repos/pierrecomputer/pierre/compare/{a}..{b}    → 404 Not Found
```

So there is no decision to make about two-dot versus three-dot: the REST API
offers one syntax, and it is `merge-base(a, b)..b`. Where the two forms could
disagree — a pair that has diverged — three-dot is also the one that answers
"what did these commits change" rather than showing the divergence as reverted
lines.

### The wrong way round is HTTP 200 with an empty body

```
GET /compare/{later}...{earlier}
  → 200, "status": "behind", "ahead_by": 0, "files": []
  → with Accept: application/vnd.github.diff, an EMPTY body
```

Not an error anywhere. A caller that hands GitHub the pair in the order the
reviewer clicked them renders an empty column, which reads as "those commits
changed nothing". Order the two ends by their position in the commit list.

A commit that does not exist at all *is* a 404.

### A force-pushed commit stays reachable, so the compare still works

The important one for correctness. `NixOS/nixpkgs#550556` was force-pushed on
2026-08-25, from `ca43018` to `4c6df67`. Six days later:

- `ca43018` is **not** in `PullRequest.commits` any more.
- `GET /repos/NixOS/nixpkgs/commits/ca43018` still returns **200**.
- `GET /compare/ca43018...4c6df67` still returns **200**:
  `"status": "diverged", "ahead_by": 1, "behind_by": 1`, two files.

So a page holding a commit the reviewer selected before a force-push will get a
perfectly successful diff against history the pull request no longer has, with
nothing in the response to say so. **Membership of the current `commits` list is
the check**, and it has to happen before the request, because a request that
succeeds is the failure. `lib/review/diffScope.ts` does it there.

### Anchoring is against the pull request, not against the scope

`AddPullRequestReviewThreadInput` (section 4) is `path`, `body`, `line`, `side`,
`startLine`, `startSide`, `subjectType` and the two ids. **There is no commit
argument.** The same is true of what comes back: `PullRequestReviewThread.line`
is a position in the pull request's own diff.

So on a diff between two other commits, a thread's line number counts against a
different file — and it usually still exists, so an annotation placed on it
renders, on the wrong text, silently. Both directions of this are handled in
`ui/reviewThreads.ts` and `ui/composerAnchor.ts`: a side is trusted only when
the narrowed diff's commit for that side is the pull request's own.

REST *does* have what GraphQL lacks here — `POST /repos/{o}/{r}/pulls/{n}/comments`
takes `commit_id` — which is the option written up in
`docs/superpowers/specs/2026-09-04-commit-scoping-comparison.md`. It has not
been executed against the live API and nothing here relies on it.

---

## 6. Rate limits

REST: 5000 requests/hour. GraphQL: 5000 points/hour. The remaining quota is
surfaced on the options page so an accidental polling loop is visible rather than
mysterious.

The batched query does **not** cost a single point, as this document used to
claim. By GitHub's own formula `reviewThreads(first: 100)` with a nested
`comments(first: 50)` counts as 1 + 100, and `files`, `latestReviews`,
`reviewRequests` and `commits` → `contexts` add more — roughly 106 requests, which
rounds to 2 points. Still not a practical constraint for one person; the point is
that the figure was asserted rather than derived.

### The three shapes of "you are being throttled"

The important omission. A client that recognises only one of these reports the
other two as an unclassifiable error, and the reviewer is told "Something went
wrong" about a problem that fixes itself by waiting.

| Shape | How it arrives | What identifies it |
| --- | --- | --- |
| Primary REST limit | HTTP 403 | `x-ratelimit-remaining: 0`, plus `x-ratelimit-reset` as an absolute epoch second |
| Primary GraphQL limit | **HTTP 200** | `errors[].type === "RATE_LIMITED"`, `data: null` |
| Secondary limit | HTTP 403 **or** 429 | `Retry-After`, in seconds, and `x-ratelimit-remaining` left non-zero |

Three consequences for any code reading these:

- **The GraphQL limit is an HTTP 200.** Nothing about the status says what
  happened, and a client that classifies only on status cannot see it at all.
  This is the same lesson as §8, one section later, and the two belong together.
- **Keep `errors[].type`.** It is the only field that separates `RATE_LIMITED`
  from `FORBIDDEN`, and the remedies are opposites: wait, versus get a different
  token. A grouping function that keeps only `message` and `path` throws that
  away — `lib/github/graphql-errors.ts` did.
- **Read `Retry-After` as well as `x-ratelimit-reset`.** A secondary limit sends
  no `x-ratelimit-*` headers at all, so without it there is no countdown to show.

---

## 7. Validating mutation documents without mutating anything

GraphQL validates a document — fields, argument names, argument types, and
payload selections — **before** it resolves any node. So sending a mutation with
a syntactically valid but unresolvable node ID proves the document is correct
while guaranteeing no write occurs.

A valid document returns errors that are all `"type": "NOT_FOUND"`. An invalid
one returns validation errors naming the offending field or argument, and never
reaches execution.

```bash
# body.json = {"query": "<the mutation>", "variables": {...with a fake id...}}
gh api graphql --input body.json
```

Use a well-formed but dead id, for example `MDEyOklzc3VlQ29tbWVudDAwMA==`.

All eight mutation documents in `lib/github/mutations.ts` were verified this way
on 2026-09-01: `ADD_THREAD`, `ADD_REPLY`, `RESOLVE_THREAD`, `UNRESOLVE_THREAD`,
`START_REVIEW`, `SUBMIT_REVIEW`, `MARK_VIEWED`, `UNMARK_VIEWED`. Every one
returned `NOT_FOUND` only.

Four more on 2026-09-05, with the same dead id, each returning `NOT_FOUND`
only: the two new `UPDATE_COMMENT` and `DELETE_COMMENT`, plus `ADD_THREAD` and
`ADD_REPLY` re-probed because their comment selections gained
`viewerCanUpdate` and `viewerCanDelete` that day.

The payload field names were separately introspected and are confirmed:

| Mutation | Payload field |
|---|---|
| `addPullRequestReviewThread` | `thread` |
| `addPullRequestReviewThreadReply` | `comment` |
| `resolveReviewThread` / `unresolveReviewThread` | `thread` |
| `addPullRequestReview` | `pullRequestReview` (also `reviewEdge`) |
| `submitPullRequestReview` | `pullRequestReview` |
| `updatePullRequestReviewComment` | `pullRequestReviewComment` |
| `deletePullRequestReviewComment` | `pullRequestReview` (also `pullRequestReviewComment`) |
| `markFileAsViewed` / `unmarkFileAsViewed` | `pullRequest` |

Re-run this probe after editing any mutation. It is the only check that catches
a wrong payload field before it reaches a user, because GitHub reports such a
mistake as HTTP 200 with an `errors` array rather than as a failure.

## 8. A GraphQL response is not pass or fail

Observed against a live fine-grained token on 2026-09-02, on
`justinmwarner/the-sous-chef-recipe-viewer#201`.

A token that grants the repository but not one permission inside it does **not**
produce an HTTP error, and does not produce an empty response. GitHub answers:

- **HTTP 200**
- `data` fully populated — the pull request, its files, its threads, all correct
- the denied field nulled out
- an `errors` array alongside it

The errors are raised **per denied object**, not per field and not per query. A
pull request whose head commit has seven check runs, read with a token lacking
the **Checks** permission, returns *seven* copies of:

```json
{
  "type": "FORBIDDEN",
  "path": ["repository","pullRequest","commits","nodes",0,"commit",
           "statusCheckRollup","contexts","nodes", 3],
  "message": "Resource not accessible by personal access token"
}
```

Two consequences, both learned the hard way:

1. **Treating a non-empty `errors` array as fatal throws away a complete pull
   request.** It cost a whole review page over a missing status-check widget.
   `GitHubClient.graphql` now takes an optional `onPartial`; supplying one opts
   into keeping the data. Reads opt in. **Mutations must not** — a mutation
   answering `{ data: { addPullRequestReviewThread: null }, errors: [...] }` has
   not posted the comment, and returning that as a success loses the reviewer's
   writing while telling them it was saved.

2. **`e.message` alone is not a diagnosis.** Joining seven identical sentences
   says nothing about what was refused. `e.path` is the entire diagnosis and
   must survive into whatever the user reads. `lib/github/graphql-errors.ts`
   groups by message *and* path, generalizing list indices (`nodes.3` →
   `nodes.N`) so the seven collapse into one fact with a count.

### Permissions the batched read query actually needs

`statusCheckRollup.contexts` is a union of `CheckRun` and `StatusContext`, and
these are **two separate grants**:

| Union member | Fine-grained permission |
|---|---|
| `CheckRun`, `checkSuite.app` | **Checks**: Read |
| `StatusContext` | **Commit statuses**: Read |

A token with only one of them renders a partial check list; a token with
neither renders none. Neither case is fatal any more, but both are reported.

## 9. Telling one refusal from another

A read can fail for nine different reasons, and GitHub reports several of them
identically. What separates them is evidence that is on the wire and easy to
throw away — which is what `lib/github/diagnosis.ts` exists to stop.

### A refused repository is a 404, whatever the reason

A fine-grained token that does not grant a repository gets **exactly** what a
caller asking for a repository that does not exist gets:

```json
{ "data": { "repository": null },
  "errors": [{ "type": "NOT_FOUND",
               "path": ["repository"],
               "message": "Could not resolve to a Repository with the name acme/widgets." }] }
```

A token **awaiting organisation owner approval** gets the same thing again.
GitHub shows that state as *Pending owner approval* on the token page and gives
the API no way to see it. So three causes share one response, and no amount of
reading the message distinguishes them.

REST is the same: `GET /repos/{owner}/{repo}/pulls/{n}` answers `404 Not Found`
for a repository the token cannot see, rather than 403. This is deliberate on
GitHub's part — a 403 would confirm the repository exists.

### The probe that does distinguish them

Two questions, one round trip, run only after something has already failed:

```graphql
query Diagnose($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) { id }
}
```

| `viewer` | `repository` | What it means |
|---|---|---|
| 401 | — | The token is rejected outright: expired or revoked |
| resolves | null + `NOT_FOUND` | The token works, and this repository is not in its grant |
| resolves | resolves | The repository **is** reachable, so the original failure was the pull request number or a permission inside it |

The second row is the one worth the round trip. `viewer` resolving proves the
token is accepted, which is what turns "either the repository does not exist or
your token cannot see it" into a statement — and stops someone regenerating a
token that was never the problem.

Note the probe needs `onPartial`: the refusal arrives as `data` **and** `errors`
together (see section 8), so a client that treats any `errors` array as fatal
throws on exactly the case the probe exists to identify.

### Headers worth keeping off a failure

Both are on the REST responses and neither is on the GraphQL ones.

| Header | Carries |
|---|---|
| `x-github-sso` | `required; url=https://github.com/orgs/{org}/sso?authorization_request=…` — a link straight to the screen that authorises this token for that organisation. The most specific remedy available anywhere in this extension. |
| `x-accepted-github-permissions` | `pull_requests=read` — the permission the endpoint wanted, in GitHub's own slug. Two do not match their token-page labels: `statuses` is listed as **Commit statuses**, and the mapping lives in `lib/github/permissions.ts`. |

SAML enforcement on GraphQL has no header and puts the URL in the error message
instead, so both are parsed.

### A transport failure is a bare `TypeError`

`fetch` rejects with `TypeError` and nothing else for offline, DNS failure, a
proxy, or another extension blocking the request — no `code`, no `cause`, and a
message that differs per browser (`Failed to fetch`, `NetworkError when
attempting to fetch`, `Load failed`). It is indistinguishable by type from an
ordinary programming `TypeError`, so both the type *and* the message are
checked before calling it a network problem. Getting this wrong tells someone
their network is down over a bug in the extension.

## 10. Who the viewer is, for CODEOWNERS

"Show only files you own" needs two things GitHub will not put together for it.
`PullRequestChangedFile` carries no owner, and a review request's `asCodeOwner`
says the viewer was asked, not for which files. So the page reads CODEOWNERS
itself (through `get-blob`, at `baseRefOid`, in GitHub's order: `.github/`, the
root, `docs/`, first found) and asks GitHub only who the viewer is.

That is two requests in the worker's `getViewerTeams`: the login through the
existing `query { viewer { login } }`, then `VIEWER_TEAMS_QUERY` in
`lib/github/queries.ts`. Executed live on 2026-09-28:

```graphql
query ViewerTeams($owner: String!, $login: String!) {
  organization(login: $owner) {
    teams(first: 100, userLogins: [$login]) {
      totalCount
      nodes { slug ancestors(first: 10) { nodes { slug } } }
    }
  }
}
```

### Why two requests, and why `userLogins` rather than `role`

`Organization.teams` also takes `role: TeamRole` (`ADMIN | MEMBER`), described
as "filters teams according to whether the viewer is an admin or member on
team". That filters by the *viewer*, so it needs no login and the whole lookup
could be one request — and the first version was exactly that. It was dropped
for two reasons:

- An organization owner has admin rights on every team, so `role: ADMIN`
  plausibly lists all of them. Ownership would then quietly include every
  team's files for the people most likely to be owners of a small
  organization. Neither role's behaviour could be observed here (the only
  organization available has no teams), so the ambiguity was removed rather
  than guessed at. `userLogins` — "user logins to filter by" — is membership.
- With the login in the same document as the teams, a token GitHub refuses the
  teams to outright can come back with `data: null`, and the login is lost with
  it. Asked separately, a failed teams request is caught in the worker
  (`GraphQLError`) and read as `teams: null` — "matching your login only" —
  while a rate limit or a rejected token still fails the whole lookup.

`ancestors` is asked for because a member of a child team inherits the parent's
access, and a CODEOWNERS file names whichever team its author thought of — often
the parent. `totalCount` is asked for so that a list cut at a hundred says so:
`truncated` on the reply, and "from the first 100 GitHub listed" on the row.

### A person's repository is `NOT_FOUND` at `organization`, not an empty list

Against an organization the account belongs to:

```json
{"data":{"organization":{"teams":{"totalCount":0,"nodes":[]}}}}
```

Against a user login:

```json
{"data":{"organization":null},
 "errors":[{"type":"NOT_FOUND","path":["organization"],
            "message":"Could not resolve to an Organization with the login of '…'."}]}
```

So the teams request is made with `onPartial`, and `readViewerTeams` in
`lib/github/teams.ts` tells three answers apart: `NOT_FOUND` at `organization`
is "no teams to be on" (`teams: []`); any other refusal under `organization`, or
a reply without the list, is "GitHub would not say" (`teams: null`); anything
else is the list. The page says which it is on the menu row, including
"Matching @login only" when the teams could not be read.

### Not verified here: a fine-grained token without Members access

The queries above were run with an OAuth token carrying `read:org`. A
fine-grained token needs **Organization → Members: Read** to list teams, and
this reference has not captured what GitHub answers when the grant is missing.
Every refusal shape reads as `teams: null` — a `FORBIDDEN` beside the data, or
`data: null` altogether — so the one case that would slip through is GitHub
answering with an empty list and no error. Then the row would say "Matching
@login" rather than "Matching @login only", and ownership through a team would
be missed without the sentence saying why. Capture the real response the first
time it is available, and update this.
