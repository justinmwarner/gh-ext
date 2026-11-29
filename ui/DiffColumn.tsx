/**
 * The main column: stacked per-file diff cards, in one scroll region.
 *
 * Built on `CodeView` rather than a `FileDiff` per file, because `CodeView`
 * virtualizes the whole stack itself against a single scrollport. A five-
 * hundred-file pull request is the case this has to survive, and mounting five
 * hundred shadow roots is not a way to survive it.
 *
 * Four settings are load-bearing and none of them is a preference:
 *
 * - `disableWorkerPool` — §16.4. Grammars resolve on the main thread anyway,
 *   Vite hands dev workers a `http://localhost` URL that is cross-origin from a
 *   `chrome-extension://` page, and Chrome 148+ crashes the render process
 *   rather than throwing.
 * - **`preferredHighlighter` is never set.** The default is `shiki-js`, which
 *   touches no WebAssembly. WXT emits no CSP key in production builds, so the
 *   `shiki-wasm` path works in dev and dies silently in a shipped extension.
 * - **`disableLineNumbers` is never set.** Line selection is only reachable
 *   through the line-number gutter; without numbers, commenting is unreachable.
 * - `enableGutterUtility` — the familiar "+" affordance. Without it there is a
 *   gutter but nothing to press.
 *
 * This file also owns the obligation `partitionThreads` cannot discharge: it
 * has the parsed patch, so it is the only layer that knows which lines will
 * actually be drawn. Pierre drops an annotation outside a rendered hunk in
 * silence, so every anchor is cross-checked against the real hunk ranges and
 * anything outside them is demoted into the per-file section on the card.
 *
 * `sides` is the second such obligation and the sharper one. The column can be
 * showing a diff between two commits of the pull request rather than the pull
 * request's own, and a thread's line — or a line the reviewer just selected —
 * is numbered against the latter. Where the two disagree, the thread is listed
 * and the composer refuses, because in that case Pierre would draw the
 * annotation rather than drop it, on whatever text happened to be there.
 */

import {
  type CSSProperties,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CodeView } from '@pierre/diffs/react';
import type { CodeViewHandle, CodeViewReactOptions } from '@pierre/diffs/react';
import type {
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  LineAnnotation,
  SelectedLineRange,
} from '@pierre/diffs';
import { RAW, comparisonKind, isRememberedKind, resolveModeForFile } from '@/lib/compare/modes';
import type { FileViewedState } from '@/lib/github/types';
import type { DiffPayload } from '@/lib/messages';
import type { AnchorableSides } from '@/lib/review/diffScope';
import type { AnnotationSide } from '@/lib/review/threads';
import { tailDeficit } from '@/lib/review/columnTail';
import { type WhitespaceDiff, withoutWhitespaceChanges } from '@/lib/review/whitespace';
import {
  type GeneratedRule,
  NO_ATTRIBUTES,
  isGenerated,
} from '@/lib/review/generated';
import { type PostingComment, postsOnPath } from '@/lib/review/posting';
// `DEFAULT_SETTINGS` for its frozen empty pattern list, which is shared rather
// than rebuilt: a fresh `[]` per render would be a new `options` identity and
// so a re-render of every mounted diff.
import { DEFAULT_SETTINGS, type LineDiff } from '@/lib/settings';
import { Composer } from './Composer';
import { FileBody, hasBodyContent } from './FileBody';
import { FileCard } from './FileCard';
import { PostingCard } from './PostingCard';
import { ThreadCard } from './ThreadCard';
import { type ComposerTarget, composerFor } from './composerAnchor';
import {
  AT_REST,
  type CardTop,
  type CurrentFile,
  afterMarkedViewed,
  shouldScrollDiff,
  topmostFile,
} from './currentFile';
import { type BlobRefs, createDiffFilesLoader } from './blobLoader';
import {
  codeViewItems,
  diffGeneration,
  fileBody,
  fileDiffFor,
  fileDiffSignature,
  hunkStops,
  showsTextDiff,
} from './diffItems';
import { HunkNavContext, createHunkCursorStore } from './hunkCursor';
import { carryCursor } from '@/lib/review/hunkNav';
import { inReadingOrder } from '@/lib/review/readingOrder';
import { readCursor, rowFor, rowTop, shadowFor } from './hunkPosition';
import { MoreBelow } from './MoreBelow';
import { releaseStrandedCards } from './strandedCards';
import type { ReviewFile } from './reviewFiles';
import { useReviewSession } from './reviewSession';
import {
  type AnnotationMetadata,
  type ComposerMetadata,
  type FileThreadLayout,
  type ListedThread,
  type PostingMetadata,
  type RenderedLines,
  type ThreadMetadata,
  isRenderedLine,
  layoutThreads,
  renderedLines,
  sourceLines,
} from './reviewThreads';
import { useModeMemory } from './useModeMemory';

/**
 * Reading one file without its whitespace, on demand and never by default.
 *
 * The same shape as expanding context: an affordance on the file the reviewer
 * is actually looking at, not a policy over the pull request. The recompute is
 * a rewrite of GitHub's own patch — see `lib/review/whitespace.ts` — so it
 * costs no request, which is why it can be instant and per file at all.
 *
 * The rule this obeys, and the reason it is safe: **GitHub's patch stays the
 * authority on where a comment goes.** `layouts` below is built from
 * `fileDiffFor(file)` — the patch as GitHub sent it — throughout, and the
 * recomputed geometry is handed in separately as `drawn`, where it can only
 * take an anchor away. Nothing anchored here is anchored *because* of the
 * recompute, so no comment can move; some become listed instead, which is a
 * failure mode this column already has a surface for.
 */

/**
 * Which of Pierre's two layouts the column draws.
 *
 * The library's own default is `'split'`; ours is `'unified'`, because the
 * reviewer arrived from GitHub's Files-changed tab and that is what it shows.
 * That is a good default and was a bad fixed answer — people hold this
 * preference firmly and hold it both ways, and §B.3 is explicit that moving
 * between the two needs no change to the annotation data, so nothing about
 * comments depends on which one is up.
 */
export type DiffStyle = 'unified' | 'split';

/** Where the file list came from, and whether it was cut short getting here. */
export interface DiffOrigin {
  source: DiffPayload['source'];
  truncated: boolean;
}

/**
 * A request from the Overview to bring one thread into view.
 *
 * `token` rather than a bare id: two jumps to the same thread are two requests,
 * and the second has to act. Nothing here can be derived from `current`, whose
 * whole design is to *stop* repeating itself.
 */
export interface ThreadJump {
  threadId: string;
  token: number;
}

/**
 * A find result, as a journey rather than a call.
 *
 * It used to be `goToLine` on the handle, fired the moment a result was
 * chosen — and that was the bug behind "I have to click it twice". Choosing a
 * result also moves the current file, which starts `reach`: a correcting loop
 * that scrolls to the *top* of the card over many frames. One synchronous
 * scroll to a line cannot win against that, so the first click landed on the
 * file; the second, with the card already at rest and the loop a no-op,
 * reached the line.
 *
 * As a prop with a token it is one journey with two legs instead of two
 * motions racing: reach the card, then find the line inside it. The token is
 * what makes choosing the same result twice a second journey — for the reason
 * {@link ThreadJump} gives.
 */
export interface LineJump {
  path: string;
  side: AnnotationSide;
  line: number;
  token: number;
}

/**
 * What the keyboard needs from the column and cannot express as a prop.
 *
 * Three things, and each is about something only this component holds: the
 * parsed hunks, the viewer's scroll, and Pierre's own line selection.
 */
export interface DiffColumnHandle {
  /** Move to the next hunk (`1`) or the previous one (`-1`), across files. */
  goToHunk(direction: 1 | -1): void;
  /**
   * Take the keyboard.
   *
   * The find panel stays open while its results are walked, and a {@link
   * LineJump} deliberately does not move focus — that is what lets one key step
   * through twenty matches with the diff following. This is the other half: the
   * reviewer has found the line and wants to read around it.
   */
  focusColumn(): void;
  /** Open the composer on whatever the reviewer has selected in the gutter. */
  commentOnSelection(): void;
}

export interface DiffColumnProps {
  files: readonly ReviewFile[];
  diff: DiffOrigin;
  /**
   * Which sides of the diff on screen number their lines the way the pull
   * request's own diff does.
   *
   * Everything anchored to a line consults this: the threads, and the
   * composer. A narrowed diff between two other commits numbers its rows
   * against different files, and a line number that means something else is
   * the one failure here that produces no symptom at all — the annotation
   * renders, on the wrong text.
   */
  sides: AnchorableSides;
  /** The file the review is on, and which surface last moved it. */
  current: CurrentFile;
  /** A different file reached the top of the column. */
  onScrollTo: (path: string) => void;
  /** The Overview asked for a thread. Null until it has. */
  jump?: ThreadJump | null;
  /** Where a find result sends the column, and what it marks when it lands. */
  lineJump?: LineJump | null;
  /**
   * The two commits to read whole files from, for expanding context.
   *
   * Null when there is no base commit to read — an older cached payload — and
   * the column then passes no loader at all, which is the state Pierre already
   * handles by drawing no expander rather than one that always fails.
   */
  blobs?: BlobRefs | null;
  /** Unified or side by side. From the options page — see `Shell`. */
  diffStyle?: DiffStyle;
  /**
   * Which syntax theme to draw the code in. Empty means Pierre chooses.
   *
   * Also decides whether this page keeps overriding Pierre's addition and
   * deletion colours — see `syntaxTheme` in `Shell`, which is where that is
   * explained, because the override lives in CSS rather than here.
   */
  syntaxTheme?: string;
  /**
   * How much of a changed line is picked out inside it. From the options page.
   *
   * Pierre's own `word-alt` is the default here as well as there, so a column
   * mounted without the prop draws what it always drew.
   */
  lineDiff?: LineDiff;
  /**
   * Read every file through the whitespace rewrite rather than GitHub's patch.
   *
   * One flag for the whole column, from the options page. It was a set of
   * paths and a button on each file header, on the argument that two files in
   * one pull request ask different questions — one is a reformat, the next is
   * not. That is still true, and it is not what the reviewer was asking: they
   * wanted the answer to hold across files and across pull requests, and two
   * ways to set the same thing is how you stop being able to tell which one is
   * winning.
   *
   * Every card whose body is drawn this way still says so on its face, which
   * is the guarantee that mattered: nobody reads a shortened diff without
   * being told it is one.
   */
  ignoreWhitespace?: boolean;
  /** Fold away the diff of a file nobody wrote. From the options page. */
  hideGenerated?: boolean;
  /**
   * Paths the reviewer calls generated, on top of the built-in list.
   *
   * Read only while {@link hideGenerated} is on, which is not a convenience:
   * `Settings.generatedPatterns` requires it, because a glob that folds a file
   * away must not be able to start folding without the reviewer having turned
   * the folding on. The `hideGenerated &&` in `flags` is where that holds.
   */
  generatedPatterns?: readonly string[];
  /**
   * What the repository declared about its own generated files.
   *
   * Empty when it declared nothing, which is the ordinary case and is why the
   * patterns exist. Read once per pull request by `useGitAttributes`.
   */
  gitAttributes?: readonly GeneratedRule[];
  /**
   * Files the reviewer's filters leave out of the column, by path.
   *
   * Hidden rather than folded: a folded card keeps its header, and a hidden one
   * has no card and no sections for `J` to land in. `files` stays the whole
   * list all the same, and that is the point of taking a set rather than a
   * shorter array. The viewer's `key` is derived from `files`, so a narrower
   * array would be a new viewer — scroll gone, every measurement gone — for a
   * press in a menu. Held as the same viewer, `CodeView` keeps the reader's
   * place by itself: it anchors on the first element on screen that survives
   * the change before it reconciles the items, and puts that element back
   * where it was.
   *
   * Everything about where a comment goes keeps reading `files` too, for the
   * reason `drawnFiles` gives. Only what is *drawn* is narrowed.
   */
  hidden?: ReadonlySet<string>;
  /**
   * The order to draw the cards in, as each file's place, or null for the
   * order `files` is already in.
   *
   * The shell's choice, applied here rather than made here: while the review
   * is read most changed first, this is that order. A rank beside `files`
   * rather than a re-sorted `files`, for the reason `hidden` gives. The viewer
   * is keyed on the list's identity, so a sorted copy would be a new viewer.
   * Kept as the same viewer, `CodeView` matches the moved items by id and keeps
   * the reader's line where it was while the cards around it change places.
   */
  rank?: ReadonlyMap<string, number> | null;
  /**
   * Put every file back, from the column's own empty state.
   *
   * Only reachable when the filters have hidden everything, which is when the
   * reviewer is furthest from the menu that set them.
   */
  onShowAllFiles?: () => void;
  /**
   * Which file a composer is open on, or null once none is.
   *
   * Said upward because the shell decides what the filters hide, and a file
   * with an open composer is one they must not: the words in it are the
   * reviewer's, and a composer whose card has gone from the column is writing
   * the reviewer can no longer see or send.
   */
  onComposing?: (path: string | null) => void;
  ref?: Ref<DiffColumnHandle>;
}

/**
 * Why a card's body is not being drawn.
 *
 * Two rules with one shape, so one control can undo either — see `held`.
 */
export type HeldBack = 'generated' | 'whitespace';

// The second type parameter is caret metadata, added in 1.4.0 for the editor
// this page does not use: no item is ever handed `edit`, and `createEditor` is
// not on the React options at all. `undefined` is what the components
// themselves default it to; only the exported aliases require it spelled out.
/**
 * A rich comparison gets the whole card, rather than one split column of it.
 *
 * A rich card hands Pierre an empty diff (`emptyDiffFor` in `diffItems.ts`), so
 * in split view both columns hold nothing but the file-level annotation the
 * body is slotted into — and Pierre sizes annotation content to a single
 * column. Measured on the fixture, a rendered Markdown document drew 405px
 * inside an 880px card, beside a 440px column containing nothing at all. None
 * of these comparisons is a two-column diff; an image's own side-by-side is
 * laid out inside `.image-compare`. So the pair collapses to one.
 *
 * The selector is what keeps this off ordinary diffs. `-1,-1` is Pierre's file
 * level (§B.2), and `:only-child` is the load-bearing half: a *text* diff can
 * carry a file-level annotation too — unanchored threads, the whitespace
 * notice — and its columns hold its lines as well, which are the diff the
 * reviewer asked for.
 *
 * Delivered through `unsafeCSS` because every element it names is inside the
 * `diffs-container` shadow root, which the page stylesheet cannot reach. That
 * is the library's own door for this (§E.6) and it ships inside `@layer
 * unsafe`, the highest layer, so it wins without a specificity argument.
 * §E.6 also warns that structural selectors are the fragile kind across Pierre
 * versions: if a future release moves the annotation, this stops matching and
 * the body goes back to half a card. It does not break anything else.
 */
/**
 * What a row wears once a find result has landed on it.
 *
 * Its own constant because two places have to agree on the spelling — the
 * effect that sets it and the stylesheet below that draws it — and a typo in
 * either is a highlight that silently never appears.
 */
const FOUND_ATTRIBUTE = 'data-abr-found';

/**
 * The line the reviewer was sent to, lit so it can be found by eye.
 *
 * Amber, and the same amber the result row's `<mark>` uses in the rail: the
 * thing that was highlighted in the panel is highlighted the same colour in the
 * diff, so arriving is recognising rather than re-reading. `--attention-*` is
 * one of the four named roles in DESIGN.md §2 and no fifth is introduced.
 *
 * `!important` because the row already carries an addition or deletion tint
 * from Pierre's own theme layer, and this has to win over it — that tint is the
 * background the mark would otherwise be invisible against. The custom
 * properties resolve: they are inherited from `:root`, and inheritance crosses
 * a shadow boundary even though selectors do not.
 *
 * Delivered through `unsafeCSS` for the reason {@link FULL_WIDTH_RICH_BODY}
 * explains, and kept to one flat attribute selector because §E.6 warns that
 * structural selectors are the fragile kind across Pierre versions.
 */
const FOUND_LINE = /* css */ `
[${'data-abr-found'}] {
  background: var(--attention-subtle-hover) !important;
  box-shadow: inset 0 0 0 1px var(--attention-border);
}
`;

const FULL_WIDTH_RICH_BODY = /* css */ `
pre[data-diff-type="split"]:has([data-content] > [data-line-annotation="-1,-1"]:only-child) {
  grid-template-columns: 1fr;
}

pre[data-diff-type="split"]:has([data-content] > [data-line-annotation="-1,-1"]:only-child) > [data-deletions] {
  display: none;
}
`;

const CODE_VIEW_OPTIONS: CodeViewReactOptions<AnnotationMetadata, undefined> = {
  // The default rather than the answer: the reviewer arrived from GitHub's
  // Files-changed tab, which is unified, and the `diffStyle` prop overrides it.
  diffStyle: 'unified',
  stickyHeaders: true,
  // The "+" in the gutter, and the drag that turns it into a range.
  enableGutterUtility: true,
  enableLineSelection: true,
  unsafeCSS: `${FULL_WIDTH_RICH_BODY}
${FOUND_LINE}`,
};

/**
 * The settings that are not preferences, in one place so a test can hold them
 * to it. Two of them are absences, which a comment cannot enforce and a
 * reviewer cannot see: the failure mode of naming `shiki-wasm` here is a diff
 * column that works all through development and is blank in the shipped
 * extension.
 */
export const CODE_VIEW_SAFE_PROPS = {
  disableWorkerPool: true,
  options: CODE_VIEW_OPTIONS,
} as const;

/**
 * Room to scroll past the last file.
 *
 * `CodeView` sizes its scroll region from the items it has measured, so at
 * maximum scroll the final item's *bottom* is level with the bottom of the
 * scrollport — which puts the top of that card, where all of its controls
 * live, below the fold with nowhere further to scroll. Measured in Chrome: the
 * last card's header sat 23px past the edge with the column already at its
 * limit, and its mode buttons could not be clicked at all.
 *
 * That is latent in any column whose last card has a tall header, and rich
 * comparisons are what made the headers tall. `renderCodeViewFooter` is the
 * library's own answer: a non-virtualized element after the last item, whose
 * height it measures and includes.
 *
 * A module constant rather than an inline arrow because `SlotPortals` memoizes
 * on this callback's identity.
 */
const renderTail = () => <div className="column-tail" aria-hidden="true" />;


const NO_ANNOTATIONS: DiffLineAnnotation<AnnotationMetadata>[] = [];
/** One empty list, so a card with no listed threads never gets a new array. */
const NO_LISTED: readonly ListedThread[] = [];
const NO_LAYOUT: FileThreadLayout = { annotations: NO_ANNOTATIONS, listed: NO_LISTED };

/** Shared, so a file with no comment in flight allocates nothing for one. */
const NO_POSTING: readonly PostingComment[] = [];

/** Nothing hidden, shared so a column with no filters builds no set per render. */
const NO_HIDDEN: ReadonlySet<string> = new Set();
const NO_PATHS: readonly string[] = [];

/**
 * The two questions only the renderer can answer about a hydrated diff.
 *
 * Structural rather than the `FileDiff` class, because the instance handed to
 * `onPostRender` under `CodeView` is a `VirtualizedFileDiff` and neither is
 * exported as a value this module should depend on. Both take a one-based
 * new-file line; there is no deletion-side counterpart in the library.
 */
interface LineProbe {
  /** Is this line on screen *now*, given whatever has been expanded? */
  isLineRenderable(lineNumber: number): boolean;
  /** Expand enough context to put it there. False if it already is. */
  revealLine(lineNumber: number): boolean;
}

const isLineProbe = (value: unknown): value is LineProbe =>
  typeof (value as LineProbe | null)?.isLineRenderable === 'function' &&
  typeof (value as LineProbe).revealLine === 'function';

/** Everything about a thread that decides where — or whether — it anchors. */
const anchorSignature = (thread: {
  id: string;
  line: number | null;
  diffSide: string;
  subjectType: string;
  isOutdated: boolean;
}): string =>
  `${thread.id}#${thread.line ?? 'x'}#${thread.diffSide}#${thread.subjectType}#${thread.isOutdated}`;

/**
 * How many frames a jump from the Overview looks for its thread.
 *
 * It is asking for something that does not exist yet at the moment of the
 * press: the file has to be scrolled to, virtualized in and rendered before
 * that element is in the DOM, and none of that is synchronous.
 *
 * A handful of frames covers it. Giving up quietly after that is the point
 * rather than a concession: a retry with no deadline is a loop that fights a
 * reviewer who has started scrolling on their own, and by then the file scroll
 * has already happened, which is most of the answer.
 */
export const REACH_FRAMES = 8;

/**
 * How long {@link DiffColumn}'s `reach` will keep working on one journey.
 *
 * Twice the budget above, and for a reason that only applies here: most of
 * these frames are spent *watching* rather than scrolling. `reach` corrects the
 * viewer by measurement, and a measurement is only worth anything once the ask
 * that provoked it has been answered — so a round trip is an ask, a wait, a
 * correction and another wait, and the waits are the long part. Measured on the
 * browser fixture, a single `scrollTo` took five frames to show up.
 *
 * Under a third of a second, then, and deliberately not much more. It is a
 * deadline rather than a target — an arrival that holds is what ends almost
 * every journey — but it is also how long the column can spend pulling itself
 * back towards a file, and a reviewer who has started scrolling or reached for
 * a control on the card is entitled to have it stop. It was a full half second
 * for a while, and two browser tests said so: a press on a card's own chip
 * landed on an element the column had moved out from under it.
 */
export const REACH_WINDOW = 16;

/**
 * How many settled frames in the right place end a journey.
 *
 * More than one, because a card can be in the right place and about to be
 * pushed out of it. The archive card in the browser fixture loads its listing
 * from a lazily imported chunk and grows when it arrives, which moves every
 * card under it; a loop that stopped at the first frame that looked right
 * stopped before that and left the file past the tolerance with the card above
 * it at the top. Rendered Markdown and images arrive late for the same reason.
 *
 * Small, though. Every one of these frames is one where the column says nothing
 * about where the reviewer is — `reaching` is still held — so this is bounded
 * by how long the tree can be left out of step rather than by how long a card
 * might take to settle.
 */
export const REACH_HELD = 3;

/**
 * A press on a card's own control, and the card it was made on.
 *
 * A token rather than a bare path, for exactly the reason {@link ThreadJump}
 * carries one: pressing the same card's control twice is two requests, and the
 * second one has to act. A path alone would be the same value both times and
 * the effect that returns the column would not re-run.
 */
interface CardReturn {
  path: string;
  token: number;
}

export function DiffColumn({
  files,
  diff,
  sides,
  current,
  onScrollTo,
  jump = null,
  lineJump = null,
  blobs = null,
  ignoreWhitespace = false,
  hideGenerated = false,
  generatedPatterns = DEFAULT_SETTINGS.generatedPatterns,
  gitAttributes = NO_ATTRIBUTES,
  hidden = NO_HIDDEN,
  rank = null,
  onShowAllFiles,
  onComposing,
  diffStyle = 'unified',
  syntaxTheme = '',
  lineDiff = 'word-alt',
  ref,
}: DiffColumnProps) {
  const session = useReviewSession();
  /**
   * Cards the reviewer has folded or unfolded by hand.
   *
   * A map of overrides rather than a set of the folded, because a card now has
   * a *default* to override: a file whose diff is being withheld arrives folded.
   * A set could not tell "the reviewer opened this one" from "nobody has
   * touched it", and the two have to look different or a folded lockfile would
   * spring shut again on the next render.
   */
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  /**
   * Files the reviewer asked to see in full, in spite of a rule hiding part.
   *
   * The escape hatch, and it has to be per file rather than per rule: "show me
   * this lockfile" is not "stop folding lockfiles", and a reviewer who wants
   * one of them is not asking to undo their own setting for the other nineteen.
   *
   * Unremembered, deliberately. It is a peek at what a rule is holding back, and
   * a peek that outlived the tab would quietly become a second settings system
   * — which is the door `Settings` closed when these moved to the options page.
   */
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * How each file is being compared, for the files the reviewer has moved.
   *
   * Per file rather than per type, because two images in one pull request are
   * answering different questions — one was redrawn and wants side by side, the
   * next moved four pixels and wants the difference blend. A single mode would
   * make each choice undo the last.
   *
   * Markdown is the one kind that argument does not reach, and its mode lives in
   * `modeMemory` instead: there are two modes, and which of them a reviewer
   * wants is a fact about the reviewer rather than about the file. So a Markdown
   * path is never written here, and `changeMode` keeps it that way rather than
   * relying on it — the lookup below reads this map first, so an entry that did
   * get in would outrank the preference and pin one card while its neighbours
   * moved.
   *
   * Sparse, and deliberately not seeded with every file's default. The default
   * is a function of the file, so writing it down would only create a second
   * copy to keep in step with the first — and the file list is replaced
   * wholesale by "changes since my last review", which would leave that copy
   * describing files that are no longer here.
   */
  const [chosenModes, setChosenModes] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [modeMemory, rememberMode] = useModeMemory();
  /**
   * The card the reviewer last pressed a control on, if the column owes it a
   * scroll. Null until one has been pressed, and never cleared afterwards —
   * see the effect below, which reads the token rather than the presence.
   */
  const [returnTo, setReturnTo] = useState<CardReturn | null>(null);
  const [composer, setComposer] = useState<ComposerTarget | null>(null);

  /**
   * Say which file the composer is on, whenever that changes.
   *
   * After the commit rather than during render: the shell's answer is about
   * what to hide, and nothing here draws differently for having told it.
   */
  const composingPath = composer?.path ?? null;
  const tellComposing = useRef(onComposing);
  tellComposing.current = onComposing;
  useEffect(() => {
    tellComposing.current?.(composingPath);
  }, [composingPath]);
  const [unplaceable, setUnplaceable] = useState<string | null>(null);
  const [expansionError, setExpansionError] = useState<string | null>(null);

  /**
   * Which lines the renderer has told us it will actually draw, per file.
   *
   * Expanding unchanged context is invisible in the metadata — `expandedHunks`
   * lives on Pierre's renderer and nothing about `FileDiffMetadata` moves when
   * a hunk grows — so the only honest source for "is line N on screen" is the
   * instance's own `isLineRenderable`. That is asked after each render and the
   * answers accumulate here.
   *
   * Accumulating is sound because expansion only ever grows: `expandHunk` adds
   * to the region and nothing shrinks it short of tearing the renderer down —
   * which is exactly what the remount below does, so these are cleared with it.
   */
  const revealed = useRef(new Map<string, Set<number>>());
  /** Lines already offered to `revealLine`, so a refusal is never retried. */
  const revealAttempted = useRef(new Set<string>());

  /**
   * Forget what the last renderer drew, because it no longer exists.
   *
   * `CodeView` is keyed on the generation, so a new file list tears the whole
   * thing down and rebuilds it collapsed. These two refs outlive that, and a
   * line the old renderer had expanded into view reads as still drawable —
   * so a thread anchored there is emitted as an annotation for a row the new
   * renderer has not got. Pierre keeps that annotation in the DOM but does not
   * display it, and because the thread was not demoted it is left off the
   * per-file list too: the comment is on neither surface, with nothing raised.
   *
   * Done during render rather than in an effect. The layouts memo below reads
   * `revealed` in this same pass, and an effect would let it build one round
   * of annotations from the dead renderer's answers first.
   */
  /**
   * The rewrite, per file, and only while the setting asks for one.
   *
   * Files with no text diff are skipped rather than rewritten to nothing. This
   * did not have to be said when the switch was a button on the card — that
   * button was only drawn where there was a patch to take the whitespace out
   * of — but one setting reaches every file in the pull request, and
   * `withoutWhitespaceChanges('')` is perfectly happy to report that nothing
   * but whitespace changed. On a PNG that is a card announcing its contents
   * were shortened.
   *
   * Computed for every file the rewrite touches, including one the reviewer has
   * opened: it is what the rule *says*, and the card needs that to keep offering
   * the way back. `drawnFiles` is where being opened takes effect.
   */
  const recomputed = useMemo(() => {
    const built = new Map<string, WhitespaceDiff>();
    if (!ignoreWhitespace) return built;
    for (const file of files) {
      if (fileBody(file).kind !== 'diff') continue;
      const rewrite = withoutWhitespaceChanges(file.patch);
      // Only the files it actually shortened. Most files in a pull request have
      // no whitespace-only change in them, and an entry here is what puts the
      // caveat on the card — a caveat on all nineteen files is one nobody reads
      // on the one that needed it.
      if (!rewrite.changed) continue;
      built.set(file.path, rewrite);
    }
    return built;
  }, [files, ignoreWhitespace]);

  /**
   * Which files are being read through a rule, and which rule.
   *
   * Two rules, one shape. They arrive from different places and mean different
   * things, but from the card's point of view they are the same situation —
   * "this body is not what GitHub sent, and here is the word for why" — and
   * giving them one shape is what lets one control undo either.
   *
   * `generated` outranks `whitespace` on a file that is both. It is the more
   * useful sentence: "nobody wrote this" explains the folding on its own, where
   * "every change in it was whitespace" invites the reviewer to wonder what a
   * lockfile is doing reindenting itself.
   *
   * Being opened does not clear this. The card goes on wearing the word while
   * the reviewer reads it, because that word is also the way back.
   */
  const flags = useMemo(() => {
    const built = new Map<string, HeldBack>();
    for (const file of files) {
      // The reviewer's own globs ride along with the built-in list, and only
      // while the setting is on — the `hideGenerated &&` is what makes that
      // true, and it has to stay in front of the call rather than inside it.
      if (hideGenerated && isGenerated(file.path, gitAttributes, generatedPatterns)) {
        built.set(file.path, 'generated');
      } else if (recomputed.has(file.path)) {
        built.set(file.path, 'whitespace');
      }
    }
    return built;
  }, [files, hideGenerated, generatedPatterns, gitAttributes, recomputed]);

  /**
   * The viewed state each card is actually in.
   *
   * The payload's value with this session's own changes over the top, which is
   * the same two-layer read `ViewedCheckbox` does — and it has to be the same
   * one, or a file would fold on a reload and not when it was ticked.
   */
  const viewedNow = useMemo(() => {
    const built = new Map<string, FileViewedState>();
    for (const file of files) {
      built.set(file.path, session.viewed.get(file.path) ?? file.viewedState);
    }
    return built;
  }, [files, session.viewed]);

  /**
   * A file the reviewer has just ticked or unticked answers to the rule again.
   *
   * Without this, marking a file viewed would fold every card except the ones
   * the reviewer had opened by hand — which is most of the ones they are about
   * to tick, because opening a file is how you come to have read it. The
   * override is dropped rather than overwritten, so unticking puts the card
   * back to whatever the rules say rather than to whatever it happened to be
   * doing when it was ticked.
   *
   * During render rather than in an effect. The fold is read in this same
   * pass, and an effect would paint one frame of the card open before folding
   * it — a flinch on the one control whose whole job is to get a finished file
   * out of the way.
   */
  const lastViewed = useRef(viewedNow);
  /** The files ticked viewed in this render, for the scroll that follows. */
  let ticked: readonly string[] = NO_PATHS;
  if (lastViewed.current !== viewedNow) {
    const previous = lastViewed.current;
    lastViewed.current = viewedNow;
    const moved = [...viewedNow]
      .filter(([path, state]) => previous.get(path) !== state)
      .map(([path]) => path);
    if (moved.length > 0) {
      setFolds((current) => {
        if (!moved.some((path) => current.has(path))) return current;
        const next = new Map(current);
        for (const path of moved) next.delete(path);
        return next;
      });
    }
    ticked = moved.filter((path) => viewedNow.get(path) === 'VIEWED');
  }

  /**
   * Folded unless the reviewer said otherwise.
   *
   * Three rules fold a card, and they are the same idea three times: this is
   * not what the reviewer is here to read.
   *
   * A generated file, and a file whose every change turned out to be
   * whitespace, both cost a header's height and nothing more until they are
   * asked for — four thousand lines of lockfile between two files somebody
   * wrote is how a real change gets skimmed past.
   *
   * A file marked viewed is the third, and it is the one that also fires
   * mid-review: ticking the box folds the card on the spot, and a reload finds
   * it folded because GitHub remembers the tick. It is not a persisted
   * interface preference — the one of those is the Markdown mode above, and
   * `ModeSwitcher` argues for why it is allowed to be the only one — it is read
   * off the same state the checkbox draws itself from.
   *
   * A file the rewrite merely *shortened* is not folded. There is still a diff
   * in it worth reading, and it is already marked.
   *
   * **A file with a comment still in flight is not folded either**, and that
   * exception is not symmetry. An entry in `posting` is writing that is on
   * GitHub nowhere; if the post fails, the alert saying so is drawn on that
   * card. Folding it because the reviewer ticked the box on their way past
   * would hide a failure they have no other way to hear about. The fold is
   * only withheld — an explicit press still folds it, because that is a
   * decision rather than a side effect.
   *
   * The reviewer's own fold beats every default both ways, so a card they
   * opened stays open and one they closed stays closed.
   */
  const collapsed = useMemo(() => {
    const built = new Set<string>();
    for (const file of files) {
      const unsent = session.posting.some((entry) => entry.path === file.path);
      const byRule =
        !unsent &&
        (viewedNow.get(file.path) === 'VIEWED' ||
          (!shown.has(file.path) &&
            (flags.get(file.path) === 'generated' ||
              recomputed.get(file.path)?.hunks === 0)));
      if (folds.get(file.path) ?? byRule) built.add(file.path);
    }
    return built;
  }, [files, folds, flags, recomputed, shown, viewedNow, session.posting]);

  /**
   * The list as it is *drawn*, which is the list `files` is not.
   *
   * Only this feeds the renderer. Everything about where a comment goes keeps
   * reading `files`, and the two are kept apart deliberately rather than
   * merged into one list with a flag on it.
   */
  const drawnFiles = useMemo(() => {
    // The prop itself while nothing is being recomputed, which is almost
    // always. `generation` is derived from this array's identity and remounts
    // the viewer when it moves, and `useMemo` is a hint React is entitled to
    // discard — so a mapped copy here would mean a dropped memo could throw
    // away the reviewer's scroll position and every line of context they had
    // expanded, at a moment nothing on screen had changed.
    if (recomputed.size === 0) return files;
    return files.map((file) => {
      // A file the reviewer opened is drawn from GitHub's own patch. That is
      // what the escape hatch has to mean: unfolding a card around a patch that
      // has already lost lines would show them a shorter diff and call it all
      // of it.
      if (shown.has(file.path)) return file;
      const recompute = recomputed.get(file.path);
      return recompute === undefined ? file : { ...file, patch: recompute.patch };
    });
  }, [files, recomputed, shown]);
  const drawnByPath = useMemo(
    () => new Map(drawnFiles.map((file) => [file.path, file])),
    [drawnFiles],
  );

  /**
   * The drawn list, less whatever the filters hide, in the order being read.
   *
   * Taken *after* `drawnFiles` and never folded into it, because `generation`
   * below is derived from `drawnFiles` and must not move when a filter or the
   * order does. See {@link DiffColumnProps.hidden} and
   * {@link DiffColumnProps.rank}. The cards and `J`'s stops are both built from
   * this, so the walk goes down the column in the order it is drawn.
   */
  const visibleFiles = useMemo(
    () =>
      inReadingOrder(
        hidden.size === 0 ? drawnFiles : drawnFiles.filter((file) => !hidden.has(file.path)),
        rank,
      ),
    [drawnFiles, hidden, rank],
  );

  // Derived from the drawn list, so toggling whitespace on one file remounts
  // the viewer exactly as replacing the file list does. It has to: `CodeView`
  // keeps the code it first rendered for an item id, so a new patch under an
  // existing path would leave the old rows on screen under the new header.
  const generation = diffGeneration(drawnFiles);
  const lastGeneration = useRef(generation);
  if (lastGeneration.current !== generation) {
    lastGeneration.current = generation;
    revealed.current.clear();
    revealAttempted.current.clear();
    // The notice names a file, and the file list has just been replaced. It
    // may not even be in the column any more.
    setExpansionError(null);
  }

  /** Bumped when a file hydrates or grows, which is what re-runs the layouts. */
  const [expansion, setExpansion] = useState(0);

  /**
   * Annotation metadata, kept alive across renders and across thread updates.
   *
   * Pierre compares metadata **by reference**. A fresh object per render reads
   * as a changed annotation and rebuilds the row's DOM every time; keyed by
   * thread id rather than by thread object, a resolve does not churn it either.
   */
  const metadata = useRef(new Map<string, ThreadMetadata>());
  const composerMetadata = useRef<ComposerMetadata>({ kind: 'composer' });

  /**
   * Layouts, recomputed per file only when that file's threads moved — or when
   * the diff under them did.
   *
   * Rebuilding every file's annotation array whenever any thread changes would
   * hand `CodeView` a new array for five hundred untouched files and re-render
   * all of them. So the signature is exactly the fields anchoring reads, and
   * anchoring reads two things, not one: the thread, and the hunks it has to
   * fall inside. `fileDiffSignature` is the second half. Without it, switching
   * to "changes since my last review" leaves every thread with the verdict it
   * got against the *full* diff — and one whose line is no longer in any hunk
   * stays an annotation Pierre silently declines to draw.
   *
   * That signature is a *string of mutable state*, not an identity number,
   * because expanding context hydrates the metadata **in place** — the object
   * grows a whole file's worth of lines without ever becoming a different
   * object. And the revealed-line set is folded in beside it, because the one
   * thing hydration does *not* write anywhere is which of those new lines the
   * renderer has been asked to draw.
   */
  /**
   * The two booleans as one string, so the memo below can depend on their
   * values rather than on the object identity the shell rebuilds each render.
   * They belong in the per-file signature too: a file whose threads and hunks
   * have not moved still needs re-laying out when the diff under them stops
   * being the pull request's own.
   */
  const sidesKey = `${sides.additions ? 'a' : ''}${sides.deletions ? 'd' : ''}`;

  const cache = useRef(new Map<string, { signature: string; layout: FileThreadLayout }>());
  const layouts = useMemo(() => {
    const built = new Map<string, FileThreadLayout>();
    for (const file of files) {
      const threads = session.byPath.get(file.path) ?? [];
      const open = revealed.current.get(file.path);
      // The drawn parse is only in the signature, never the anchor: what
      // changes when whitespace starts being ignored is which of these
      // verdicts is still true, not how any of them is reached.
      const drawnFile = drawnByPath.get(file.path);
      const recomputing = drawnFile !== undefined && drawnFile !== file;
      const signature =
        `${fileDiffSignature(file)}#${open?.size ?? 0}#${sidesKey}#` +
        `${recomputing ? fileDiffSignature(drawnFile) : '-'}#` +
        threads.map(anchorSignature).join('|');
      const cached = cache.current.get(file.path);
      if (cached !== undefined && cached.signature === signature) {
        built.set(file.path, cached.layout);
        continue;
      }
      const layout =
        threads.length === 0
          ? NO_LAYOUT
          : layoutThreads(threads, fileDiffFor(file), {
              sides,
              metadata: metadata.current,
              revealed: open,
              // GitHub's patch is the first argument and stays the authority.
              // This is the second gate and can only close.
              ...(recomputing ? { drawn: renderedLines(fileDiffFor(drawnFile)) } : {}),
            });
      cache.current.set(file.path, { signature, layout });
      built.set(file.path, layout);
    }
    return built;
    // `expansion` is not read here — it is what tells React the mutable state
    // above has moved. Pierre hydrates in place and fires no callback a
    // consumer can subscribe to, so a render has to be provoked from the
    // outside or the memo would never be asked the question again.
  }, [files, drawnByPath, session.byPath, expansion, sidesKey]);

  /**
   * Annotation metadata for the comments in flight, kept alive the same way
   * the threads' is.
   *
   * Keyed by the entry's id rather than by the entry, so a post that fails —
   * which rewrites the entry to carry the reason — does not read to Pierre as
   * a different annotation and rebuild the row. The card is already re-rendering
   * to show the error; the row it sits in should not move.
   */
  const postingMetadata = useRef(new Map<string, PostingMetadata>());

  /**
   * Where each comment in flight is drawn, and which cannot be drawn in place.
   *
   * The same three gates `layoutThreads` applies to a thread, for the same
   * reason and with the same consequence for getting it wrong: Pierre discards
   * an annotation outside a rendered hunk in silence, and a failed post that
   * is silently discarded is the reviewer's own writing gone with no message
   * anywhere. Anything that cannot be anchored is listed in the file's body
   * instead — see `FileBody`.
   *
   * Nearly always the first branch. An entry is created from a composer that
   * was open on a visible line moments earlier; it takes changing the diff on
   * screen while a post is in flight, or while a failed one is still sitting
   * there, to reach the second.
   *
   * Kept out of the `layouts` memo above deliberately. That one is cached per
   * file on a signature, and folding a short-lived entry into it would make
   * every post invalidate a thread layout that had not moved.
   */
  const postings = useMemo(() => {
    const built = new Map<
      string,
      {
        annotations: DiffLineAnnotation<AnnotationMetadata>[];
        listed: PostingComment[];
      }
    >();
    if (session.posting.length === 0) return built;

    for (const file of files) {
      const entries = postsOnPath(session.posting, file.path);
      if (entries.length === 0) continue;

      const lines = renderedLines(fileDiffFor(file));
      const open = revealed.current.get(file.path);
      const drawnFile = drawnByPath.get(file.path);
      const drawn =
        drawnFile !== undefined && drawnFile !== file
          ? renderedLines(fileDiffFor(drawnFile))
          : null;

      const annotations: DiffLineAnnotation<AnnotationMetadata>[] = [];
      const listed: PostingComment[] = [];

      for (const entry of entries) {
        // A comment about the file names no line, so there is no row to hang an
        // annotation on. It goes in the body list, which is where its thread
        // will appear once GitHub answers it — not a fallback, the same place.
        // The alternative, skipping it, would take the reviewer's words off the
        // screen for the length of the post, which is the single failure
        // `lib/review/posting.ts` exists to prevent.
        if (entry.anchor.subject === 'file') {
          listed.push(entry);
          continue;
        }

        const side = entry.anchor.side === 'LEFT' ? 'deletions' : 'additions';
        const { line } = entry.anchor;
        // Expanded context counts, exactly as it does for a thread: those rows
        // are on screen and no hunk header says so.
        const shown = (at: RenderedLines): boolean =>
          isRenderedLine(at, side, line) ||
          (side === 'additions' && (open?.has(line) ?? false));

        if (!sides[side] || !shown(lines) || (drawn !== null && !shown(drawn))) {
          listed.push(entry);
          continue;
        }

        let memoized = postingMetadata.current.get(entry.id);
        if (memoized === undefined) {
          memoized = { kind: 'posting', postId: entry.id };
          postingMetadata.current.set(entry.id, memoized);
        }
        annotations.push({ side, lineNumber: line, metadata: memoized });
      }

      built.set(file.path, { annotations, listed });
    }
    return built;
    // `expansion` for the same reason as above: hydration rewrites the parsed
    // diff in place, so only a provoked render asks this question again.
  }, [files, drawnByPath, session.posting, expansion, sidesKey]);

  const annotationsByPath = useMemo(() => {
    const built = new Map<string, DiffLineAnnotation<AnnotationMetadata>[]>();
    for (const [path, layout] of layouts) {
      const inFlight = postings.get(path)?.annotations ?? NO_ANNOTATIONS;
      const composing = composer !== null && composer.path === path;
      // The untouched array whenever there is nothing to add to it. A fresh
      // one for a file that did not move re-versions the item and re-renders
      // the whole card.
      built.set(
        path,
        inFlight.length === 0 && !composing
          ? layout.annotations
          : [
              ...layout.annotations,
              ...inFlight,
              ...(composing
                ? [
                    {
                      side: composer.side,
                      lineNumber: composer.lineNumber,
                      metadata: composerMetadata.current,
                    },
                  ]
                : []),
            ],
      );
    }
    return built;
  }, [layouts, postings, composer]);

  /**
   * The mode every file is actually in, resolved rather than stored.
   *
   * `resolveModeForFile` is what makes the sparse map above safe: a file the
   * reviewer never touched gets its default, and a stored mode that the file no
   * longer offers — the list was replaced, a path that used to be a PNG is now
   * a CSV — falls back to the default rather than rendering a control the file
   * does not have.
   */
  const modes = useMemo(() => {
    const built = new Map<string, string>();
    for (const file of files) {
      // Per-file first, then the remembered preference for the kind, then the
      // file's own default. A remembered mode the file cannot offer — a one-sided
      // `.md`, where `markdown:rendered` is `needsBothSides` — falls back inside
      // `resolveModeForFile` rather than here.
      const chosen = chosenModes.get(file.path) ?? modeMemory[comparisonKind(file)];
      built.set(file.path, resolveModeForFile(file, chosen));
    }
    return built;
  }, [files, chosenModes, modeMemory]);

  /**
   * Record that a card's own control was pressed, so the column can go back to
   * it once the press has been rendered.
   *
   * Recorded rather than acted on, and the distance between the two is the
   * whole point: the height of the card under the reviewer's finger changes in
   * the same commit as the press, so nothing measured here would be measuring
   * the column they are about to be looking at. The effect below does the
   * scrolling, after that commit. Stable, because both callers are memoized
   * against the renders this column does per keystroke elsewhere.
   */
  const returnToCard = useCallback((path: string) => {
    setReturnTo((previous) => ({ path, token: (previous?.token ?? 0) + 1 }));
  }, []);

  const changeMode = useCallback(
    (path: string, mode: string) => {
      const pressed = files.find((file) => file.path === path);
      const kind = pressed === undefined ? 'none' : comparisonKind(pressed);

      // Before the branch, because both branches are the same press. A
      // remembered kind moves every Markdown card in the column, and the card
      // the reviewer is owed is still the one they pressed rather than the
      // first of the set that moved with it.
      returnToCard(path);

      if (isRememberedKind(kind)) {
        // The press is a preference rather than a choice about this one file, so
        // the per-file entries for the kind are forgotten: left in place they
        // would outrank the preference and the other cards would not move.
        setChosenModes((previous) => {
          const next = new Map(previous);
          for (const file of files) {
            if (comparisonKind(file) === kind) next.delete(file.path);
          }
          return next;
        });
        rememberMode(kind, mode);
        return;
      }

      setChosenModes((previous) => {
        const next = new Map(previous);
        next.set(path, mode);
        return next;
      });
    },
    [files, rememberMode, returnToCard],
  );

  /**
   * Which cards have something to put in a body besides a comparison.
   *
   * Kept out of `codeViewItems` because both halves of the answer live in this
   * component's state, and handed in as a set so that module stays a pure
   * function of its arguments. A file that is not in here and not in a rich
   * mode gets no annotation at all — an unfilled annotation host is a strip of
   * empty space between the header and the first hunk, on every file.
   */
  const withBody = useMemo(() => {
    const built = new Set<string>();
    for (const file of drawnFiles) {
      const listed = layouts.get(file.path)?.listed ?? NO_LISTED;
      const unplaceable = postings.get(file.path)?.listed ?? NO_POSTING;
      if (hasBodyContent(listed, unplaceable)) built.add(file.path);
    }
    return built;
  }, [drawnFiles, layouts, postings, recomputed]);

  const items = useMemo(
    () => codeViewItems(visibleFiles, collapsed, annotationsByPath, modes, withBody),
    [visibleFiles, collapsed, annotationsByPath, modes, withBody],
  );

  /**
   * How much slack the tail needs, decided before the column has rendered.
   *
   * It has to be decided here rather than measured later: `CodeView` takes the
   * footer's height once, when it mounts, and never looks again — so a tail
   * that grew as the rich comparisons arrived would be ignored, and the core
   * would go on clamping scroll to the stale number. `lib/review/columnTail.ts`
   * has the two library facts behind that and the measurements.
   *
   * Counted off the same predicate `codeViewItems` collapses on, because they
   * are the same cards: the ones whose header carries a comparison the metric
   * knows nothing about.
   *
   * Over every drawn file, hidden ones included. The footer is measured once, at
   * mount, and the viewer outlives every filter change, so this has to cover
   * whichever files come back — and slack is the harmless direction to be
   * wrong in. Too little is a last card whose controls cannot be reached.
   */
  const tailSlack = useMemo(
    () =>
      tailDeficit(
        drawnFiles.filter((file) => !showsTextDiff(file, modes.get(file.path) ?? RAW.id))
          .length,
      ),
    [drawnFiles, modes],
  );
  // GitHub's files, not the drawn ones. The card reports the pull request's
  // own counts and the composer seeds suggestions from the patch GitHub sent,
  // and neither should change because a hunk was hidden from the screen.
  const byPath = useMemo(
    () => new Map(files.map((file) => [file.path, file])),
    [files],
  );

  const viewer = useRef<CodeViewHandle<AnnotationMetadata, undefined>>(null);

  /**
   * Release any card `CodeView` left drawn out of view after a new item list.
   *
   * A reorder can strand one, and a stranded card moves every card on screen
   * up by its height; `strandedCards.ts` has the library bug in full. A layout
   * effect, so it runs after the wrapper's own layout effect, which has already
   * drawn the new list, and before the browser paints it.
   */
  useLayoutEffect(() => {
    releaseStrandedCards(viewer.current?.getInstance());
  }, [items]);
  const scroller = useRef<HTMLDivElement>(null);
  /** The column itself, so `focusColumn` has something to hand the keyboard to. */
  const column = useRef<HTMLElement>(null);
  /** The row a find result last landed on, so the next one can unmark it. */
  const found = useRef<HTMLElement | null>(null);
  const headers = useRef(new Map<string, HTMLElement>());

  /**
   * Where the cards are, measured rather than counted.
   *
   * `CodeView` keeps its item offsets private, so the answer comes from where
   * the mounted card headers actually are. Virtualization means only the
   * headers near the viewport exist, which is exactly the set that could be at
   * the top of it.
   *
   * Three callers, and they have to measure the same way: one reports which
   * file the reviewer is looking at, one asks whether a file the column was
   * told to go to has arrived, and a fold asks whether the card it is folding
   * is the one being read. Two spellings of "where is this card" would let the
   * column decide it had arrived somewhere it was not about to report.
   */
  const cardTops = useCallback((): CardTop[] => {
    const container = scroller.current;
    if (container === null) return [];

    const origin = container.getBoundingClientRect().top;
    const tops: CardTop[] = [];
    for (const [path, node] of headers.current) {
      if (!node.isConnected) continue;
      tops.push({ path, top: node.getBoundingClientRect().top - origin });
    }
    return tops;
  }, []);

  /**
   * Marking the file being read viewed goes on to the next file.
   *
   * GitHub's behaviour, and {@link afterMarkedViewed} has the rule. Until this,
   * a tick folded the card and left the scroll to `CodeView`, which holds the
   * next card still: the next file stayed wherever it had been on screen,
   * often well down it, with the end of the file before filling the space
   * above. Where a reviewer ended up depended on how far into the file they
   * had been, which is why it felt random.
   *
   * Measured here, during render, because this is the last moment the column
   * is still laid out the way it was when the box was ticked. The fold is
   * committed with this render, and by any effect the folded card has already
   * moved and the question has a different answer. A tick reaches the column
   * from the card's box, a tree row, a whole folder and `v`, and every one of
   * them arrives here as a new viewed map, so asking here covers them all.
   *
   * Only for a file that actually folded. One with a comment still posting is
   * kept open, so its failure has somewhere to be said, and scrolling past it
   * would hide that failure just as surely as folding it. The scroll itself is
   * a {@link returnToCard}, which tells the shell too, so the tree and `j`
   * move on with the column rather than staying on the file just ticked.
   */
  if (ticked.length > 0) {
    const folded = new Set(ticked.filter((path) => collapsed.has(path)));
    const next =
      folded.size === 0
        ? null
        : afterMarkedViewed(
            cardTops(),
            visibleFiles.map((file) => file.path),
            folded,
          );
    if (next !== null) returnToCard(next);
  }

  /**
   * Fold or unfold one card, whatever it was doing before.
   *
   * Written against the *effective* state rather than the override, so the
   * first press on a withheld card opens it rather than recording "fold this
   * one" on something already folded and appearing to do nothing.
   *
   * **Folding the file being read comes back to it.** That file's header is
   * pinned over rows the reviewer has scrolled past, and `CodeView` answers
   * the fold by holding the *next* file still — so the header they pressed
   * dropped out from under the pointer, hundreds of pixels down, and the top
   * of the column filled up with the end of the file before it: the one they
   * had already read. Measured in Chrome at 446px down on the fixture; this
   * puts the card back at the top, where going to a file leaves one. The name
   * being the whole width of the row made this the common way to put a file
   * away rather than a corner of the chevron.
   *
   * Only that file. A card folded from further down the screen stays where it
   * is and the next one closes up beneath it, which is already right, and
   * scrolling it to the top would be a jump nobody asked for.
   */
  const toggleCollapsed = useCallback(
    (path: string) => {
      const open = !collapsed.has(path);
      setFolds((previous) => new Map(previous).set(path, open));
      if (open && topmostFile(cardTops()) === path) returnToCard(path);
    },
    [collapsed, cardTops, returnToCard],
  );

  /**
   * Show one file as GitHub has it, or put the rule back.
   *
   * The one control for both rules. On a generated file it unfolds the card; on
   * a whitespace one it restores GitHub's patch, which for a file that was
   * nothing but whitespace also gives it a body again. Either way the fold
   * override is dropped, because it was recorded against a card that was
   * describing something else.
   */
  const toggleShown = useCallback(
    (path: string) => {
      setShown((previous) => {
        const next = new Set(previous);
        if (!next.delete(path)) next.add(path);
        return next;
      });
      setFolds((previous) => {
        if (!previous.has(path)) return previous;
        const next = new Map(previous);
        next.delete(path);
        return next;
      });
      returnToCard(path);
    },
    [returnToCard],
  );

  const registerHeader = useCallback((path: string, node: HTMLElement | null) => {
    if (node === null) headers.current.delete(path);
    else headers.current.set(path, node);
  }, []);

  /**
   * A gutter gesture, turned into somewhere to write.
   *
   * Held in a ref so the `options` object below can be built once. A new
   * options identity on every render makes `CodeView` re-render every mounted
   * diff, which is the opposite of what virtualizing them was for.
   */
  const openComposer = useRef((path: string, range: SelectedLineRange) => {});
  openComposer.current = (path, range) => {
    const target = composerFor(path, range, sides);
    if (target === null) {
      // Nothing on screen to attach even the explanation to. Saying so here is
      // the alternative to posting `line: NaN` and reporting an opaque 422.
      setComposer(null);
      setUnplaceable(
        'That line selection could not be read, so there is nowhere to put a ' +
          'comment. Try selecting the lines again.',
      );
      return;
    }
    setUnplaceable(null);
    setComposer(target);
  };

  const closeComposer = useCallback(() => {
    setComposer(null);
  }, []);

  /**
   * Hunk navigation, as an index into every hunk in the column.
   *
   * Flattened across files so `J` runs off the end of one file into the next,
   * which is how a pull request is read. The cursor is re-anchored whenever it
   * has drifted away from the file the reviewer is actually on — they may have
   * arrived by `j`, by the tree, or by scrolling — so `J` always means "the
   * next hunk from here" rather than "the next hunk from wherever I last was".
   */
  // Over the drawn list: `J` has to land on hunks that are on screen, and a
  // hunk the recompute took away is not one of them. Collapsed cards are
  // excluded for the stronger version of the same reason — a collapsed item
  // renders no rows at all, so a stop inside one is a destination `scrollTo`
  // cannot reach, and `J` stepped into it and landed on nothing. A hidden card
  // is the strongest version: it is not an item at all.
  const stops = useMemo(() => hunkStops(visibleFiles, collapsed), [visibleFiles, collapsed]);
  const hunkCursor = useRef(-1);
  const currentPath = useRef(current.path);
  currentPath.current = current.path;

  /**
   * The cursor, made subscribable for the three surfaces that draw it.
   *
   * The ref above stays: it is what `goToHunk` steps, and it must go on being
   * writable without a render. This is the same number published, and the
   * store is deliberately not React state — `ui/hunkCursor.ts` has the
   * argument, and it is the same one `handleScroll` already makes about
   * reporting the current file.
   */
  const cursorStore = useRef(createHunkCursorStore()).current;

  /**
   * A jump to a section is in flight, and how to stop it.
   *
   * The same idea as `reaching` one layer down, and for the same reason: while
   * a jump is travelling, the scroll it causes must not be read back as "where
   * the reviewer is". Without it the two writers of the cursor fight — a jump
   * sets the target, the scroll it triggered reports the section still under
   * the fold, and `J` pressed twice oscillated between two sections instead of
   * walking down the file.
   */
  const landing = useRef(0);
  const landingFrame = useRef(0);

  // A new stop list invalidates every index into the old one, so the section
  // the cursor is on is looked up again rather than dropped: a card folding or
  // a filter taking a file out moves the section without leaving it, and `J`
  // pressed across that change used to re-land where it had just been.
  const lastStops = useRef(stops);
  useEffect(() => {
    const index = carryCursor(lastStops.current, stops, hunkCursor.current);
    lastStops.current = stops;
    hunkCursor.current = index;
    cursorStore.set({ stops, index });
  }, [stops, cursorStore]);

  /**
   * Go to one section by absolute index, and say so.
   *
   * Split out from `goToHunk` rather than folded into it: stepping decides
   * *which* section, and this is what puts the reviewer on it. Two spellings
   * of "put the reviewer on stop N" would be two chances for the cursor the
   * surfaces read to disagree with the scroll they are describing.
   */
  const landOn = useCallback(
    (next: number) => {
      const stop = stops[next];
      if (stop === undefined) return;

      hunkCursor.current = next;
      // Published before the scroll rather than after it: the scroll is
      // asynchronous and fires `handleScroll` all the way along, and the
      // surfaces should name the destination for that whole journey rather
      // than narrate the cards it passes over.
      cursorStore.set({ index: next, path: stop.path });

      cancelAnimationFrame(landingFrame.current);
      landing.current += 1;

      /**
       * Ask, measure, correct — the shape `reachTo` uses for whole cards.
       *
       * One ask is not enough, and the failure is not a rounding error.
       * `scrollTo` resolves a line through the same item offsets that are
       * wrong about our card headers, and measured in Chrome against the
       * production build it frequently **does not move the column at all**:
       * pressing `J` advanced the cursor, left the page where it was, and the
       * next press advanced it again. So the residual is measured off the row
       * itself and folded back through `offset`, which the viewer resolves as
       * `item.top - offset` — subtracted, because a row left too far down the
       * scrollport has to be met with a smaller offset.
       *
       * Gives up after {@link REACH_FRAMES} rather than fighting a reviewer
       * who has started scrolling, and stops early once the row is within a
       * pixel of where it was asked to be.
       */
      let offset = 0;
      let attempts = 0;

      const desired = () => {
        const container = scroller.current;
        if (container === null) return null;
        const header = headers.current.get(stop.path);
        const inset = header?.offsetHeight ?? 0;
        return container.getBoundingClientRect().top + inset;
      };

      const ask = () => {
        viewer.current?.scrollTo({
          type: 'line',
          id: stop.path,
          lineNumber: stop.line,
          side: stop.side,
          align: 'start',
          offset,
        });
      };

      const settle = () => {
        const want = desired();
        const got = rowTop(headers.current, stop.path, stop.line);

        // Not drawn yet, or nothing to measure against. The viewer's own
        // answer is the only thing that can bring the row in.
        if (want === null || got === null) {
          attempts += 1;
          if (attempts < REACH_FRAMES) {
            landingFrame.current = requestAnimationFrame(settle);
          } else {
            landing.current = Math.max(landing.current - 1, 0);
          }
          return;
        }

        const residual = got - want;
        if (Math.abs(residual) < 1 || attempts >= REACH_FRAMES) {
          landing.current = Math.max(landing.current - 1, 0);
          return;
        }

        offset -= residual;
        ask();
        attempts += 1;
        landingFrame.current = requestAnimationFrame(settle);
      };

      ask();
      landingFrame.current = requestAnimationFrame(settle);
    },
    [stops, cursorStore],
  );

  const goToHunk = useCallback(
    (direction: 1 | -1) => {
      if (stops.length === 0) return;

      const path = currentPath.current;
      const cursor = hunkCursor.current;
      const anchored = cursor >= 0 && (path === null || stops[cursor]?.path === path);

      let next: number;
      if (anchored) {
        next = Math.min(Math.max(cursor + direction, 0), stops.length - 1);
      } else {
        // Land on the current file's first hunk rather than stepping from a
        // position that has nothing to do with where the reviewer is.
        const first = stops.findIndex((stop) => stop.path === path);
        next = first === -1 ? (direction > 0 ? 0 : stops.length - 1) : first;
      }

      landOn(next);
    },
    [stops, landOn],
  );

  /** What the rail and the two header buttons are handed. Stable per stop list. */
  const nav = useMemo(
    () => ({ store: cursorStore, step: goToHunk }),
    [cursorStore, goToHunk],
  );

  useImperativeHandle(
    ref,
    (): DiffColumnHandle => ({
      goToHunk,

      focusColumn() {
        // `preventScroll`, because this is called in the same breath as a jump
        // to a line: focusing an element normally scrolls it into view, and the
        // element here is the whole column, whose top is nowhere near the line
        // the reviewer asked for. It would undo the journey it was meant to
        // follow.
        column.current?.focus({ preventScroll: true });
      },

      commentOnSelection() {
        const selection = viewer.current?.getSelectedLines() ?? null;
        if (selection === null) {
          setComposer(null);
          setUnplaceable(
            'Nothing is selected, so there is no line to comment on. Select ' +
              'one or more lines in the number gutter first, or use the "+" ' +
              'that appears there.',
          );
          return;
        }
        openComposer.current(selection.id, selection.range);
      },
    }),
    [goToHunk],
  );

  /**
   * What a rendered file has to say about itself, once per render pass.
   *
   * This is the only channel there is. Pierre hydrates the metadata in place
   * and fires no hydration or expansion callback a consumer of `CodeView` can
   * subscribe to — `onHunkExpand` is wired to the library's own handler and is
   * not on the options a consumer can set — so `onPostRender` is where the
   * question gets asked, and the instance it hands over is what answers it.
   */
  const noticeExpansion = useRef(
    (path: string, fileDiff: FileDiffMetadata, probe: LineProbe) => {},
  );
  noticeExpansion.current = (path, fileDiff, probe) => {
    // A partial diff draws exactly its hunks, which the layout already knows.
    if (fileDiff.isPartial) return;

    const threads = session.byPath.get(path) ?? [];
    if (threads.length === 0) return;

    const drawn = renderedLines(fileDiff);
    let open = revealed.current.get(path);
    let grew = false;

    for (const thread of threads) {
      const line = thread.line;
      // Only the additions side, and only threads with a live line: those are
      // the ones `isLineRenderable` can be asked about at all.
      if (line === null || thread.diffSide !== 'RIGHT' || thread.subjectType !== 'LINE') {
        continue;
      }
      if (isRenderedLine(drawn, 'additions', line) || open?.has(line) === true) continue;

      if (probe.isLineRenderable(line)) {
        if (open === undefined) {
          open = new Set<number>();
          revealed.current.set(path, open);
        }
        open.add(line);
        grew = true;
        continue;
      }

      // Still collapsed. Ask once for it to be drawn: the reviewer has already
      // chosen to expand this file, and a comment sitting invisibly in the
      // middle of the context they just revealed is the exact failure the
      // per-file list exists to prevent.
      const attempt = `${path} ${line}`;
      if (revealAttempted.current.has(attempt)) continue;
      revealAttempted.current.add(attempt);
      probe.revealLine(line);
    }

    // Only when something actually moved. This runs after every render of
    // every mounted file, and an unconditional bump would be a render loop.
    if (grew) setExpansion((count) => count + 1);
  };

  /**
   * The loader, rebuilt only when the two commits move.
   *
   * Keyed on a string rather than on `blobs` itself because the caller builds
   * that object inline; a new identity per render would hand `CodeView` new
   * options every render and re-render every mounted diff.
   */
  const refsKey =
    blobs === null
      ? ''
      : `${blobs.pr.owner}/${blobs.pr.repo}/${blobs.pr.number}@${blobs.baseSha}..${blobs.headSha}`;
  const refs = useRef(blobs);
  refs.current = blobs;
  const loadDiffFiles = useMemo(() => {
    if (refs.current === null) return null;
    const load = createDiffFilesLoader(refs.current, (_path, reason) => {
      setExpansionError(reason);
    });
    // Wrapped so a success can clear the notice. It was only ever set, never
    // unset, so one file that could not be expanded — a binary base side, say
    // — left "…cannot be expanded because the file is not text" at the top of
    // the column for the rest of the session, naming a file the reviewer had
    // long since scrolled past, and reading as a live failure of whatever they
    // were looking at now. The loader rethrows after reporting, so this line
    // is reached only when the expansion actually worked.
    return async (fileDiff: Parameters<typeof load>[0]) => {
      const loaded = await load(fileDiff);
      setExpansionError(null);
      return loaded;
    };
  }, [refsKey]);

  const options = useMemo<CodeViewReactOptions<AnnotationMetadata, undefined>>(
    () => ({
      ...CODE_VIEW_OPTIONS,
      // Rebuilding `options` re-renders every mounted diff, which is exactly
      // what changing the layout has to do and the reason this is in the
      // dependency list rather than read through a ref.
      diffStyle,
      // Named rather than left out. Pierre's default is `word-alt` and so is
      // ours, but leaving it absent would mean the reviewer's `char` or `none`
      // never reaching it — and §16's worker-pool note is why it can be said
      // here at all: `lineDiffType` is one of the four options a live pool
      // would own, and `CODE_VIEW_SAFE_PROPS` turns the pool off.
      lineDiffType: lineDiff,
      // Omitted rather than passed empty. Pierre falls back to its own
      // light/dark pair only when the key is absent, so an empty string here
      // would be a theme named '' and nothing would highlight.
      ...(syntaxTheme === '' ? {} : { theme: syntaxTheme }),
      // Present only when there is somewhere to load from. Its mere presence
      // is what makes Pierre draw an expander at all, so an always-present
      // loader that always failed would be worse than none.
      ...(loadDiffFiles === null ? {} : { loadDiffFiles }),
      onGutterUtilityClick(range: SelectedLineRange, context: { item: { id: string } }) {
        openComposer.current(context.item.id, range);
      },
      onPostRender(_node: HTMLElement, instance: unknown, phase: string, context: unknown) {
        // 'unmount' fires whenever virtualization recycles an item out of the
        // window. Nothing to read from an instance that is being torn down.
        if (phase === 'unmount' || !isLineProbe(instance)) return;

        const record = context as {
          type?: unknown;
          item?: { id?: unknown; fileDiff?: FileDiffMetadata };
        };
        if (record.type !== 'diff') return;
        const path = record.item?.id;
        const fileDiff = record.item?.fileDiff;
        if (typeof path !== 'string' || fileDiff === undefined) return;

        noticeExpansion.current(path, fileDiff, instance);
      },
    }),
    [loadDiffFiles, diffStyle, syntaxTheme, lineDiff],
  );

  /** The source text under the composer's selection, for the suggestion button. */
  const composerLines = useMemo((): readonly string[] => {
    if (composer === null || composer.anchor === null) return [];
    const file = byPath.get(composer.path);
    if (file === undefined) return [];
    const { anchor } = composer;
    return sourceLines(
      fileDiffFor(file),
      anchor.side,
      anchor.startLine ?? anchor.line,
      anchor.line,
    );
  }, [composer, byPath]);

  const renderAnnotation = useCallback(
    (
      annotation:
        | LineAnnotation<AnnotationMetadata>
        | DiffLineAnnotation<AnnotationMetadata>,
      item: CodeViewItem<AnnotationMetadata>,
    ) => {
      const meta = annotation.metadata;
      if (meta.kind === 'thread') return <ThreadCard threadId={meta.threadId} />;
      if (meta.kind === 'posting') return <PostingCard postId={meta.postId} />;
      // Which file this is comes from the item rather than from the metadata,
      // so one frozen `{ kind: 'body' }` can be shared by every card.
      if (meta.kind === 'body') {
        const file = byPath.get(item.id);
        if (file === undefined) return null;
        return (
          <FileBody
            file={file}
            mode={modes.get(file.path) ?? RAW.id}
            unanchored={layouts.get(file.path)?.listed ?? NO_LISTED}
            posting={postings.get(file.path)?.listed ?? NO_POSTING}
            blobs={blobs}
            /* Derived from `sidesKey` rather than read off `sides`, which is a
               fresh object every render — and this callback's identity decides
               whether Pierre rebuilds every annotation row under it. */
            anchorable={sidesKey === 'ad'}
            /* Handed down because a rich body can mount a diff of its own — a
               notebook cell, a re-indented JSON document — and such a diff
               themes and lays itself out from its own options rather than from
               the ones above. Both are in the dependency list below: they are
               the reviewer's settings and move about as often as the options
               page is open, so rebuilding every annotation row when one does is
               the cheap half of a change they can see. */
            syntaxTheme={syntaxTheme}
            diffStyle={diffStyle}
          />
        );
      }
      if (composer === null) return null;
      return (
        <Composer
          path={composer.path}
          anchor={composer.anchor}
          rejection={composer.rejection}
          selectedLines={composerLines}
          onClose={closeComposer}
        />
      );
    },
    [
      composer,
      composerLines,
      closeComposer,
      byPath,
      modes,
      recomputed,
      layouts,
      postings,
      blobs,
      sidesKey,
      syntaxTheme,
      diffStyle,
    ],
  );

  /**
   * The file card, memoized because `SlotPortals` watches this callback's
   * identity as well as the item versions.
   *
   * An inline arrow here defeated both its `memo` and the `useMemo` building
   * its portal list, so every mounted card, thread and composer re-rendered on
   * every render of this column — including every frame of a rail drag.
   *
   * Safe to memoize now, and deliberately was not before: `versionOf` in
   * `diffItems.ts` folds `mode`, `collapsed` and `body` into each item's
   * version, which is the guard rail its comment describes. Without that, a
   * memoized callback would leave the mode buttons changing nothing — silently,
   * one file type at a time.
   */
  const renderHeader = useCallback(
    (item: { id: string }) => {
      const file = byPath.get(item.id);
      if (file === undefined) return null;
      return (
        <FileCard
          file={file}
          collapsed={collapsed.has(file.path)}
          onToggleCollapsed={toggleCollapsed}
          onHeaderRef={registerHeader}
          mode={modes.get(file.path) ?? RAW.id}
          onChangeMode={changeMode}
          whitespace={recomputed.get(file.path) ?? null}
          held={flags.get(file.path) ?? null}
          shown={shown.has(file.path)}
          onToggleShown={toggleShown}
        />
      );
    },
    [
      byPath,
      collapsed,
      toggleCollapsed,
      registerHeader,
      modes,
      changeMode,
      recomputed,
      flags,
      shown,
      toggleShown,
    ],
  );

  const reported = useRef<string | null>(null);
  /**
   * The file a {@link reach} is currently travelling to, if one is.
   *
   * While it is set, the column says nothing about where it is. A scroll it
   * asked for fires `scroll` all the way along, and reporting the cards it
   * passes over is not news — it is the column narrating its own journey. The
   * damage is not the noise: each report arrives back as a move with origin
   * `scroll`, `shouldScrollDiff` is false for that origin, and the effect
   * driving the journey is therefore torn down a few files short of its
   * destination. `n` landed on the file *before* the one holding the first
   * thread, and a tree click on a distant file landed near it rather than on
   * it — which is the same bug wearing two faces.
   *
   * A count rather than a flag, because two journeys overlap. Pressing `n`
   * sets the file *and* the thread: the column scrolls to the card, and the
   * jump below then scrolls to the thread inside it. With one slot between
   * them the first to finish handed the column its voice back while the second
   * was still moving, and the report that got out named the card above the
   * thread — which is exactly the case `block: 'center'` creates.
   *
   * A ref rather than state: it is read inside a scroll handler that must not
   * re-render to find out, and it is written from `requestAnimationFrame`
   * loops that a render would restart.
   */
  const reaching = useRef(0);

  /**
   * The stop list, reachable from a callback that must not be rebuilt when it
   * changes.
   *
   * `handleScroll` is handed to `CodeView` as a prop; a new identity for it on
   * every new file list is a re-render of the viewer for no reason at all.
   */
  const stopsRef = useRef(stops);
  stopsRef.current = stops;

  /**
   * Re-read where the reviewer is, at most once a frame.
   *
   * Throttled because `scroll` fires at frame rate and two hit-tests per event
   * would be two hit-tests per frame at best and several at worst. The store
   * absorbs the repeats after that — most frames land inside the section the
   * previous frame was already in, and `set` is a no-op when nothing moved.
   */
  const cursorFrame = useRef(0);
  const readCursorSoon = useCallback(() => {
    if (cursorFrame.current !== 0) return;
    cursorFrame.current = requestAnimationFrame(() => {
      cursorFrame.current = 0;
      const container = scroller.current;
      if (container === null) return;

      const topmost = topmostFile(cardTops());
      // The card header is pinned over the top of the scrollport, so a probe
      // at the bare top edge hit-tests the header rather than the first row
      // under it. Measured rather than assumed: a card carrying a mode
      // switcher is nearly twice the height of one that is not.
      const inset =
        topmost === null ? 0 : (headers.current.get(topmost)?.offsetHeight ?? 0);
      const reading = readCursor(
        container,
        stopsRef.current,
        topmost,
        inset,
        headers.current,
      );

      // A jump is travelling. Its destination is already published, and the
      // cards it is scrolling past are not news — reading them back here is
      // what made `J` oscillate between two sections instead of walking down
      // the file. `below` is left alone too: it describes a fold that is still
      // moving.
      if (landing.current > 0) return;

      cursorStore.set(reading);
      // The keyboard steps from here as well, and it has to be the same
      // "here". Without this, `J` after a hand scroll stepped from wherever it
      // was last pressed — so a reviewer who had scrolled to the second
      // section of a file and pressed `J` went *backwards* to the first, while
      // the counter above them said they were on the second. Deriving the
      // cursor from the scroll is the whole point of it; leaving the keyboard
      // on a private copy would be two cursors disagreeing in public.
      if (reading.index >= 0) hunkCursor.current = reading.index;
    });
  }, [cardTops, cursorStore]);

  useEffect(
    () => () => {
      if (cursorFrame.current !== 0) cancelAnimationFrame(cursorFrame.current);
    },
    [],
  );

  /**
   * Read the position once on arrival, rather than waiting to be scrolled.
   *
   * A review that has been opened and not yet touched is the most common state
   * this page is in, and it is the state where "12 changes in this file, and
   * you are on the first" is worth the most. Its own effect rather than a line
   * in the one that resets the cursor, because that effect runs far above this
   * declaration and calling forward into it is a temporal dead zone.
   */
  useEffect(() => {
    readCursorSoon();
  }, [stops, readCursorSoon]);

  const handleScroll = useCallback(() => {
    // Inside the `reaching` guard, and that is a correction rather than a
    // detail. It was outside it at first, on the reasoning that the guard is
    // about *reporting* the cards a jump scrolls past while the cursor is only
    // a position to draw. That reasoning is wrong twice over.
    //
    // It breaks the journey. `reachTo` is a measure-and-correct loop whose own
    // comment is explicit that a reading taken mid-flight is either the journey
    // or an error already answered, and folding either in counts it twice.
    // Reading the cursor on the same frames adds synchronous layout to that
    // loop, and measured against the production build it is enough to stop a
    // long jump ever landing — so `reaching` never returns to zero and the tree
    // stops following the diff for the rest of the session. That is exactly the
    // failure `the tree follows a hand scroll again after a jump has landed`
    // exists to catch, and it caught it.
    //
    // And it buys nothing. `landOn` publishes the destination the moment it is
    // asked for, so the counter already names where the reviewer is going for
    // the whole length of the scroll. What the guard suppresses is only the
    // re-reading of cards being passed over, which is noise in both directions.
    if (reaching.current > 0) return;
    readCursorSoon();

    const path = topmostFile(cardTops());
    // Scroll fires at frame rate and most frames are still on the same file.
    // The reducer would absorb the repeats, but only after React had rendered
    // the shell again to find that out.
    if (path === null || path === reported.current) return;
    reported.current = path;
    onScrollTo(path);
  }, [onScrollTo, cardTops, readCursorSoon]);

  /**
   * Bring a card to the top: ask the viewer where it is, then measure and
   * finish the journey ourselves.
   *
   * **Asking twice does not help, and that is the whole shape of this.** The
   * viewer's item offsets are not estimates that improve once it has laid the
   * column out — they are a model that is permanently wrong about us.
   * `computeApproximateSize` sizes every card header from one 44px metric and
   * never measures one (`lib/review/columnTail.ts` has the numbers and the
   * library facts), and ours are 38px folded or open, and 70px on a card whose
   * comparison brings a mode switcher as a second row. So its idea of where an
   * item begins is short by the accumulated shortfall of every header above it.
   * Measured on the browser fixture: the two generated files sat 84px down the
   * scrollport with the card above them at the top, and stayed exactly there
   * when the row was pressed four more times against a settled layout.
   *
   * That was this loop before: ask, be given the same offset, ask again, give
   * up. It was written believing the error was measurement — which is what the
   * library's own documentation suggests, and is true of the *first* frame
   * only. The column reported the reviewer on one file while showing them
   * another, which is a bug the reported one is a single instance of: being
   * generated had nothing to do with it, and every file under a comparison had
   * it.
   *
   * **So the correction is measured, and it is handed back through `offset`.**
   * A frame reads where the card really is, and folds the difference into the
   * `offset` of the next ask — which the viewer resolves as `item.top -
   * offset`, so a residual it cannot see becomes one it cannot get wrong. The
   * viewer is still asked for the first move, because bringing a card that is
   * not drawn into the DOM is the one thing only it can do, and its guess is
   * close enough for that.
   *
   * **A reading taken while the column is still moving is not the error.** It
   * is the error plus however far the journey had left to run, and folding it
   * in overshoots by that much — which is not a small mistake: measured, it
   * put a card at the *bottom* of the scrollport, and the frame after that
   * threw it back. So a residual is believed only when the card has stood in
   * the same place for two frames, and the frames in between are spent
   * watching rather than scrolling. {@link REACH_WINDOW} is sized for that
   * wait.
   *
   * Correcting the scrollport directly was tried first and does not work, for
   * a reason worth writing down. `scrollTo` leaves a *pending* target behind,
   * which `CodeView` re-resolves against its own model on every frame until
   * the scroll position equals it — so a `scrollBy` of the measured residual
   * was dragged back before the next frame, and a card whose neighbour above
   * was still loading finished exactly where it started. Going back through
   * the viewer means one pending target rather than two things pulling, and
   * because the residual is a property of the header model rather than of this
   * particular scroll, a constant offset composes correctly with the viewer's
   * own re-resolution while a card above is still growing.
   *
   * "Arrived" stays `topmostFile(cardTops())` — deliberately the same question
   * `handleScroll` answers, so that arriving means here what it means when the
   * column reports where the reviewer is. Asked before scrolling rather than
   * after, and the order is load-bearing:
   * `CodeView.suspendScrollInteractions` puts `pointer-events: none` on the
   * sticky container for 120ms after *any* scroll, and that container holds the
   * card headers. A card already at the top has nothing to move towards, so a
   * scroll made anyway buys nothing and spends those 120ms making the header's
   * own controls dead to a press.
   *
   * It still gives up after {@link REACH_WINDOW} rather than looping without a
   * deadline, because a retry with no end is a loop that fights a reviewer who
   * has started scrolling on their own.
   */
  /**
   * Take the guard for one journey, and give back a way to release it.
   *
   * Idempotent, because every caller releases twice — once when it arrives or
   * gives up, and once from its effect's cleanup — and a double decrement
   * would unmute the column while the other journey was still running.
   *
   * `reported` is refreshed when the last journey ends rather than left as it
   * was, so the dedupe in `handleScroll` is measuring from the truth. Left
   * stale it would swallow the reviewer's next scroll if that scroll happened
   * to land back on the file the column was on before all this started.
   */
  const hold = useCallback((): (() => void) => {
    reaching.current += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      reaching.current -= 1;
      if (reaching.current === 0) reported.current = topmostFile(cardTops());
    };
  }, [cardTops]);

  const reach = useCallback(
    (path: string, onArrived?: () => void): (() => void) => {
      let frame = 0;
      let attempts = 0;
      let arrived = false;
      const release = hold();
      /**
       * End the journey, and run its second leg if it has one.
       *
       * Fired on both non-cancelled exits — settled *and* timed out — because a
       * line jump has to land either way: a card the loop gave up correcting is
       * still the card the reviewer asked for, and refusing the second leg
       * there would leave them on the file with the line unfound.
       */
      const done = () => {
        release();
        if (arrived) return;
        arrived = true;
        onArrived?.();
      };

      // How far the viewer's idea of this item's top is from where the card
      // actually lands. Accumulated rather than assigned: each reading is the
      // residual left over *after* the last ask was answered.
      let offset = 0;
      let asks = 0;
      // Where the card was when the last ask went out, so that "has the column
      // answered it yet" is a question with an answer. Null while the card is
      // not drawn, which is its own kind of answer.
      let sent: number | null = null;
      // Where it was on the previous frame, so a settled reading can be told
      // apart from one taken mid-journey.
      let before: number | null = null;
      // Consecutive frames the card has been where it belongs and stayed
      // there. What ends the loop.
      let held = 0;

      const ask = (at: number | null) => {
        asks += 1;
        sent = at;
        held = 0;
        viewer.current?.scrollTo({ type: 'item', id: path, align: 'start', offset });
      };

      const settle = () => {
        const tops = cardTops();
        const card = tops.find((entry) => entry.path === path)?.top ?? null;
        const stood = card !== null && before !== null && Math.abs(card - before) < 1;
        const answered = card === null || sent === null || Math.abs(card - sent) >= 1;
        before = card;

        if (topmostFile(tops) === path) {
          held += 1;
          if (held >= REACH_HELD) return done();
        } else if (asks === 0) {
          // The viewer's own answer first, whether or not the card is drawn.
          // A residual read before it has been given is the distance still to
          // travel rather than the error in it — and folding *that* in sent
          // the column a screenful past a file two rows away.
          ask(card);
        } else if (card === null) {
          // Not drawn. The viewer is the only thing that can bring it in, and
          // its offset — wrong as it is about where the card ends up — is
          // close enough to do that.
          ask(null);
        } else if (stood && answered) {
          // Subtracted, because the viewer resolves `start` as `item.top -
          // offset`: a card left too far down the scrollport has to be met
          // with a larger destination, which is a smaller offset.
          offset -= card - AT_REST;
          ask(card);
        } else {
          // Still moving, or the last ask has not landed. Wait. A reading now
          // is either the journey rather than the error, or an error already
          // answered — and folding either in counts it twice. A scroll asked
          // for anyway would also spend another 120ms of the sticky
          // container's pointer events for nothing.
          held = 0;
        }

        attempts += 1;
        if (attempts >= REACH_WINDOW) return done();
        frame = requestAnimationFrame(settle);
      };

      // The first attempt before paint rather than on the next frame, so the
      // common case — a measured card, a neighbour one row away — never draws
      // a frame at the wrong offset.
      settle();
      return () => {
        cancelAnimationFrame(frame);
        // Cancelled rather than finished: release the hold, but do not run a
        // second leg for a journey that was abandoned.
        arrived = true;
        release();
      };
    },
    [cardTops, hold],
  );

  /**
   * Follow the tree — and only the tree.
   *
   * Scrolling because the column scrolled is the other half of the feedback
   * loop the origin exists to break, and `shouldScrollDiff` is where that is
   * decided.
   *
   * On `current` itself rather than on its two primitives, which is a change
   * from how this read for a long time. The note that stood here said the
   * primitives were what kept a state object rebuilt without moving from
   * re-scrolling — and that was right while *any* repeat returned the
   * identical state. `currentFile.ts` now rebuilds only for a press, and a
   * press on the file the reviewer is already on is a request rather than an
   * echo: bring that header back to the top. The primitives cannot see it,
   * because neither of them has changed. The object can.
   */
  const target = current.path;
  const acts = shouldScrollDiff(current);
  useEffect(() => {
    if (!acts || target === null) return;
    return reach(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `current` is the
    // dependency; `acts` and `target` are read off it and listed for clarity.
  }, [current, acts, target, reach]);

  /**
   * A press on a card's own control returns the column to that card.
   *
   * Two controls change the height of the very thing the reviewer's finger is
   * on. `ModeSwitcher` swaps a raw patch for a rendered notebook several times
   * its height, and the whitespace and generated chip hands a folded card its
   * whole diff back. Both used to leave the column wherever that height change
   * had pushed it, which on a long review means the file they just pressed a
   * button on is no longer on screen.
   *
   * The chip was the worse of the two, and for a different reason: `shown`
   * feeds `drawnFiles`, `drawnFiles` feeds `generation`, and `generation` is
   * the viewer's `key` — so the press remounts `CodeView` and scroll goes to
   * zero. Pressing a word on the nineteenth file sent the reviewer to the top
   * of the first.
   *
   * **The remount stays.** The cheaper-looking fix is to hold the key stable
   * across a whitespace toggle, and it is not taken, because the two comments
   * in this file that bear on it disagree: the one on `generation` says
   * `CodeView` keeps the code it first rendered for an item id, and the one on
   * the `key` itself says 1.4.1 draws the new patch and the key now stays for
   * a weaker reason. A test pins the second — "draws the new patch, which is
   * why the remount is no longer load-bearing" — but it pins it about a bare
   * viewer rather than about this column. If the first is still true here,
   * holding the key trades a scroll jump for the old rows left on screen under
   * a header that says they are the whole diff: silent, and about what the
   * reviewer reads rather than about where the page is. Scrolling back is the
   * correct behaviour under either reading, which is the point — it does not
   * need the question settled first.
   *
   * Not done in the callbacks, because the card's new height is committed in
   * the same render as the press. And not done in one shot either: for the
   * chip, `viewer.current` here is a brand-new handle onto a viewer that has
   * not measured its items yet, so the first call resolves the card's offset
   * against estimates. So it is asked again each frame until the column
   * reports that card as the one at the top — the same question `handleScroll`
   * answers, deliberately, so "arrived" means what it means everywhere else —
   * and gives up after {@link REACH_FRAMES} rather than fighting a reviewer
   * who has started scrolling themselves.
   *
   * The feedback loop in `currentFile.ts` is left alone on purpose. The column
   * reports the card it is going to with origin `scroll`, the tree selects it,
   * and nothing scrolls back: that is the loop working, and it is how the tree
   * stays in step with a column that moved without it.
   *
   * A tick on the file being read comes through here too, and is the one
   * caller that goes somewhere else: it returns the column to the *next* card
   * rather than the pressed one. See the tick, above {@link toggleCollapsed}.
   */
  const returnPath = returnTo?.path ?? null;
  const returnToken = returnTo?.token ?? 0;
  const tellScrolled = useRef(onScrollTo);
  tellScrolled.current = onScrollTo;
  useEffect(() => {
    if (returnPath === null) return;
    // Said out loud, because the journey will not say it. `reach` mutes
    // `handleScroll` for as long as it runs and then takes wherever it landed
    // as already reported, so a card brought to the top this way was never
    // reported at all: the tree stayed on the file before. A mode switched on
    // a card further down hit that quietly. A tick on the file being read
    // goes on to the *next* file every time, and the tree and `j` have to
    // move with it. Said before the journey rather than after, the way
    // `landOn` publishes its destination, and with origin `scroll`, so the
    // shell selects it in the tree without sending the column anywhere.
    tellScrolled.current(returnPath);
    // `returnToken` is named but unread: a second press on the same card is
    // the same path, and re-running is the whole point of the token. On
    // arrival the section counter is read again, because the scrolls the
    // journey made were muted and the counter would otherwise go on naming a
    // section of the file it left.
    return reach(returnPath, readCursorSoon);
  }, [returnPath, returnToken, reach, readCursorSoon]);

  /**
   * The second half of a jump from the Overview.
   *
   * The file scroll above puts the card on screen; this finds the thread inside
   * it. Both halves are needed and only the first is reliable — a thread may be
   * in a collapsed file, inside the closed per-file section, or on a file this
   * column has no card for at all. So the element is looked for over a few
   * frames and, if it never turns up, nothing further happens: the reviewer is
   * on the right file, which is what the list could honestly promise.
   */
  /**
   * A find result: reach the card, then the line inside it, then mark it.
   *
   * Three legs, and the order is the whole point — see {@link LineJump} for the
   * bug that the two-motions-at-once version produced.
   *
   * The mark is the answer to the other half of the complaint. Landing a line
   * in the middle of a screenful of diff is landing it *somewhere in there*,
   * and a reviewer who searched for a word should not then have to search the
   * viewport for it by eye. It is set as an attribute on Pierre's own row and
   * drawn by `FOUND_LINE` through `unsafeCSS`, which is the library's sanctioned
   * door into its shadow root.
   *
   * It persists rather than flashing. A flash is gone by the time the scroll
   * has settled and the eye has arrived, which is precisely when it is wanted;
   * this clears when the next jump lands, or when the panel asks for it to go.
   */
  const jumpLine = lineJump ?? null;
  const lineToken = jumpLine?.token ?? 0;
  useEffect(() => {
    if (jumpLine === null) return;
    const { path, side, line } = jumpLine;

    /**
     * Open the card before going looking inside it.
     *
     * A folded card is sized at its header region and renders no rows, so the
     * three legs below had nothing to work with: `reach` arrived at the file,
     * `scrollTo` had no line to find and the mark had no row to go on. The
     * reviewer was left on a file the panel had just told them held a result,
     * with nothing showing it. By the time anyone is searching, the files they
     * have finished with are marked viewed and therefore exactly the folded
     * ones — so this is the common case rather than the corner.
     *
     * Recorded as the reviewer's own override, because that is what it is: an
     * explicit request to see this line outranks every rule that folds a card,
     * the same way pressing the chevron does. It is written only for a card
     * that is *actually* folded, so walking a result list does not quietly pin
     * twenty open cards against a rule that has not fired yet.
     *
     * Only the fold is lifted. A file whose whole diff was whitespace and is
     * being drawn without it has no such row to reveal — that line is not in
     * the diff on screen at all, and restoring GitHub's patch for it is
     * `toggleShown`'s job and remounts the viewer. The jump lands on the file
     * and stops, which is what it has always honestly promised.
     */
    if (collapsed.has(path)) {
      setFolds((previous) => new Map(previous).set(path, false));
    }

    let frame = 0;
    let quiet = REACH_FRAMES;
    // Held across the scroll, not the marking: `align: 'center'` puts the line
    // mid-viewport, which can leave the *previous* card's header at the top —
    // and reporting that would light up the wrong row in the rail while the
    // reviewer reads the line they asked for.
    const speak = hold();

    /**
     * Put the mark on the row, wherever it is now.
     *
     * Idempotent, because it is called again every time the card's shadow root
     * changes. `found` is the column's, not this effect's, so the previous
     * jump's mark is taken off even though its effect has already been torn
     * down — one lit line at a time, or the reviewer is left with a trail of
     * places the search has already taken them.
     */
    const apply = (): void => {
      const row = rowFor(headers.current, path, line, side);
      if (row === null || row === found.current) return;
      found.current?.removeAttribute(FOUND_ATTRIBUTE);
      row.setAttribute(FOUND_ATTRIBUTE, '');
      found.current = row;
    };

    /**
     * Watch the card rather than guess how long it will take.
     *
     * Two problems, one answer. A card scrolled in from the far end of a long
     * column renders its rows well after it arrives — measured against the
     * production build, later than any frame budget worth spending — and Pierre
     * recycles rows as the reviewer scrolls, which silently takes the attribute
     * back off. A fixed number of frames loses the first race and cannot win
     * the second at all. An observer answers both: the mark goes on when the
     * row appears, and goes back on if it is ever redrawn.
     *
     * It lives as long as this jump is the current one, which is the same
     * lifetime as the highlight itself.
     */
    let watcher: MutationObserver | null = null;
    const watch = (): void => {
      const root = shadowFor(headers.current, path);
      if (root === null) {
        // The card is not mounted yet. `reach` is bringing it in; look again.
        frame = requestAnimationFrame(watch);
        return;
      }
      apply();
      watcher = new MutationObserver(apply);
      watcher.observe(root, { childList: true, subtree: true });
    };

    /** Count the jump's scroll out, then hand the column its voice back. */
    const settle = (): void => {
      quiet -= 1;
      if (quiet > 0) frame = requestAnimationFrame(settle);
      else speak();
    };

    const stop = reach(path, () => {
      viewer.current?.scrollTo({
        type: 'line',
        id: path,
        lineNumber: line,
        side,
        align: 'center',
      });
      watch();
      frame = requestAnimationFrame(settle);
    });

    return () => {
      stop();
      cancelAnimationFrame(frame);
      watcher?.disconnect();
      speak();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the token is the
    // dependency; re-running on a rebuilt object would re-jump on every render.
    // `collapsed` is read above and deliberately absent: React runs the closure
    // from the render that moved the token, so the fold it sees is the one the
    // reviewer is looking at — while listing it would tear the mark down and
    // re-jump every time any card in the column folded.
  }, [lineToken, reach, hold]);

  const jumpId = jump?.threadId ?? null;
  const jumpToken = jump?.token ?? 0;
  useEffect(() => {
    if (jumpId === null) return;

    let frame = 0;
    let attempts = 0;
    let quiet = REACH_FRAMES;

    /**
     * Silent for the length of the jump, for the reason {@link reaching} gives
     * — with one wrinkle this half has and the other does not.
     *
     * `scrollIntoView({ block: 'center' })` puts the *thread* in the middle of
     * the viewport, which leaves the card above it at the top. So the column's
     * honest answer to "which file is topmost" is the file before the one the
     * reviewer was sent to, and reporting it makes the tree highlight the
     * wrong row while they read the thread. It only showed up once the file
     * order changed and the thread's file stopped being the first card, with
     * nothing above it to be reported instead.
     *
     * Held for a few frames past the scroll rather than released at it: scroll
     * events are dispatched after the fact, so clearing this the moment
     * `scrollIntoView` returns would let the very report it exists to swallow
     * straight through.
     */
    const speak = hold();

    const reach = () => {
      const container = scroller.current;
      const found =
        container === null
          ? undefined
          : // Matched by attribute value rather than by selector: thread ids
            // are opaque server strings and are not escaped for CSS here.
            [...container.querySelectorAll('[data-thread]')].find(
              (node) => node.getAttribute('data-thread') === jumpId,
            );

      if (found !== undefined) {
        // Resolved threads and every listed one sit inside a closed <details>,
        // where scrolling to them would land on a summary line.
        let box = found.closest('details');
        while (box !== null) {
          box.open = true;
          box = box.parentElement?.closest('details') ?? null;
        }
        // Absent in jsdom, and not worth a polyfill for a scroll.
        if (typeof found.scrollIntoView === 'function') {
          found.scrollIntoView({ block: 'center' });
        }
        // Then wait out the scroll it just caused before speaking again.
        frame = requestAnimationFrame(settle);
        return;
      }

      attempts += 1;
      if (attempts < REACH_FRAMES) frame = requestAnimationFrame(reach);
      else speak();
    };

    /** Count the jump's scroll out, then hand the column its voice back. */
    const settle = () => {
      quiet -= 1;
      if (quiet > 0) frame = requestAnimationFrame(settle);
      else speak();
    };

    frame = requestAnimationFrame(reach);
    return () => {
      cancelAnimationFrame(frame);
      speak();
    };
  }, [jumpId, jumpToken, hold]);

  return (
    // The provider wraps the whole column rather than the body alone: the card
    // headers reach the page through Pierre's slot machinery, which mounts
    // them under this element, and the counter on each of them subscribes to
    // the same store the rail and the pill read.
    <HunkNavContext.Provider value={nav}>
    <main
      ref={column}
      className="column"
      aria-label="Diff"
      // Focusable on request, never a tab stop. A reviewer tabbing through the
      // page should not have to step over the entire diff to get past it.
      tabIndex={-1}
      style={{ '--tail-deficit': `${tailSlack}px` } as CSSProperties}
    >
      {diff.source === 'files-api' && (
        <p className="notice" role="status">
          GitHub would not generate a unified diff for this pull request, so the
          file list came from the files endpoint instead
          {diff.truncated ? ' and was truncated' : ''}. Some files will have no
          patch.
        </p>
      )}

      {unplaceable !== null && (
        <p className="notice" role="alert">
          {unplaceable}
        </p>
      )}

      {expansionError !== null && (
        // Pierre catches a rejected `loadDiffFiles`, logs it and leaves the
        // hunk shut — so without this the expander is a control that visibly
        // does nothing.
        <p className="notice" role="alert" data-expansion-error>
          {expansionError}
        </p>
      )}

      {files.length === 0 ? (
        <p className="placeholder">No changed files.</p>
      ) : visibleFiles.length === 0 ? (
        // Its own sentence rather than the one above. "No changed files" is a
        // claim about the pull request, and the truth is about what the
        // reviewer asked to be shown. The viewer unmounts here; nothing it had
        // measured is worth keeping for a column with nothing in it.
        <div className="placeholder column-empty">
          <p>{`Your filters hide all ${files.length} ${files.length === 1 ? 'file' : 'files'}.`}</p>
          {onShowAllFiles !== undefined && (
            <button type="button" className="button" onClick={onShowAllFiles}>
              Show all files
            </button>
          )}
        </div>
      ) : (
        /*
          A fragment, so `.diff-view` stays a direct flex child of `.column` —
          which is the layout that shipped before this feature and the one
          `CodeView` measures its virtualization against. The pill is a sibling
          rather than a child of the scrollport, positioned against `.column`,
          so it rides over the diff without being part of what scrolls.
        */
        <>
        <CodeView<AnnotationMetadata>
          // Remounted when the file list is replaced wholesale — a refreshed
          // payload, or the switch to "changes since my last review". Through
          // 1.3.6 this was load-bearing: CodeView kept the code it first
          // rendered for an item id, so a new patch under an existing path
          // left the old diff on screen under the new headers. 1.4.1 draws the
          // new patch, and this stays for the weaker reason — every card's
          // collapsed and mode choice was made about a comparison that no
          // longer exists. Stable across every other render, because the
          // generation is derived from the list's identity.
          key={generation}
          ref={viewer}
          disableWorkerPool
          containerRef={scroller}
          options={options}
          items={items}
          onScroll={handleScroll}
          className="diff-view"
          renderCodeViewFooter={renderTail}
          renderAnnotation={renderAnnotation}
          renderCustomHeader={renderHeader}
        />
          <MoreBelow />
        </>
      )}
    </main>
    </HunkNavContext.Provider>
  );
}
