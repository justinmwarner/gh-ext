/**
 * Which file the reviewer is on, and which side moved it.
 *
 * Two surfaces drive the same value in opposite directions: picking a file in
 * the tree scrolls the diff, and scrolling the diff selects in the tree. Each
 * of those actions makes the *other* surface report back, so without a rule
 * about who moved last the two chase each other forever.
 *
 * The rule is here, in a reducer, rather than in either component — because a
 * loop is a property of the pair, and neither half can be tested for it alone.
 */

import { describe, expect, it } from 'vitest';
import {
  NO_FILE,
  afterMarkedViewed,
  fromCommand,
  fromJump,
  fromScroll,
  fromTree,
  shouldScrollDiff,
  shouldSelectInTree,
  topmostFile,
} from './currentFile';

describe('currentFile', () => {
  it('starts on nothing, with nobody to answer for it', () => {
    expect(NO_FILE).toEqual({ path: null, origin: null });
    expect(shouldScrollDiff(NO_FILE)).toBe(false);
    expect(shouldSelectInTree(NO_FILE)).toBe(false);
  });

  it('lets the tree move the diff column', () => {
    const state = fromTree(NO_FILE, 'src/a.ts');

    expect(state).toEqual({ path: 'src/a.ts', origin: 'tree' });
    expect(shouldScrollDiff(state)).toBe(true);
    expect(shouldSelectInTree(state)).toBe(false);
  });

  it('lets the diff column move the tree', () => {
    const state = fromScroll(NO_FILE, 'src/a.ts');

    expect(state).toEqual({ path: 'src/a.ts', origin: 'scroll' });
    expect(shouldSelectInTree(state)).toBe(true);
    expect(shouldScrollDiff(state)).toBe(false);
  });

  it('returns the identical state when the diff echoes back the tree’s choice', () => {
    // Identity, not equality: React bails out of a re-render when the reducer
    // returns the same object, so the echo costs nothing and starts no effects.
    const picked = fromTree(NO_FILE, 'src/a.ts');
    const echoed = fromScroll(picked, 'src/a.ts');

    expect(echoed).toBe(picked);
  });

  it('acts when the tree is pressed on the file the scroll had landed on', () => {
    // Not an echo. The tree reporting a file back is one thing; a reviewer
    // *pressing* the row the scroll happened to select is another, and it is a
    // request — the header is partway up the column and they want it at the
    // top. Returning the identical state made that press do nothing at all,
    // which showed up hardest after a commit tab rebuilt the column: the file
    // was still `current`, so clicking its row could not bring it back.
    //
    // Only the scroll side keeps the identity bail-out, because only the
    // scroll side produces echoes. A press is never an echo.
    const scrolled = fromScroll(NO_FILE, 'src/a.ts');
    const pressed = fromTree(scrolled, 'src/a.ts');

    expect(pressed).not.toBe(scrolled);
    expect(pressed).toEqual({ path: 'src/a.ts', origin: 'tree' });
    expect(shouldScrollDiff(pressed)).toBe(true);
  });

  it('acts when a shortcut names the file the reviewer is already on', () => {
    // `j` onto the last file, then a jump to a thread in it. Same argument.
    const scrolled = fromScroll(NO_FILE, 'src/a.ts');
    const asked = fromCommand(scrolled, 'src/a.ts');

    expect(asked).not.toBe(scrolled);
    expect(shouldScrollDiff(asked)).toBe(true);
  });

  it('still returns the identical state when a scroll re-reports where it is', () => {
    // The half that has to keep bailing out: scroll fires at frame rate, and
    // most frames are still on the file the last one reported.
    const scrolled = fromScroll(NO_FILE, 'src/a.ts');

    expect(fromScroll(scrolled, 'src/a.ts')).toBe(scrolled);
  });

  it('settles after one round trip in either direction', () => {
    // The whole loop, played out. Tree picks, diff scrolls and reports back,
    // and the second report is the fixed point.
    let state = fromTree(NO_FILE, 'src/a.ts');
    expect(shouldScrollDiff(state)).toBe(true);

    state = fromScroll(state, 'src/a.ts');
    expect(shouldScrollDiff(state)).toBe(true); // unchanged: the effect will not re-run
    expect(shouldSelectInTree(state)).toBe(false);

    state = fromScroll(state, 'src/b.ts');
    expect(shouldSelectInTree(state)).toBe(true);

    // The loop is closed by the *scroll* side's echo above, not by this one.
    // A press here is the reviewer asking again, so it acts — and acting is
    // safe, because nothing calls `fromTree` except an event handler. The
    // second report from a scroll is the fixed point; a press is a new start.
    state = fromTree(state, 'src/b.ts');
    expect(shouldScrollDiff(state)).toBe(true);
    expect(shouldSelectInTree(state)).toBe(false);

    state = fromScroll(state, 'src/b.ts');
    expect(shouldScrollDiff(state)).toBe(true); // unchanged: the effect will not re-run
  });

  it('acts on a second press of the row the reviewer is already on', () => {
    // There is something to scroll to: the reviewer has read half the file and
    // wants its header back at the top. This used to return the same object,
    // which made the second press — and every press after it — do nothing.
    const state = fromTree(NO_FILE, 'src/a.ts');

    expect(fromTree(state, 'src/a.ts')).not.toBe(state);
    expect(shouldScrollDiff(fromTree(state, 'src/a.ts'))).toBe(true);
  });
});

describe('topmostFile', () => {
  it('picks the last card that has reached the top of the viewport', () => {
    expect(
      topmostFile([
        { path: 'src/a.ts', top: -240 },
        { path: 'src/b.ts', top: -10 },
        { path: 'src/c.ts', top: 320 },
      ]),
    ).toBe('src/b.ts');
  });

  it('picks the first card while the column is still at the top', () => {
    expect(
      topmostFile([
        { path: 'src/a.ts', top: 0 },
        { path: 'src/b.ts', top: 400 },
      ]),
    ).toBe('src/a.ts');
  });

  it('falls back to the first card when every card is below the fold', () => {
    // Virtualization can leave the topmost mounted header below the viewport
    // for a moment. Reporting nothing would clear the tree selection.
    expect(
      topmostFile([
        { path: 'src/b.ts', top: 40 },
        { path: 'src/c.ts', top: 400 },
      ]),
    ).toBe('src/b.ts');
  });

  it('counts the file the column just scrolled to, not the one above it', () => {
    // Scrolling the column to a file does not leave that file's header flush
    // with the top: the gap between one file's last line and the next one's
    // header belongs to the file below it, and the scroll lands on top of the
    // gap. Measured at 26px in a real browser.
    //
    // With a tighter tolerance, clicking a file in the tree reported the file
    // *above* it — which then drove the tree to select that one instead, so
    // the row the reviewer had just clicked came back deselected.
    expect(
      topmostFile([
        { path: 'lib/util/clamp.ts', top: -20 },
        { path: 'lib/util/debounce.ts', top: 26 },
      ]),
    ).toBe('lib/util/debounce.ts');
  });

  it('still prefers a header that has actually passed the top', () => {
    // The tolerance is for the gap above a header, not licence to skip ahead
    // while the previous file still fills the viewport.
    expect(
      topmostFile([
        { path: 'src/a.ts', top: -300 },
        { path: 'src/b.ts', top: 400 },
      ]),
    ).toBe('src/a.ts');
  });

  it('has no answer when nothing is mounted', () => {
    expect(topmostFile([])).toBeNull();
  });

  it('does not depend on the order it was measured in', () => {
    expect(
      topmostFile([
        { path: 'src/c.ts', top: 320 },
        { path: 'src/a.ts', top: -240 },
        { path: 'src/b.ts', top: -10 },
      ]),
    ).toBe('src/b.ts');
  });
});

describe('a move neither surface made', () => {
  /**
   * `j`, `k`, the Mod+K jump panel and the Overview's thread links all move
   * the current file without either surface having done it. They reused
   * `fromTree`, whose whole meaning is "the tree already knows, do not
   * re-select there" — so the diff scrolled and the tree sat still, showing a
   * file the reviewer left three keystrokes ago.
   *
   * The scroll echo cannot rescue it: `moveTo` returns the same state when the
   * path has not changed, and Pierre scrolls instantly, so the one scroll
   * event that follows reports the path already current and changes nothing.
   */
  it('scrolls the diff', () => {
    expect(shouldScrollDiff(fromCommand(NO_FILE, 'src/app.ts'))).toBe(true);
  });

  it('selects in the tree as well', () => {
    expect(shouldSelectInTree(fromCommand(NO_FILE, 'src/app.ts'))).toBe(true);
  });

  it('still lets the tree keep its own moves to itself', () => {
    const fromTheTree = fromTree(NO_FILE, 'src/app.ts');
    expect(shouldSelectInTree(fromTheTree)).toBe(false);
    expect(shouldScrollDiff(fromTheTree)).toBe(true);
  });

  it('still lets a scroll keep the column to itself', () => {
    const fromScrolling = fromScroll(NO_FILE, 'src/app.ts');
    expect(shouldScrollDiff(fromScrolling)).toBe(false);
    expect(shouldSelectInTree(fromScrolling)).toBe(true);
  });

  it('acts again when asked again for the file it is already on', () => {
    // `n` twice onto two threads in one file, or Mod+K to the file already
    // showing. Both are requests to be taken there, and both were swallowed
    // while every repeat returned the identical state. The loop is still
    // closed, because only a scroll can echo — see the reducer.
    const at = fromCommand(NO_FILE, 'src/app.ts');
    expect(fromCommand(at, 'src/app.ts')).not.toBe(at);
    expect(shouldScrollDiff(fromCommand(at, 'src/app.ts'))).toBe(true);
  });
});

/**
 * A jump to a *line*, which is a fourth thing that can move the current file.
 *
 * The bug it exists for: a find result called `fromCommand`, whose origin tells
 * the column to scroll to the top of the file — a multi-frame correcting loop —
 * and then asked it to scroll to a line. The loop won, so the first click
 * landed on the file and only a second one, with the card already at rest and
 * the loop a no-op, reached the line.
 *
 * So the rule is: the tree still follows, and the column does *not* also move
 * itself coarsely, because something is already moving it precisely.
 */
describe('fromJump', () => {
  it('leaves the file scroll to whatever is doing the precise move', () => {
    expect(shouldScrollDiff(fromJump(NO_FILE, 'src/app.ts'))).toBe(false);
  });

  it('still has the tree follow, so the rail does not point at the wrong file', () => {
    expect(shouldSelectInTree(fromJump(NO_FILE, 'src/app.ts'))).toBe(true);
  });

  it('is never an echo, so jumping twice to the same file works twice', () => {
    // Only a scroll produces echoes. A second result on a file the reviewer is
    // already on is a real request to go to a different line of it.
    const at = fromJump(NO_FILE, 'src/app.ts');

    expect(fromJump(at, 'src/app.ts')).not.toBe(at);
  });

  it('reports the path it was given', () => {
    expect(fromJump(NO_FILE, 'src/app.ts').path).toBe('src/app.ts');
  });
});

describe('afterMarkedViewed', () => {
  const ORDER = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];

  /** Part-way down `b`, with its header pinned and `c` further down the screen. */
  const INSIDE_B = [
    { path: 'src/a.ts', top: -900 },
    { path: 'src/b.ts', top: -240 },
    { path: 'src/c.ts', top: 446 },
  ];

  it('goes on to the next file when the file being read is marked', () => {
    // GitHub's rule. The reviewer has said they are done with this one.
    expect(afterMarkedViewed(INSIDE_B, ORDER, new Set(['src/b.ts']))).toBe('src/c.ts');
  });

  it('goes on from a file whose header is only just at the top', () => {
    // The ordinary way to arrive on a file is to be sent to it, which leaves
    // its header resting a gap's height down rather than flush with the top.
    // That is still the file being read.
    expect(
      afterMarkedViewed(
        [
          { path: 'src/b.ts', top: 26 },
          { path: 'src/c.ts', top: 300 },
        ],
        ORDER,
        new Set(['src/b.ts']),
      ),
    ).toBe('src/c.ts');
  });

  it('stays put when the file marked is further down the screen', () => {
    // Still reading `b`. Ticking `c` on the way past is not a request to move.
    expect(afterMarkedViewed(INSIDE_B, ORDER, new Set(['src/c.ts']))).toBeNull();
  });

  it('goes past every file the same tick marked, not onto the next of them', () => {
    // A folder ticked in the tree marks its files together, and they all fold.
    expect(
      afterMarkedViewed(INSIDE_B, ORDER, new Set(['src/b.ts', 'src/c.ts'])),
    ).toBe('src/d.ts');
  });

  it('comes back to the last file itself, which has nothing after it', () => {
    // The same place folding it by hand leaves it: its header at the top.
    expect(
      afterMarkedViewed(
        [
          { path: 'src/c.ts', top: -900 },
          { path: 'src/d.ts', top: -120 },
        ],
        ORDER,
        new Set(['src/d.ts']),
      ),
    ).toBe('src/d.ts');
  });

  it('follows the order it is given, not the order of the paths', () => {
    // Most changed first, or a type read last, puts files out of folder order,
    // and "next" is the next one down the column as it is drawn.
    expect(
      afterMarkedViewed(INSIDE_B, ['src/d.ts', 'src/b.ts', 'src/a.ts'], new Set(['src/b.ts'])),
    ).toBe('src/a.ts');
  });

  it('stays put when nothing is mounted to say where the reviewer is', () => {
    expect(afterMarkedViewed([], ORDER, new Set(['src/b.ts']))).toBeNull();
  });
});
