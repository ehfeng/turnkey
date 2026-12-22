# Choosing and teaching shortcuts

Begin with the task someone repeats. A designer may nudge a chair thirty times in a minute. They may export its schedule once. Nudge benefits from arrow keys while the chair is selected. Export can stay a labeled button with ordinary keyboard access.

## Decide what deserves a key

1. Make the control usable with Tab, Enter and Space first. For occasional actions, this can be the whole keyboard design.
2. Look for an established pattern in the [live inventory](../preview/keyboard-shortcuts.mjs). Esc dismisses the innermost active interaction. Arrows act on what has focus. Shift refines or reverses an action. Use the platform modifier for shared editing conventions.
3. Choose the narrowest scope where the action makes sense. Check what can be active at the same time. For example, a panorama can open while furniture is selected. Its arrow key must turn the view without nudging the chair.
4. Keep unmodified letters and numbers available for frequent tools. Before claiming one globally, describe the repeated task, why a focused shortcut falls short and what future action might need the same key. Leave speculative bindings out of the inventory. Release an assignment when removing its action.

## Wire it once

In [keyboard-shortcuts.mjs](../preview/keyboard-shortcuts.mjs), give the action a stable ID, a scope, keys and a short label. Reuse the same ID across viewers for the same action. Different meanings of Esc need different IDs. Spaces separate alternatives and `+` combines keys. `Mod` displays as Command or Ctrl. `Arrows` expands to four directions. List accepted aliases for conflict checks.

Use the [shared helpers](../preview/keyboard-hints.mjs) in the UI. For example, a walkthrough uses these calls at different points in its lifecycle.

```js
addShortcut(exitButton, 'walk.exit')
const exitKey = shortcutKeys('walk.exit')

// In the accepted keyboard path, before removing the button
learnShortcut('walk.exit')
```

- Use `addShortcut(control, id)` for a button and `addDialogShortcut(dialog, closeButton, id)` for native dialog dismissal. They keep the keycap out of layout and provide a reminder on hover and keyboard focus. When another action takes over a key, call `setShortcutActive(control, false)` until the original action can use it again.
- For gestures on a canvas or selection, use `keyHint(id)` in a `tk-hint-group` and `shortcutHelp(target, ids)` on the relevant focusable target. Pass an empty list when the context ends. Apply `shortcutKeys(id)` for the active `aria-keyshortcuts`. A new viewer surface can offer `createShowHintsButton()` once.
- Handle commands in the component that owns focus or the active mode. Respect native editing, composition, modifiers, dialogs and events handled by other controls. Avoid key repeat for one-shot commands. Consume a keystroke only when the action owns it.
- Call `learnShortcut(id)` only when the keyboard action succeeds. For asynchronous edits wait for acceptance. A blocked step, canceled change, pointer click, remote edit or agent action teaches nothing.

The viewer stores action IDs and bindings locally per browser origin. A changed binding becomes visible again. Storage-restricted previews remember only for the life of the page. Reduced motion skips the animation. Touch-first browsers reveal hints after keyboard use.

## Verify

Run `node --test tests/keyboard-shortcuts.test.mjs`. It checks the inventory on both modifier conventions, duplicate bindings in a scope, conflicts with global assignments and literal references to the shared helpers. It cannot infer which modes overlap. Test that interaction in the relevant viewer.

For a browser check, set `PLAYWRIGHT_MODULE=playwright-core` and point `CHROMIUM_EXECUTABLE` at a local Chromium binary. Run the relevant fixture, for example `node --test tests/review-sconce-browser.test.mjs`. Check first use, a conflicting focus target, hover or Tab after learning, and **Show hints**. Confirm a narrow layout still fits and the active button stays put.
