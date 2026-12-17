import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PRESET_LIST,
  getPresetKey,
  sanitizeKey,
  sanitizeToggleKey,
  getDefaultToggleKey,
  keyMatchesEvent,
  keyFromKeyboardEvent,
  buildDispatchEvents,
  formatKeyLabel,
  keysEqual,
  keyBindingsEqual,
  isModifierOnlyKey,
  toModifierMask,
  getReloadShortcut,
} from '../auto-keypress/keymap.js';

const mods = (overrides = {}) => ({
  alt: false,
  ctrl: false,
  meta: false,
  shift: false,
  ...overrides,
});

test('快捷按键全部合法，Space / Enter / X / 1 / ArrowDown 的派发参数正确', () => {
  assert.equal(PRESET_LIST.length, 6);
  assert.deepEqual(PRESET_LIST.map((item) => item.id), ['Space', 'Enter', 'KeyX', 'Digit1', 'KeyA', 'ArrowDown']);

  const space = buildDispatchEvents(getPresetKey('Space'));
  assert.equal(space.keyDown.type, 'keyDown');
  assert.equal(space.keyDown.code, 'Space');
  assert.equal(space.keyDown.key, ' ');
  assert.equal(space.keyDown.text, ' ');
  assert.equal(space.keyDown.unmodifiedText, ' ');
  assert.equal(space.keyDown.windowsVirtualKeyCode, 32);
  assert.equal(space.keyDown.nativeVirtualKeyCode, 32);
  assert.equal(space.keyDown.modifiers, 0);
  assert.equal(space.keyDown.autoRepeat, false);
  assert.equal(space.keyUp.type, 'keyUp');
  assert.equal(space.keyUp.code, 'Space');
  assert.equal(space.keyUp.text, undefined);

  const enter = buildDispatchEvents(getPresetKey('Enter'));
  assert.equal(enter.keyDown.type, 'keyDown');
  assert.equal(enter.keyDown.text, '\r');
  assert.equal(enter.keyDown.windowsVirtualKeyCode, 13);

  const down = buildDispatchEvents(getPresetKey('ArrowDown'));
  assert.equal(down.keyDown.type, 'rawKeyDown');
  assert.equal(down.keyDown.text, undefined);
  assert.equal(down.keyDown.key, 'ArrowDown');
  assert.equal(down.keyDown.windowsVirtualKeyCode, 40);

  const x = buildDispatchEvents(getPresetKey('KeyX'));
  assert.equal(x.keyDown.type, 'keyDown');
  assert.equal(x.keyDown.code, 'KeyX');
  assert.equal(x.keyDown.key, 'x');
  assert.equal(x.keyDown.text, 'x');
  assert.equal(x.keyDown.windowsVirtualKeyCode, 88);
  assert.equal(x.keyUp.type, 'keyUp');

  const one = buildDispatchEvents(getPresetKey('Digit1'));
  assert.equal(one.keyDown.type, 'keyDown');
  assert.equal(one.keyDown.code, 'Digit1');
  assert.equal(one.keyDown.key, '1');
  assert.equal(one.keyDown.text, '1');
  assert.equal(one.keyDown.windowsVirtualKeyCode, 49);
});

test('formatKeyLabel 按 Ctrl / Alt / Shift / Win 顺序拼接并映射特殊键名', () => {
  assert.equal(formatKeyLabel(' ', mods()), 'Space');
  assert.equal(formatKeyLabel('a', mods({ ctrl: true, shift: true })), 'Ctrl + Shift + A');
  assert.equal(formatKeyLabel('ArrowDown', mods()), '↓');
  assert.equal(formatKeyLabel('Escape', mods()), 'Esc');
  assert.equal(formatKeyLabel('Enter', mods({ meta: true, alt: true })), 'Alt + Win + Enter');
  assert.equal(formatKeyLabel(';', mods()), ';');
});

test('修饰键位掩码：Alt=1 Ctrl=2 Meta=4 Shift=8', () => {
  assert.equal(toModifierMask(mods()), 0);
  assert.equal(toModifierMask(mods({ alt: true })), 1);
  assert.equal(toModifierMask(mods({ ctrl: true })), 2);
  assert.equal(toModifierMask(mods({ meta: true })), 4);
  assert.equal(toModifierMask(mods({ shift: true })), 8);
  assert.equal(toModifierMask(mods({ ctrl: true, shift: true })), 10);
  assert.equal(toModifierMask(mods({ alt: true, ctrl: true, meta: true, shift: true })), 15);
});

test('组合键 Ctrl + A 不发送 text，类型为 rawKeyDown', () => {
  const key = sanitizeKey({
    code: 'KeyA',
    key: 'a',
    keyCode: 65,
    location: 0,
    modifiers: mods({ ctrl: true }),
  });
  assert.equal(key.label, 'Ctrl + A');
  assert.equal(key.text, '');

  const events = buildDispatchEvents(key);
  assert.equal(events.keyDown.type, 'rawKeyDown');
  assert.equal(events.keyDown.text, undefined);
  assert.equal(events.keyDown.modifiers, 2);
  assert.equal(events.keyDown.code, 'KeyA');
  assert.equal(events.keyUp.modifiers, 2);
});

test('Shift + 1 产生的 “!” 保留 shift 修饰与可打印文本', () => {
  const key = keyFromKeyboardEvent({
    key: '!',
    code: 'Digit1',
    keyCode: 49,
    location: 0,
    shiftKey: true,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
  });
  assert.ok(key);
  assert.equal(key.label, 'Shift + !');
  assert.equal(key.text, '!');
  const events = buildDispatchEvents(key);
  assert.equal(events.keyDown.type, 'keyDown');
  assert.equal(events.keyDown.modifiers, 8);
  assert.equal(events.keyDown.text, '!');
});

test('从真实键盘事件构造 Shift + A', () => {
  const key = keyFromKeyboardEvent({
    key: 'A',
    code: 'KeyA',
    keyCode: 65,
    location: 0,
    shiftKey: true,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
  });
  assert.equal(key.label, 'Shift + A');
  assert.equal(key.key, 'A');
  assert.equal(key.text, 'A');
  assert.deepEqual(key.modifiers, mods({ shift: true }));
});

test('Esc、纯修饰键与缺字段的按键会被拒绝', () => {
  assert.equal(sanitizeKey({ key: 'Escape', code: 'Escape', keyCode: 27 }), null);
  assert.equal(getPresetKey('nope'), null);

  for (const name of ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']) {
    assert.equal(isModifierOnlyKey(name), true, name);
    assert.equal(sanitizeKey({ key: name, code: `${name}Left`, keyCode: 16 }), null, name);
  }

  assert.equal(sanitizeKey(null), null);
  assert.equal(sanitizeKey({}), null);
  assert.equal(sanitizeKey({ code: 'KeyA', key: '', keyCode: 65 }), null);
});

test('sanitizeKey 在缺少 modifiers 时按未按修饰键处理', () => {
  const key = sanitizeKey({ code: 'KeyA', key: 'a', keyCode: 65 });
  assert.ok(key);
  assert.deepEqual(key.modifiers, mods());
  assert.equal(key.text, 'a');
});

test('keyCode 缺失时按 code 回退，无法回退时拒绝', () => {
  const key = sanitizeKey({ code: 'Space', key: ' ', keyCode: 0 });
  assert.equal(key.keyCode, 32);
  const enter = keyFromKeyboardEvent({ key: 'Enter', code: 'Enter', keyCode: 0 });
  assert.equal(enter.keyCode, 13);
  assert.equal(sanitizeKey({ code: 'UnknownThing', key: 'x', keyCode: 0 }), null);
});

test('Ctrl + Enter 不发送回车文本；普通 Enter 发送 \\r', () => {
  const ctrlEnter = sanitizeKey({
    code: 'Enter',
    key: 'Enter',
    keyCode: 13,
    modifiers: mods({ ctrl: true }),
  });
  assert.equal(ctrlEnter.text, '');
  assert.equal(buildDispatchEvents(ctrlEnter).keyDown.type, 'rawKeyDown');

  const plainEnter = sanitizeKey({ code: 'Enter', key: 'Enter', keyCode: 13 });
  assert.equal(plainEnter.text, '\r');
});

test('keysEqual 比较派发语义而忽略 label', () => {
  const a = getPresetKey('Space');
  const b = { ...getPresetKey('Space'), label: '空格' };
  assert.equal(keysEqual(a, b), true);
  assert.equal(keysEqual(a, getPresetKey('Enter')), false);
  assert.equal(keysEqual(a, null), false);
});

test('刷新快捷键识别：F5 / Shift+F5 / Ctrl+F5 / Ctrl+R / Ctrl+Shift+R / Meta+R', () => {
  const f5 = (modifiers = {}) => sanitizeKey({ code: 'F5', key: 'F5', keyCode: 116, modifiers });
  const r = (modifiers = {}) => sanitizeKey({ code: 'KeyR', key: 'r', keyCode: 82, modifiers });

  assert.deepEqual(getReloadShortcut(f5()), { type: 'reload', ignoreCache: false });
  assert.deepEqual(getReloadShortcut(f5({ shift: true })), { type: 'reload', ignoreCache: true });
  assert.deepEqual(getReloadShortcut(f5({ ctrl: true })), { type: 'reload', ignoreCache: true });
  assert.deepEqual(getReloadShortcut(r({ ctrl: true })), { type: 'reload', ignoreCache: false });
  assert.deepEqual(getReloadShortcut(r({ ctrl: true, shift: true })), { type: 'reload', ignoreCache: true });
  assert.deepEqual(getReloadShortcut(r({ meta: true })), { type: 'reload', ignoreCache: false });

  // 带 Alt 或缺少主修饰键的 R、Meta+F5 都不是刷新快捷键，继续走普通按键派发
  assert.equal(getReloadShortcut(r()), null);
  assert.equal(getReloadShortcut(r({ alt: true, ctrl: true })), null);
  assert.equal(getReloadShortcut(f5({ meta: true })), null);
  assert.equal(getReloadShortcut(f5({ alt: true })), null);
  assert.equal(getReloadShortcut(getPresetKey('Space')), null);
  assert.equal(getReloadShortcut(null), null);
});

test('getPresetKey 返回独立副本，修改不会污染内置预设', () => {
  const a = getPresetKey('Space');
  a.key = 'x';
  a.modifiers.ctrl = true;
  const b = getPresetKey('Space');
  assert.equal(b.key, ' ');
  assert.equal(b.modifiers.ctrl, false);
});

test('暂停 / 继续键：默认 Esc 合法且返回独立副本；纯修饰键与缺字段仍被拒绝', () => {
  const def = getDefaultToggleKey();
  assert.ok(def);
  assert.equal(def.label, 'Esc');
  assert.equal(def.code, 'Escape');
  assert.equal(def.key, 'Escape');
  assert.equal(def.keyCode, 27);
  assert.deepEqual(def.modifiers, mods());

  const copy = getDefaultToggleKey();
  copy.modifiers.shift = true;
  assert.equal(getDefaultToggleKey().modifiers.shift, false, '默认键应返回新对象');

  assert.equal(sanitizeToggleKey({ code: 'Escape', key: 'Escape' }).label, 'Esc');
  assert.equal(sanitizeToggleKey({ code: 'F8', key: 'F8' }).label, 'F8');
  const combo = sanitizeToggleKey({
    code: 'KeyK',
    key: 'K',
    keyCode: 75,
    modifiers: mods({ ctrl: true, shift: true }),
  });
  assert.equal(combo.label, 'Ctrl + Shift + K');
  assert.deepEqual(combo.modifiers, mods({ ctrl: true, shift: true }));

  for (const name of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']) {
    assert.equal(sanitizeToggleKey({ key: name, code: `${name}Left`, keyCode: 16 }), null, name);
  }
  assert.equal(sanitizeToggleKey(null), null);
  assert.equal(sanitizeToggleKey({ code: 'F8', key: '', keyCode: 119 }), null);
  assert.equal(sanitizeToggleKey({ code: 'UnknownThing', key: 'x', keyCode: 0 }), null);
});

test('keyMatchesEvent：修饰键需完全一致，主键优先按 code 比较', () => {
  const esc = getDefaultToggleKey();
  const ev = (overrides = {}) => ({
    key: 'Escape',
    code: 'Escape',
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...overrides,
  });
  assert.equal(keyMatchesEvent(esc, ev()), true);
  assert.equal(keyMatchesEvent(esc, ev({ shiftKey: true })), false);
  assert.equal(keyMatchesEvent(esc, ev({ ctrlKey: true })), false);
  assert.equal(keyMatchesEvent(esc, ev({ altKey: true })), false);
  assert.equal(keyMatchesEvent(esc, ev({ metaKey: true })), false);
  assert.equal(keyMatchesEvent(esc, ev({ key: 'Enter', code: 'Enter' })), false);

  const f8 = sanitizeToggleKey({ code: 'F8', key: 'F8', keyCode: 119 });
  assert.equal(keyMatchesEvent(f8, ev({ key: 'F8', code: 'F8' })), true);
  assert.equal(keyMatchesEvent(f8, ev({ key: 'F8', code: 'F8', altKey: true })), false);

  const combo = sanitizeToggleKey({
    code: 'KeyK',
    key: 'K',
    keyCode: 75,
    modifiers: mods({ ctrl: true, shift: true }),
  });
  assert.equal(keyMatchesEvent(combo, ev({ key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true })), true);
  // 键盘布局 / 大小写导致 key 不同，只要 code 与修饰键一致仍然匹配
  assert.equal(keyMatchesEvent(combo, ev({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true })), true);
  assert.equal(keyMatchesEvent(combo, ev({ key: 'K', code: 'KeyK', ctrlKey: true })), false);
  assert.equal(keyMatchesEvent(null, ev()), false);
  assert.equal(keyMatchesEvent(esc, null), false);
});

test('keyBindingsEqual：按修饰键 + 主键（优先 code）比较快捷键绑定，忽略 label / text 差异', () => {
  const k = sanitizeKey({ code: 'KeyK', key: 'k', keyCode: 75, text: 'k' });
  const kUpper = sanitizeKey({ code: 'KeyK', key: 'K', keyCode: 75, text: 'K' });
  const shiftK = sanitizeKey({ code: 'KeyK', key: 'K', keyCode: 75, modifiers: mods({ shift: true }) });
  const j = sanitizeKey({ code: 'KeyJ', key: 'j', keyCode: 74 });

  assert.equal(keyBindingsEqual(k, kUpper), true, '大小写 / 文本不同但 code 与修饰键一致视为同一绑定');
  assert.equal(keyBindingsEqual(k, j), false);
  assert.equal(keyBindingsEqual(k, shiftK), false, '修饰键必须完全一致');
  assert.equal(keyBindingsEqual(k, { ...k, label: '改了展示名' }), true);
  assert.equal(keyBindingsEqual(k, null), false);
  assert.equal(keyBindingsEqual(null, k), false);
  assert.equal(keyBindingsEqual(undefined, undefined), false);
  assert.equal(keyBindingsEqual({ key: 'k', modifiers: mods() }, { key: 'k', modifiers: mods() }), true, '缺少 code 时按 key 比较');
});
