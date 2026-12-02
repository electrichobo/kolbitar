// Contextual Tab / Shift+Tab / Enter. Behavior comes from a config object so
// cycles can be changed without code; tests exercise the defaults.
//
// Documented behavior (defaults):
// - Tab and Shift+Tab change the type of every block touched by the
//   selection, using `tab` / `shiftTab` (with optional overrides for empty
//   blocks). They never insert characters.
// - Enter at the end of a block creates a new block of type `enterNext[kind]`:
//   Action, except inside a speech (a Character or Parenthetical goes on to
//   Dialogue). Owner, 2026-12-01.
// - Enter in a parenthetical with only ")" after the caret leaves the ")" where
//   it is and goes on; one is added if the parenthetical has none.
// - Backspace and Delete inside a line remove one character (a whole emoji or
//   accented letter); only at the line's edge do they join lines.
// - Enter on an empty block whose kind is in `enterOnEmpty` changes its type
//   instead of creating another empty block.
// - Enter in the middle of a block splits it; both halves keep the kind; the
//   first half keeps the block id.
// - Changing an empty block to parenthetical inserts "()" with the cursor inside.
// - Escape leaves the editor (moves focus to the navigator).
// - Ctrl+1..9 set a type directly (keyboard alternative to the cycle).

import { TextSelection, type Command, type EditorState } from "prosemirror-state";
import { keymap } from "prosemirror-keymap";
import { type Kind } from "./schema";

export interface KeyConfig {
  tab: Partial<Record<Kind, Kind>>;
  shiftTab: Partial<Record<Kind, Kind>>;
  tabEmpty: Partial<Record<Kind, Kind>>;
  shiftTabEmpty: Partial<Record<Kind, Kind>>;
  enterNext: Record<Kind, Kind>;
  enterOnEmpty: Partial<Record<Kind, Kind>>;
}

export const defaultKeyConfig: KeyConfig = {
  tab: { action: "character", character: "transition", transition: "heading", heading: "action", dialogue: "parenthetical", parenthetical: "dialogue", shot: "action", section: "action", lyric: "dialogue" },
  shiftTab: { action: "heading", heading: "transition", transition: "character", character: "action", parenthetical: "dialogue", dialogue: "character", shot: "heading", section: "heading", lyric: "dialogue" },
  tabEmpty: {},
  shiftTabEmpty: {},
  enterNext: { heading: "action", action: "action", character: "dialogue", parenthetical: "dialogue", dialogue: "action", transition: "action", shot: "action", section: "action", lyric: "lyric" },
  enterOnEmpty: { character: "action", dialogue: "action", parenthetical: "dialogue" },
};

export const comicKeyConfig: KeyConfig = {
  tab: {
    action: "character",
    character: "transition",
    transition: "lyric",
    lyric: "shot",
    shot: "heading",
    heading: "action",
    dialogue: "parenthetical",
    parenthetical: "dialogue",
    section: "heading",
  },
  shiftTab: {
    action: "heading",
    heading: "shot",
    shot: "lyric",
    lyric: "transition",
    transition: "character",
    character: "action",
    parenthetical: "dialogue",
    dialogue: "character",
    section: "heading",
  },
  tabEmpty: {},
  shiftTabEmpty: {},
  enterNext: {
    heading: "shot",
    shot: "action",
    action: "action",
    character: "dialogue",
    parenthetical: "dialogue",
    dialogue: "character",
    transition: "action",
    lyric: "action",
    section: "heading",
  },
  enterOnEmpty: {
    character: "shot",
    dialogue: "action",
    parenthetical: "dialogue",
    shot: "heading",
  },
};

let config: KeyConfig = defaultKeyConfig;
export const setKeyConfig = (c: KeyConfig) => (config = c);
export const getKeyConfig = () => config;

function blocksInSelection(state: EditorState): { pos: number; kind: Kind; empty: boolean }[] {
  const out: { pos: number; kind: Kind; empty: boolean }[] = [];
  const { from, to } = state.selection;
  state.doc.nodesBetween(from, to, (n, pos) => {
    if (n.type.name === "block") {
      out.push({ pos, kind: n.attrs.kind, empty: n.content.size === 0 });
      return false;
    }
    return true;
  });
  return out;
}

export function setKind(kind: Kind): Command {
  return (state, dispatch) => {
    const targets = blocksInSelection(state);
    if (!targets.length) return false;
    if (dispatch) {
      const tr = state.tr;
      for (const t of targets) {
        const node = tr.doc.nodeAt(t.pos)!;
        tr.setNodeMarkup(t.pos, undefined, { ...node.attrs, kind });
      }
      if (targets.length === 1 && targets[0].empty && kind === "parenthetical") {
        tr.insertText("()", targets[0].pos + 1);
        tr.setSelection(TextSelection.create(tr.doc, targets[0].pos + 2));
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

function cycle(forward: boolean): Command {
  return (state, dispatch) => {
    const targets = blocksInSelection(state);
    if (!targets.length) return false;
    if (dispatch) {
      const tr = state.tr;
      let parenOpened: number | null = null;
      for (const t of targets) {
        const map = t.empty ? (forward ? config.tabEmpty : config.shiftTabEmpty) : {};
        const next = map[t.kind] ?? (forward ? config.tab : config.shiftTab)[t.kind];
        if (!next) continue;
        const node = tr.doc.nodeAt(t.pos)!;
        tr.setNodeMarkup(t.pos, undefined, { ...node.attrs, kind: next });
        if (targets.length === 1 && t.empty && next === "parenthetical") parenOpened = t.pos;
      }
      if (parenOpened !== null) {
        tr.insertText("()", parenOpened + 1);
        tr.setSelection(TextSelection.create(tr.doc, parenOpened + 2));
      }
      dispatch(tr.scrollIntoView());
    }
    // Tab is always consumed inside the editor so focus never jumps unexpectedly.
    return true;
  };
}

const enter: Command = (state, dispatch) => {
  const { $from, $to, empty } = state.selection;
  if ($from.parent.type.name !== "block") return false;
  const kind = $from.parent.attrs.kind as Kind;
  if (empty && $from.parent.content.size === 0 && config.enterOnEmpty[kind]) {
    return setKind(config.enterOnEmpty[kind]!)(state, dispatch);
  }
  if (!dispatch) return true;
  const tr = state.tr;
  if (!empty) tr.deleteSelection();
  let $pos = tr.doc.resolve(tr.mapping.map($to.pos));
  const size = $pos.parent.content.size;
  // A parenthetical's ")" stays on its line: Enter just before it goes on as
  // if at the end, and a parenthetical left open is closed.
  if (kind === "parenthetical") {
    const before = $pos.parent.textBetween(0, $pos.parentOffset, undefined, "\ufffc");
    const after = $pos.parent.textBetween($pos.parentOffset, size, undefined, "\ufffc");
    if (/^\s*\)\s*$/.test(after)) {
      $pos = tr.doc.resolve($pos.end());
    } else if (after === "" && before.trimStart().startsWith("(") && !before.includes(")")) {
      tr.insertText(")", $pos.pos);
      $pos = tr.doc.resolve($pos.pos + 1);
    }
  }
  const atEnd = $pos.parentOffset === $pos.parent.content.size;
  const attrs = $pos.parent.attrs;
  if (atEnd) {
    const next = config.enterNext[kind] ?? "action";
    tr.split($pos.pos, 1, [{ type: state.schema.nodes.block, attrs: { kind: next, id: null, sceneId: null, dual: false, breakBefore: false } }]);
    // The caret goes to the new line (it may have been before a ")").
    tr.setSelection(TextSelection.create(tr.doc, $pos.pos + 2));
  } else {
    tr.split($pos.pos, 1, [{ type: state.schema.nodes.block, attrs: { ...attrs, id: null, sceneId: null, breakBefore: false } }]);
  }
  dispatch(tr.scrollIntoView());
  return true;
};

/** Where the character before (or after) `offset` in `text` starts (or ends): a whole emoji or accented letter. */
function charEdge(text: string, offset: number, forward: boolean): number {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(t: string): Iterable<{ index: number }> } }).Segmenter;
  if (Seg) {
    const starts = [...new Seg(undefined, { granularity: "grapheme" }).segment(text)].map((x) => x.index).concat(text.length);
    return forward ? (starts.find((i) => i > offset) ?? text.length) : ([...starts].reverse().find((i) => i < offset) ?? 0);
  }
  // No segmenter: keep surrogate pairs together.
  const pair = (i: number) => /[\uD800-\uDBFF]/.test(text[i] ?? "") && /[\uDC00-\uDFFF]/.test(text[i + 1] ?? "");
  return forward ? offset + (pair(offset) ? 2 : 1) : offset - (pair(offset - 2) ? 2 : 1);
}

/**
 * Backspace or Delete inside a line removes one character. The browser's own
 * idea of "the start of the line" can be wrong on a one-letter line, which
 * made ProseMirror join the line to the one above and keep the letter; only
 * at the line's real edge do lines join (the base keymap's job).
 */
function deleteChar(forward: boolean): Command {
  return (state, dispatch) => {
    const sel = state.selection;
    if (!(sel instanceof TextSelection) || !sel.$cursor) return false;
    const $c = sel.$cursor;
    if ($c.parent.type.name !== "block") return false;
    const size = $c.parent.content.size;
    const off = $c.parentOffset;
    if (forward ? off >= size : off <= 0) return false;
    const text = $c.parent.textBetween(0, size, undefined, "\ufffc");
    const edge = charEdge(text, off, forward);
    const [from, to] = forward ? [off, edge] : [edge, off];
    if (dispatch) dispatch(state.tr.delete($c.start() + from, $c.start() + to).scrollIntoView());
    return true;
  };
}

export function screenplayKeymap(onEscape: () => void) {
  const bindings: Record<string, Command> = {
    Tab: cycle(true),
    "Shift-Tab": cycle(false),
    Enter: enter,
    Backspace: deleteChar(false),
    Delete: deleteChar(true),
    Escape: () => {
      onEscape();
      return true;
    },
  };
  // Ctrl/Cmd+1 to 9 are rebindable shortcuts (bindings.ts), run by the app's dispatcher.
  return keymap(bindings);
}
