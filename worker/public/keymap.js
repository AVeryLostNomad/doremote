// Translates keyboard shortcuts between a Mac and a Windows-style keyboard, so the keys a person
// presses out of habit on the local machine do the same thing on the remote one.
//
// Local Windows/Linux → remote Mac: Left Ctrl acts as ⌘ (Ctrl+C sends ⌘C), the Windows key is ⌘
// as it already is, and Right Ctrl stays Control (Right Ctrl+C interrupts a terminal). Local Mac
// → remote Windows: ⌘ acts as Ctrl. On top of that a few chords that differ in more than their
// modifier (word jumps, line start/end, redo, quit) are rewritten.
//
// Keys are DOM `KeyboardEvent.code` values throughout.

const FAMILY = { ctrl: "ControlLeft", alt: "AltLeft", meta: "MetaLeft", shift: "ShiftLeft" };

function family(code) {
  if (code.startsWith("Control")) return "ctrl";
  if (code.startsWith("Alt")) return "alt";
  if (code.startsWith("Meta")) return "meta";
  if (code.startsWith("Shift")) return "shift";
  return "";
}

// A rule matches a non-modifier key pressed with exactly `on` held (logical local modifiers;
// Shift is free unless the rule names it) and sends `code` with exactly `mods` held instead.
const TO_MAC = {
  modifiers: { ControlLeft: "MetaLeft" },
  // Which local keys count as the "ctrl" of a shortcut: Right Ctrl is the real Control key.
  shortcutCtrl: ["ControlLeft"],
  rules: [
    { on: "ctrl", key: "ArrowLeft", mods: "alt", code: "ArrowLeft" },
    { on: "ctrl", key: "ArrowRight", mods: "alt", code: "ArrowRight" },
    { on: "ctrl", key: "Backspace", mods: "alt", code: "Backspace" },
    { on: "ctrl", key: "Delete", mods: "alt", code: "Delete" },
    { on: "", key: "Home", mods: "meta", code: "ArrowLeft" },
    { on: "", key: "End", mods: "meta", code: "ArrowRight" },
    { on: "ctrl", key: "Home", mods: "meta", code: "ArrowUp" },
    { on: "ctrl", key: "End", mods: "meta", code: "ArrowDown" },
    { on: "ctrl", key: "KeyY", mods: "meta", code: "KeyZ", shift: true },
    { on: "alt", key: "F4", mods: "meta", code: "KeyQ" },
    { on: "alt", key: "Tab", mods: "meta", code: "Tab" },
    // Ctrl+Tab switches tabs on both systems; without this it would become ⌘Tab.
    { on: "ctrl", key: "Tab", mods: "ctrl", code: "Tab" },
  ],
};

const TO_WINDOWS = {
  modifiers: { MetaLeft: "ControlLeft", MetaRight: "ControlRight" },
  shortcutCtrl: ["ControlLeft", "ControlRight"],
  // On Windows a press and release of Alt on its own opens the window's menu bar, which is what
  // ⌥← would do if Alt went down before the chord was known. Alt is sent with the key it modifies.
  deferred: ["AltLeft", "AltRight"],
  rules: [
    { on: "alt", key: "ArrowLeft", mods: "ctrl", code: "ArrowLeft" },
    { on: "alt", key: "ArrowRight", mods: "ctrl", code: "ArrowRight" },
    { on: "alt", key: "Backspace", mods: "ctrl", code: "Backspace" },
    { on: "alt", key: "Delete", mods: "ctrl", code: "Delete" },
    { on: "meta", key: "ArrowLeft", mods: "", code: "Home" },
    { on: "meta", key: "ArrowRight", mods: "", code: "End" },
    { on: "meta", key: "ArrowUp", mods: "ctrl", code: "Home" },
    { on: "meta", key: "ArrowDown", mods: "ctrl", code: "End" },
    { on: "meta", key: "KeyZ", needsShift: true, mods: "ctrl", code: "KeyY", shift: false },
    { on: "meta", key: "KeyQ", mods: "alt", code: "F4" },
  ],
};

/** "mac" for macOS and iOS, "other" for everything with a Windows-style keyboard. */
export function localKeyboard() {
  const platform = navigator.userAgentData?.platform || navigator.platform || "";
  return /mac|iphone|ipad|ipod/i.test(platform) ? "mac" : "other";
}

/** The mapping table for a local keyboard and a remote OS, or null when none is needed. */
export function mappingFor(local, remoteOS) {
  if (local === "other" && remoteOS === "darwin") return TO_MAC;
  if (local === "mac" && remoteOS === "windows") return TO_WINDOWS;
  return null;
}

/**
 * Stateful translator. `map(code, down)` returns the key events to send for one local key event,
 * as [code, down] pairs. With a null `table` it passes everything through.
 */
export function createKeyMapper(table) {
  /** Local modifier code → code sent for it. */
  const heldMods = new Map();
  /** Held local modifiers whose key-down has not been sent yet (see `deferred`). */
  const unsent = new Set();

  function sendDeferred() {
    const out = [...unsent].map((local) => [heldMods.get(local), true]);
    unsent.clear();
    return out;
  }
  /** Local key code → { code, pressed: codes pressed just for it, released: local modifier codes lifted for it }. */
  const rewrites = new Map();

  function logicalMods() {
    const set = new Set();
    for (const local of heldMods.keys()) {
      const fam = family(local);
      if (fam === "ctrl" && !table.shortcutCtrl.includes(local)) continue;
      set.add(fam);
    }
    return set;
  }

  function findRule(code) {
    const mods = logicalMods();
    const shift = mods.delete("shift");
    const held = [...mods].sort().join("+");
    return table.rules.find((r) => r.key === code && r.on === held && (!r.needsShift || shift));
  }

  function keyDown(code) {
    const active = rewrites.get(code);
    if (active) return [[active.code, true]]; // auto-repeat
    const rule = findRule(code);
    if (!rule) return [...sendDeferred(), [code, true]];

    const out = [];
    const want = new Set(rule.mods ? rule.mods.split("+") : []);
    if (rule.shift === true) want.add("shift");
    const released = [];
    const have = new Set();
    for (const [local, sent] of heldMods) {
      if (unsent.has(local)) continue; // not down remotely: nothing to keep or lift
      const fam = family(sent);
      // Shift passes through unless the rule says otherwise.
      const keep = fam === "shift" ? rule.shift !== false : want.has(fam);
      if (keep) have.add(fam);
      else if (!released.some((r) => r.sent === sent)) {
        released.push({ local, sent });
        out.push([sent, false]);
      }
    }
    const pressed = [];
    for (const fam of want) {
      if (have.has(fam)) continue;
      pressed.push(FAMILY[fam]);
      out.push([FAMILY[fam], true]);
    }
    out.push([rule.code, true]);
    rewrites.set(code, { code: rule.code, pressed, released });
    return out;
  }

  function keyUp(code) {
    const active = rewrites.get(code);
    if (!active) return [[code, false]];
    rewrites.delete(code);
    const out = [[active.code, false]];
    for (const mod of active.pressed) out.push([mod, false]);
    // Modifiers lifted for the chord go back down if the person still holds them.
    for (const { local, sent } of active.released) if (heldMods.get(local) === sent) out.push([sent, true]);
    return out;
  }

  return {
    map(code, down) {
      if (!table) return [[code, down]];
      if (!family(code)) return down ? keyDown(code) : keyUp(code);

      const sent = table.modifiers[code] ?? code;
      if (down) {
        if (table.deferred?.includes(code) && !heldMods.has(code)) unsent.add(code);
        heldMods.set(code, sent);
        return unsent.has(code) ? [] : [[sent, true]];
      }
      heldMods.delete(code);
      if (unsent.delete(code)) return [];
      // A modifier that a chord in progress lifted is already up remotely.
      for (const active of rewrites.values()) {
        const index = active.released.findIndex((r) => r.local === code);
        if (index >= 0) {
          active.released.splice(index, 1);
          return [];
        }
      }
      return [[sent, false]];
    },
    /** Key-downs of held modifiers that were being deferred; call before a mouse button goes down. */
    flush: () => (table ? sendDeferred() : []),
    /** Forget everything held (after a blur or a release-all). */
    reset() {
      heldMods.clear();
      unsent.clear();
      rewrites.clear();
    },
  };
}
