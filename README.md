# A Better Reviewer

A Chrome extension that puts a **Start a Better Review** card in the corner of
every GitHub pull request page. Pressing it opens a standalone review UI built on
[Pierre](https://pierre.computer)'s diff and file-tree components, covering the
review actions you perform constantly and deliberately nothing else.

The review opens in a new tab by default, so the pull request stays where it
was. Options has the other two destinations — a new window, or this tab — and a
switch to open the review automatically on landing on a pull request.

Comments with reply and resolve. The pending-review flow. Status checks.
Approve and request changes. Plus keyboard navigation, viewed state, drafts that
survive a failed post, multi-line comments, suggestion authoring, noise
filtering, diff search, a filter on the file tree, file filters like GitHub's
(grouped by kind of file, and Ctrl-click to show only some), a most-changed-first
order and file types sent to the end of the review (`.spec.tsx`, `.snap`,
`.png`), both remembered from one review to the next, expand-unchanged-context, and
scoping the diff to one commit, a range of commits, or "changes since my last
review".

The colours are yours to pick: seventy-five themes, all already in the extension
so choosing one downloads nothing. A theme dresses the whole product, not just
the code — the diff, the page around it, the options page and the card on
github.com — and it pins light or dark to the mode it was built for, the way an
editor does. Two of the themes are high contrast and four are built for colour
vision deficiency; those redraw additions and deletions so that telling them
apart does not mean telling red from green, and choosing one also stops this
extension repainting those lines in its own red and green.

Left alone, the extension wears GitHub's own palette and follows your system
between light and dark, so there is no seam between the pull request page and
the review page. That default is also the only setting whose contrast has been
measured throughout: a chosen theme is drawn as its author wrote it, which is
the point of choosing one.

Anything it does not do hands off to GitHub through an **Open in GitHub**
escape hatch.

---

## Install

### From the Chrome Web Store

<!-- Replace with the listing URL once the item is published, and keep the
     campaign parameters on it: the store listing's analytics property cannot
     tell an arrival from this file apart from a direct one without them. The
     other links to the listing in this repository carry their own source. -->
_Pending first publication — see [store/SUBMITTING.md](store/SUBMITTING.md)._

Works in Chrome, Edge, Brave, Arc and Vivaldi: Edge and the other Chromium
browsers can install from the Chrome Web Store, so one listing covers all of
them. Updates arrive on their own.

### From source

For development, or to run a build the store has not seen yet. Needs **Node 22
or newer**.

```bash
git clone https://github.com/justinmwarner/gh-ext.git gh-ext
cd gh-ext
npm ci
npx wxt build
```

Then in Chrome:

1. Go to `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. **Load unpacked** → select `gh-ext/.output/chrome-mv3`

Load `.output/chrome-mv3` — **never `.output/store/`**. The store build omits
the manifest `key` on purpose, so Chrome gives it a random id: it gets its own
empty token vault, it is indistinguishable from the real one in the extensions
list, and it lives in a directory the release scripts delete and recreate. When
that happens the extension stays registered with its files gone and every page
it opens fails with `ERR_FILE_NOT_FOUND`. Remove it and load `.output/chrome-mv3`.

A source build pins the extension id to `kpjeagilmchpoganlnllmhloplapcnoj`, so
it is the same on every machine. A store install gets its own id from Google
instead, which is why the two cannot see each other's saved token — extension
storage is keyed per id. Moving from one to the other means entering the token
once more.

### Give it a token

Open the extension's **Options** page and paste a
[fine-grained personal access token](https://github.com/settings/tokens?type=beta).
That is the whole setup. Encrypting it behind a passphrase is offered on the
same screen and is entirely optional.

Required permissions:

| Permission | Access | Why |
|---|---|---|
| Pull requests | Read and write | The review itself: threads, replies, resolves, approvals |
| Contents | Read | The diff, and whole files when you expand context |
| Checks | Read | GitHub Actions runs (`CheckRun`) |
| Commit statuses | Read | The older-style commit statuses (`StatusContext`) |
| Metadata | Read | Required by GitHub whenever any other permission is set |

`statusCheckRollup.contexts` is a union of both check types, so **Checks** and
**Commit statuses** are separate grants and a token needs both to show a
complete list. Missing either one is not fatal — GitHub refuses those nodes
individually and the review page renders, with the top bar naming what it could
not show — but the checks will be incomplete or absent until it is granted.

One more is optional, and only one filter reads it:

| Permission | Access | Why |
|---|---|---|
| Members (organization) | Read | "Show only files you own" counts the CODEOWNERS teams you are on |

Without it, that filter matches CODEOWNERS lines naming you by login, and
files your team owns are not counted. When GitHub refuses the team lookup the
row says so ("Matching @you only"); what GitHub answers a fine-grained token
without this permission has not been captured yet — see
`docs/reference/github-review-api.md`. The
permission is an organization one, so it can only be granted on a token whose
resource owner is that organization.

**The token is stored per machine and is not synced.** That is deliberate —
`chrome.storage.sync` would replicate a credential across every browser signed
into your Google account. Set a token once per machine.

#### How the token is stored

**By default, unencrypted**, in `chrome.storage.local` — the same thing every
browser extension does with a credential it has to keep. There is no passphrase
to set, nothing to unlock, and nothing to forget.

Ticking **Protect it with a passphrase** changes that, and you can tick it when
you first save the token or at any point later without re-entering it. The
Options page will also take the passphrase back off again.

The rest of this section is about what happens when you have set one.

The passphrase derives a key with PBKDF2-HMAC-SHA256 (600,000 iterations), and
that key encrypts the token with AES-GCM. Only the ciphertext, salt and IV go
to `chrome.storage.local`. The decrypted token lives in `chrome.storage.session`
for the browser session, which is memory-only and never written to disk.

So the vault is locked whenever the browser has just started, and the review
page asks for the passphrase in place rather than sending you to the options
page. Locking also sweeps the cached pull request, because that cache is
readable without the token.

**The passphrase is never stored and never leaves the machine, so it cannot be
recovered.** If you forget it, delete the token and paste a new one.

What this protects: the token on disk, against another program running as you,
a backup, or someone holding the laptop.

What it does not protect: the extension itself. While unlocked the token is in
memory and any code running inside the extension can read it. That is true of
every browser extension holding a credential and no client-side design changes
it — so still scope the token to the repositories you review, give it the
shortest expiry you can live with, and revoke it if you suspect the machine is
compromised. **The token can write to your pull requests.**

Only one of the two forms exists at a time. Encrypting deletes the unencrypted
copy, and removing the passphrase deletes the vault, so there is never a second
credential on disk that nothing reads and nobody remembers is there.

### Updating

A store install updates itself. Chrome checks every few hours and there is
nothing to do.

A source install does not — Chrome never auto-updates an unpacked extension:

```bash
git pull && npm ci && npx wxt build
```

Then hit the reload icon on the extension card in `chrome://extensions`.

### Publishing a new version

```bash
npm version patch      # or minor / major — the manifest version comes from here
npm run zip:store      # → .output/store/a-better-reviewer-<version>-chrome.zip
```

Upload that zip to the [developer dashboard](https://chrome.google.com/webstore/devconsole).
Every update goes through review. The version must increase or the store
rejects it, which is what `npm version` is for. Full walkthrough in
[store/SUBMITTING.md](store/SUBMITTING.md).

---

## Development

```bash
npm run dev        # bare `wxt` — NOT `wxt dev`, which parses as a root dir
npm test           # vitest: lib (node) + ui and content (jsdom)
npm run typecheck
npm run test:e2e   # builds, then Playwright against the production build
```

Content scripts get no HMR and are absent from the dev manifest entirely — WXT
registers them at runtime. **Verify anything touching the injected card
against `npx wxt build` output**, not against the dev server.

### Layout

```
entrypoints/     content script, background worker, review page, options page
lib/             pure domain logic — no DOM, no chrome.*, no network
                 (two adapters excepted: token-provider.ts, settings-store.ts)
ui/              React components
e2e/             Playwright, against the production build
docs/reference/  verified API notes; read these before changing API code
```

`lib/` being pure is the most important boundary here: it is why most of the
logic tests in milliseconds under Node with no browser.

### Before changing API code

`docs/reference/` was written by reading real source, published tarballs, and
the live GitHub schema — not from recall, and it says so where something is
inferred rather than verified. It records several behaviours that break the
obvious implementation, among them:

- a review thread's `line` is `null` whenever it is outdated
- `startLine` **equals** `line` on single-line threads rather than being null
- Pierre drops an annotation outside a rendered hunk **silently**, so a comment
  that is neither anchored nor listed is invisible
- `CodeView` does not redraw an item whose `fileDiff` changed
- Pierre hydrates `FileDiffMetadata` **in place**, so object identity never
  changes when a partial diff becomes whole

If you change a GraphQL document, re-execute it against the live schema and
update the reference. Section 7 of `docs/reference/github-review-api.md` shows
how to validate a mutation without performing one.

---

## Support

Bugs and feature requests go to
[GitHub issues](https://github.com/justinmwarner/gh-ext/issues/new/choose).
Check **Known limits** below first — several of the things that look like bugs
are decisions, and the entry usually says why.

A good report needs the diagnostics: on the extension's options page, under
**Diagnostics**, press *Show diagnostics*, read it, then press *Copy*. It
carries the build, the browser, how your token is held — never the token itself
— the settings that change how a diff is drawn, and the warnings recorded since
the browser started. Nothing is sent anywhere by the extension; you paste it
yourself, which is why it is shown to you first.

Anything you would rather not publish — a privacy question, a security report,
or a fault you can only describe by naming a private repository — goes to
<reviewer@juwar.io> instead. That is the support address on the store listing
and in [the privacy policy](store/PRIVACY.md).

---

## Known limits

- The pull request description renders as plain text; formatting is lost. The
  overview panel links to GitHub for the formatted version. That used to be the
  cost of taking neither a Markdown renderer nor a sanitizer as a dependency;
  the rendered Markdown mode brought both, so the cost is gone and what is left
  is a description nobody has moved onto them. GitHub sends it pre-rendered as
  `bodyHTML`, so the move would need the sanitizer alone.
- Applying a suggestion is not supported — GitHub exposes no public endpoint for
  it. Authoring and rendering suggestions are.
- Discarding a pending review is wired but hidden behind `SHOW_DISCARD` in
  `ui/ReviewFooter.tsx`. It is the only destructive action available and would
  delete queued comments that exist nowhere else.
- Expanding unchanged context reads blobs at `baseRefOid` rather than the merge
  base, so if the base branch has moved the expanded context can come from a
  slightly different revision than the patch.
- An archive — a `.zip`, or one of the formats that is a zip wearing another
  name, such as `.docx`, `.jar` or `.vsix` — is compared by its index rather
  than by its contents. The card lists every file inside and marks the ones that
  were added, removed or changed, read from the checksums the archive itself
  stores, so nothing is ever decompressed. It does not show the diff of a file
  *inside* the archive, and there is no line in one to anchor a comment to. A
  member the archive encrypted carries no usable checksum and is reported as one
  that could not be compared rather than as unchanged. The reader is
  `@zip.js/zip.js`, fetched as its own chunk — 85 kB gzipped — the first time a
  reviewer opens an archive, and absent from every other review.
- An archive past four megabytes is not listed at all. Its index is at the end
  of the file, so the whole file has to cross the message channel to be read,
  and `MAX_BINARY_BYTES` in `lib/github/binary-blobs.ts` is where that ceiling
  sits. A built `.jar` or `.apk` will usually be past it.
- The bundle carries an unreachable Shiki WebAssembly chunk. It is dead weight
  in the output, not on the main thread — the default highlighter is the
  JavaScript regex engine and nothing selects the WASM path.
- Mermaid is the largest thing here by a wide margin: it adds about 5 MB to the
  packaged extension. None of it is in the review page's own bundle — it is
  fetched, from the extension's own package, the first time a reviewer opens a
  `.md` file with a diagram in it, and Mermaid splits again internally so a
  flowchart does not load the Gantt renderer. A review that touches no diagram
  pays nothing at runtime; the download is paid once, at install.
- A drawn diagram picks its palette when the renderer first loads, so switching
  the operating system between light and dark mid-review leaves diagrams
  already on screen in the old one until the page is reloaded.
- A Mermaid diagram written inside a list item or a blockquote is left as its
  marked-up source rather than drawn. A diagram at the top level of a document —
  which is where almost all of them are — is drawn as usual. The rendered view
  is built out of whole blocks so that a comment can be anchored to one, and
  reaching inside a block to place a picture within it is the DOM surgery that
  arrangement exists to avoid.
- "Show only files you own" reads CODEOWNERS at the pull request's base commit
  and matches its lines against your login and your teams. An owner written as
  an email address is never matched, because nothing the token can see says
  which addresses are yours. A CODEOWNERS file over a megabyte is not read at
  all — GitHub's own limit is three — and the filter says so rather than
  guessing.
- Reopening a review on a commit already read serves the diff, and any file
  contents already opened, from the browser session's cache; the threads,
  viewed states and checks are read again, because those change. The cache is
  `storage.session`, so it does not survive closing the browser, and it holds
  about six megabytes of compressed diffs and files, oldest-used out first. A
  pull request whose diff will not fit in that on its own compressed (a few
  thousand files) is read from GitHub on every visit.
- github.com only. GitHub Enterprise is a base-URL abstraction away.
