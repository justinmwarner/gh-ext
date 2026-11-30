# A Better Reviewer

A browser extension (WXT + React 19) that replaces GitHub's pull request review
interface with a faster one. `README.md` covers install, the token, publishing
and the known limits; this file is only the things an agent tends to get wrong.

## Design context

- **`PRODUCT.md`** — who this is for, what it is, what it must never become. Register is `product`.
- **`DESIGN.md`** — the visual system: tokens, type, elevation, components, and a Do's and Don'ts section that is meant to be enforced rather than admired.

Read both before changing anything a reviewer looks at. The one-line version:
the extension deliberately wears GitHub's Primer palette so there is no visual
seam between the pull request page and the review page. That is a strategic
choice, not an accident of the Pierre components, and "make it look more like
ours" is the wrong instinct here.

## Rules that are easy to break

- **Colours live in `ui/tokens.css` and nowhere else.** All three surfaces read
  it: the review and options pages import it, and the injected card imports it
  with `?raw` and inlines the text into its shadow root, which is why the file
  declares `:root, :host`. A literal hex elsewhere is a mistake, and a test says
  so — `ui/tokens.test.tsx` scans both stylesheets and the card, with exactly one
  documented exception.
- **That file is the default, not the palette.** Choosing one of the seventy-five
  themes overwrites every token on all three surfaces with values derived from
  it. Three consequences when editing:
  - A token added to `ui/tokens.css` must also be added to `lib/theme/tokens.ts`,
    and `npm run palettes` re-run. Otherwise it keeps its Primer pair while the
    page around it turns. The same test catches this.
  - `lib/theme/palettes.ts` is **generated**. Regenerate it, do not edit it.
    `lib/theme/palettes.test.ts` fails when it has fallen behind
    `lib/theme/derive.ts`.
  - Contrast ratios quoted in DESIGN.md are claims about the default only. A
    chosen theme is drawn as its author wrote it — that is deliberate and
    PRODUCT.md explains why.
- **On the two pages, put a theme on through `ui/pageTheme.ts` and nowhere
  else.** `applyChromeTheme` is the mechanism, but that file is what owns
  `<html>`: it also sets `data-syntax-theme` and mirrors the chosen id into
  `localStorage`, which is the only synchronous source a page has and therefore
  the only thing standing between a reviewer and a frame of the wrong palette
  on every load. Applying a theme around it leaves the mirror stale and the
  next load boots the previous choice. `App` calls `usePageTheme` once for every
  route; a new route needs nothing. The injected card is not part of this — it
  is handed an id at mount and calls `applyChromeTheme` directly.
- **One order at a time, and the shell picks it.** By default it is
  `treeRows`' `fileOrder`: directories first, then files, counting the way a
  person does. `reviewFiles` sorts by it, so the whole diff and a narrowed one
  are laid out by the same rule without either caller knowing there is one.
  The funnel menu can switch the review to most changed first, and send file
  types to the end of it ("Read last"). Both are one `Arrangement`, laid out
  by `arrange` in `lib/review/readingOrder.ts`, which `Shell` calls once. It
  is remembered for every review and the filters never are; `ARRANGEMENT_KEY`
  says why. `App` reads it (`useStoredArrangement`) before it mounts `Shell`,
  so no review is drawn in folder order and then rearranged: do not move that
  state back into the shell, and do not clear it wholesale from a surface
  that only shows part of it (the tree's line undoes the types it names). Do
  not re-sort at a surface: they disagreed once, and a root-level `README.md`
  came first in the column and last in the tree. Every surface takes the
  shell's order. The walkers (`j`/`k`, `n`/`p`, `Mod+K`, Conversations) get
  the sorted list. The column and the find panel get a `rank` beside the
  folder-ordered list and lay themselves out with `inReadingOrder`, for the
  reason the file filters rule below gives for `hidden`. The tree gets the
  sorted list and the groups read last, which `lastGroupRows` draws at its
  foot. There are **two** trees, the checklist and the find panel's results,
  and `ui/searchRows.ts` defers to `treeRows` (to `flatRows` while the order
  is not the folders') rather than laying its own files out. Their shared
  keyboard is `ui/treeKeys.ts`, for the same reason twice over. A file type is
  `fileType` or a longer `compoundType` (`.spec.tsx`), and `typeMatches` is the
  one test for both, in the filters and in "Read last". A type row's tick is
  `typeShown`, which has to give the answer `passes` gives that type's files;
  change the two together.

- **The rail's two panels must not declare `visibility: visible`.** `FilesView`
  stacks the file tree and the find panel in one grid cell and hides the
  inactive one, the way `.views` does one level out. The *showing* one is left
  to inherit. Declaring it visible overrides the hidden ancestor when the whole
  Files view is hidden, which puts an invisible, fully hit-testable file tree
  over the Conversations view where it silently eats clicks. Only the e2e suite
  caught it; jsdom performs no hit-testing.

- **The find panel downloads every archive, and that is on purpose.** A `.zip`
  is binary to GitHub, so its patch is empty and search could not see inside
  one. `ui/useArchiveIndexes.ts` reads each archive's index so its members are
  searchable, which costs a whole-blob download per side — the only fetching
  any search on this page does. Three rules make it affordable and they are
  stated in that file: never before the diff has arrived, never twice (it
  shares `fileSides`' cache *and its keys*, so a card later paints from cache),
  and never fatal. If you add a container kind, `ParsedEntry` in
  `lib/review/search.ts` is the seam — that module deliberately never says
  "archive".

- **The file filters narrow the column with a set, never with a shorter list.**
  `DiffColumn` keys its viewer on the identity of `files`, so handing it the
  filtered array rebuilds the viewer on every press in the funnel menu: scroll
  gone, and Pierre's own anchoring — which is what keeps the line being read
  still while cards leave above it — never gets to run. The column and the tree
  take the whole list and `hidden` beside it; everything that only walks files
  (`j`/`k`, `Mod+K`, the scope bar) takes `useFileFilter`'s `shown`. The
  e2e test "narrows the column without moving the line being read" is the
  check. The order's `rank` reaches the column the same way, for the same
  reason, and "sorting by most changed…" and "reading a type last…" are its
  checks. A reorder also trips a bug in `CodeView` 1.4.1 that leaves a drawn
  card stranded and pulls every card on screen up. `ui/strandedCards.ts` is
  the repair, and `docs/reference/pierre-diffs-api.md` has the bug; rerun
  those two e2e tests after any Pierre upgrade. The filters' companion rule lives in
  `ui/useFileFilter.ts`: what may leave the screen, and when. The file the
  reviewer is on, a file they have just ticked or resolved, and a file with
  unsent writing on it are never in `hidden` — thread links rely on the first
  to bring a hidden file back — and a filter change moves the reviewer only if
  it is what hides their file. Tests that pin each half are in
  `ui/fileFilter.test.tsx`; change the rule there first.

- **The file icons are generated, like the palettes.** `material-icon-theme` is
  a devDependency and nothing from it ships; `npm run file-icons` writes the
  drawings to `public/file-icons/` and the mapping to `lib/icons/material.ts`.
  Regenerate, do not edit — `lib/icons/material.test.ts` fails when either has
  fallen behind the installed package, and it checks both directions, because a
  table naming a drawing that is not there is a broken `<img>` nobody sees
  until they open that kind of file. The mapping is a dynamic import on
  purpose: it is a quarter of a megabyte, and `ui/useFileIcons.ts` says why it
  must not be on the first paint.

- **Both diff paths hand the page the same patch shape.** Past GitHub's limit
  (300 files or 20,000 lines) the unified diff is a 406 and the files endpoint
  takes over, and its patches are bare hunks. `fallbackPatch` writes the
  `diff --git` header back; without it Pierre parses every file to nothing and
  each card is a header over an empty body. Hand-written fixtures always had the
  header, which is how that went unnoticed: generate fallback fixtures in the
  endpoint's real shape (`e2e/large.spec.ts` does).
- **Large cached values go through `lib/bulk-cache.ts`.** `storage.session` is
  ten megabytes for the whole area, shared with the vault's decrypted token.
  Diffs and blobs go in compressed, inside a budget, least recently used out
  first; a write straight into the area at full size is how one big pull request
  used to fill it and turn every later cache write into a refusal. Anything that
  wipes the area from outside (`forgetCachedReads`) has to `reset()` the bulk
  cache too, or it goes on believing in entries that are gone.
- **A folder's tick is one request per fifty files.** `markFileAsViewed` has no
  bulk form, so `lib/github/viewed-batch.ts` aliases it in one document, and the
  answer is read alias by alias: one refused file is rolled back alone. Route new
  multi-file viewed changes through `setViewedMany`, not a loop over `setViewed`.
- **`lib/` is pure.** No DOM, no `chrome.*`, no network. Two documented
  adapters are excepted: `token-provider.ts` and `settings-store.ts`. This
  boundary is why most of the logic tests in milliseconds under Node.
- **Read `docs/reference/` before touching API code.** It was written against
  real source and the live schema, and it records several behaviours that break
  the obvious implementation (an outdated thread's `line` is `null`; Pierre
  drops an annotation outside a rendered hunk silently; `CodeView` does not
  redraw an item whose `fileDiff` changed). If you change a GraphQL document,
  re-execute it against the live schema and update the reference.
- **`npm run dev` is bare `wxt`**, not `wxt dev` — the latter parses as a root
  directory. Content scripts get no HMR and are absent from the dev manifest
  entirely, so **verify anything touching the injected card against
  `npx wxt build` output**, not against the dev server.
- **Never load `.output/store/` as an unpacked extension.** Load
  `.output/chrome-mv3`. The store build omits the manifest `key` on purpose and
  lives in a directory the release scripts delete and recreate.

## Verifying

```bash
npm test          # vitest: lib (node) + ui and content (jsdom)
npm run typecheck
npm run test:e2e  # builds, then Playwright against the production build
```

The e2e suite drives the real production build in a real Chromium with GitHub
traffic mocked at the service worker. It is the only honest check for anything
touching the content script, the manifest, or the built CSS.
