import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { parseSync } from 'vite';
import { shortcuts, shortcutKeys } from '../preview/keyboard-shortcuts.mjs';

// Local modes can share a key. A global binding must work in every mode.
for (const apple of [true, false]) {
  test('shortcut ownership is unambiguous on '+(apple ? 'Mac' : 'Ctrl keyboards'), () => {
    const bindings = new Map();
    for (const [id, action] of Object.entries(shortcuts)) {
      const { scope, label, aliases = [] } = action;
      assert.ok(scope && label && action.keys, id+' needs a scope, keys and a label');
      for (const chord of [...shortcutKeys(id, apple).split(' '), ...aliases]) {
        const key = chord === '+' ? chord : chord.toLowerCase().split('+').sort().join('+');
        const owners = bindings.get(key) ?? [];
        for (const owner of owners) {
          assert.ok(owner.scope !== scope && owner.scope !== 'global' && scope !== 'global',
            chord+' is already assigned to '+owner.id+' and conflicts with '+id);
        }
        owners.push({id, scope});
        bindings.set(key, owners);
      }
    }
  });
}

test('shortcut alternatives and platform modifiers expand for assistive technology', () => {
  assert.equal(shortcutKeys('furniture.redo',true),'Meta+Shift+Z');
  assert.equal(shortcutKeys('furniture.redo',false),'Control+Shift+Z');
  assert.equal(shortcutKeys('camera.orbit'),'Shift+ArrowLeft Shift+ArrowRight Shift+ArrowUp Shift+ArrowDown');
  assert.equal(shortcutKeys('walk.move'),'W S');
  assert.equal(shortcutKeys('walk.tilt'),'ArrowUp ArrowDown');
  assert.equal(shortcutKeys('walk.strafe'),'A D');
});

test('UI modules refer to registered shortcut IDs', () => {
  const seen = new Set();
  const helpers = new Map([
    ['keyHint',0], ['learnShortcut',0], ['shortcutKeys',0], ['shortcutHelp',1],
    ['addShortcut',1], ['addDialogShortcut',2],
  ]);
  for (const folder of ['preview','hosted']) {
    const directory = new URL('../'+folder+'/',import.meta.url);
    for (const name of readdirSync(directory)) {
      if (!name.endsWith('.mjs') || name.startsWith('keyboard-')) continue;
      const source = readFileSync(new URL(name,directory),'utf8');
      if (!source.includes('keyboard-hints.mjs')) continue;
      // Parse literal calls, including nested button constructors. Commands
      // selected dynamically from lists are exercised in the browser tests.
      const {program} = parseSync(name,source);
      function visit(node) {
        if (!node || typeof node !== 'object') return;
        if (node.type==='Literal' && Object.hasOwn(shortcuts,node.value)) seen.add(node.value);
        if (node.type==='CallExpression' && helpers.has(node.callee.name)) {
          const id = node.arguments[helpers.get(node.callee.name)];
          for (const arg of id?.type==='ArrayExpression' ? id.elements : [id]) {
            if (arg?.type==='Literal') assert.ok(Object.hasOwn(shortcuts,arg.value),name+' uses unknown shortcut '+arg.value);
          }
        }
        for (const child of Object.values(node)) visit(child);
      }
      visit(program);
    }
  }
  assert.deepEqual(Object.keys(shortcuts).filter(id=>!seen.has(id)),[],'remove unused assignments to free their keys');
});
