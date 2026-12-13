/**
 * qa-shortcuts.ts — offline unit tests for shouldIgnoreShortcutTarget.
 * Run: npx tsx scripts/qa-shortcuts.ts
 */
import assert from "node:assert/strict";
import {
  SHORTCUTS_PASSTHROUGH_ATTR,
  SHORTCUTS_PASSTHROUGH_VALUE,
  shouldIgnoreShortcutTarget,
  type ShortcutTargetLike,
} from "../src/lib/client/shortcutGuard";

interface StubNode {
  tagName: string;
  isContentEditable?: boolean;
  attrs?: Record<string, string>;
  role?: "dialog" | "menu";
  parent?: StubNode | null;
}

function makeEl(spec: StubNode): ShortcutTargetLike {
  const attrs = spec.attrs ?? {};
  const matchesSingle = (sel: string): boolean => {
    const trimmed = sel.trim();
    if (trimmed === '[role="dialog"]') return spec.role === "dialog";
    if (trimmed === '[role="menu"]') return spec.role === "menu";
    const expected = `[role="dialog"][${SHORTCUTS_PASSTHROUGH_ATTR}="${SHORTCUTS_PASSTHROUGH_VALUE}"]`;
    if (trimmed === expected) {
      return (
        spec.role === "dialog" &&
        attrs[SHORTCUTS_PASSTHROUGH_ATTR] === SHORTCUTS_PASSTHROUGH_VALUE
      );
    }
    return false;
  };
  const matches = (selector: string): boolean =>
    selector.split(",").some((part) => matchesSingle(part));

  const wrapper: ShortcutTargetLike = {
    tagName: spec.tagName,
    isContentEditable: Boolean(spec.isContentEditable),
    hasAttribute(name: string): boolean {
      return Object.prototype.hasOwnProperty.call(attrs, name);
    },
    closest(selector: string): ShortcutTargetLike | null {
      if (matches(selector)) return wrapper;
      return spec.parent ? makeEl(spec.parent).closest(selector) : null;
    },
  };
  return wrapper;
}

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
}

console.log("Sonic QA — shortcut dialog guard");
console.log("=================================\n");

check("null target is not ignored", () => {
  assert.equal(shouldIgnoreShortcutTarget(null), false);
});

check("plain page body and non-dialog elements are not ignored", () => {
  const body = makeEl({ tagName: "BODY" });
  const div = makeEl({ tagName: "DIV", parent: { tagName: "BODY" } });
  assert.equal(shouldIgnoreShortcutTarget(body), false);
  assert.equal(shouldIgnoreShortcutTarget(div), false);
});

check("input, textarea, select and contenteditable are always ignored", () => {
  const optedDialog: StubNode = {
    tagName: "DIV",
    role: "dialog",
    attrs: { [SHORTCUTS_PASSTHROUGH_ATTR]: SHORTCUTS_PASSTHROUGH_VALUE },
  };
  assert.equal(shouldIgnoreShortcutTarget(makeEl({ tagName: "INPUT" })), true);
  assert.equal(shouldIgnoreShortcutTarget(makeEl({ tagName: "TEXTAREA" })), true);
  assert.equal(shouldIgnoreShortcutTarget(makeEl({ tagName: "SELECT" })), true);
  assert.equal(
    shouldIgnoreShortcutTarget(makeEl({ tagName: "DIV", isContentEditable: true })),
    true,
  );
  // Even inside an opted-in dialog, form fields stay guarded.
  assert.equal(
    shouldIgnoreShortcutTarget(makeEl({ tagName: "INPUT", parent: optedDialog })),
    true,
  );
});

check("plain dialog (e.g. Modal / CommandPalette) is ignored", () => {
  const plainDialog: StubNode = { tagName: "DIV", role: "dialog" };
  const btn = makeEl({ tagName: "BUTTON", parent: plainDialog });
  assert.equal(shouldIgnoreShortcutTarget(btn), true);
  assert.equal(shouldIgnoreShortcutTarget(makeEl(plainDialog)), true);
});

check("dialog with wrong data-sonic-shortcuts value stays ignored", () => {
  const otherDialog: StubNode = {
    tagName: "DIV",
    role: "dialog",
    attrs: { [SHORTCUTS_PASSTHROUGH_ATTR]: "none" },
  };
  const inside = makeEl({ tagName: "DIV", parent: otherDialog });
  assert.equal(shouldIgnoreShortcutTarget(inside), true);
});

check("element inside opted-in dialog and dialog shell itself are NOT ignored", () => {
  const optedDialog: StubNode = {
    tagName: "DIV",
    role: "dialog",
    attrs: { [SHORTCUTS_PASSTHROUGH_ATTR]: SHORTCUTS_PASSTHROUGH_VALUE },
  };
  const shell = makeEl(optedDialog);
  const artwork = makeEl({ tagName: "DIV", parent: optedDialog });
  assert.equal(shouldIgnoreShortcutTarget(shell), false);
  assert.equal(shouldIgnoreShortcutTarget(artwork), false);
});

check("menu inside opted-in dialog is ignored (nearest ancestor wins)", () => {
  const optedDialog: StubNode = {
    tagName: "DIV",
    role: "dialog",
    attrs: { [SHORTCUTS_PASSTHROUGH_ATTR]: SHORTCUTS_PASSTHROUGH_VALUE },
  };
  const menu: StubNode = {
    tagName: "DIV",
    role: "menu",
    parent: optedDialog,
  };
  const item = makeEl({ tagName: "BUTTON", parent: menu });
  assert.equal(shouldIgnoreShortcutTarget(item), true);
  assert.equal(shouldIgnoreShortcutTarget(makeEl(menu)), true);
});

console.log(`${passed}/${passed} passed\nall green`);
