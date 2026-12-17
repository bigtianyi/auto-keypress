import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'auto-keypress', 'content.js'), 'utf8');

class FakeKeyboardEvent extends Event {
  constructor(type, init = {}) {
    super(type, { cancelable: true });
    this.key = init.key || '';
    this.code = init.code || '';
    this.repeat = Boolean(init.repeat);
    this.ctrlKey = Boolean(init.ctrlKey);
    this.shiftKey = Boolean(init.shiftKey);
    this.altKey = Boolean(init.altKey);
    this.metaKey = Boolean(init.metaKey);
    Object.defineProperty(this, 'isTrusted', { value: init.isTrusted !== false });
  }
}

const mods = (overrides = {}) => ({
  alt: false,
  ctrl: false,
  shift: false,
  meta: false,
  ...overrides,
});

function toggleKeyOf(raw) {
  return { code: 'Escape', key: 'Escape', keyCode: 27, location: 0, modifiers: mods(), ...raw };
}

function createHarness({ storedConfig, withStorage = true } = {}) {
  const calls = [];
  const added = [];
  const storageListeners = [];
  let stored = storedConfig ? { config: storedConfig } : {};
  const fakeWindow = {
    addEventListener(type, listener, options) {
      added.push({ type, listener, options });
    },
    dispatch(event) {
      for (const entry of added) {
        if (entry.type === event.type) entry.listener(event);
      }
    },
  };
  const fakeChrome = {
    runtime: {
      lastError: undefined,
      sendMessage(message, callback) {
        calls.push(message);
        if (callback) callback();
      },
    },
  };
  if (withStorage) {
    fakeChrome.storage = {
      local: {
        get(_key, callback) {
          callback({ ...stored });
        },
      },
      onChanged: {
        addListener(fn) {
          storageListeners.push(fn);
        },
      },
    };
  }
  const context = vm.createContext({ window: fakeWindow, chrome: fakeChrome });
  vm.runInContext(SOURCE, context, { filename: 'content.js' });

  const setStoredConfig = (config, areaName = 'local') => {
    const oldValue = stored.config;
    stored = { ...stored, config };
    for (const fn of storageListeners) {
      fn({ config: { oldValue, newValue: config } }, areaName);
    }
  };

  return { calls, added, fakeWindow, setStoredConfig, context };
}

test('content.js 注册一个捕获阶段的 keydown 监听', () => {
  const { added } = createHarness();
  assert.equal(added.length, 1);
  assert.equal(added[0].type, 'keydown');
  assert.equal(added[0].options, true);
});

test('默认暂停 / 继续键为 Esc：真实（isTrusted）Esc 触发一次 TOGGLE_PAUSE 消息', () => {
  const { calls, fakeWindow } = createHarness();
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'TOGGLE_PAUSE');
  assert.deepEqual(Object.keys(calls[0]), ['type']);
});

test('存储中没有配置时默认 Esc；合成的 Esc、长按 repeat 与其他按键都不会触发', () => {
  const { calls, fakeWindow } = createHarness();
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape', isTrusted: false }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape', repeat: true }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: ' ', code: 'Space' }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keyup', { key: 'Escape', code: 'Escape' }));
  assert.deepEqual(calls, []);
});

test('默认 Esc 需修饰键完全一致：Shift+Esc 不会触发暂停', () => {
  const { calls, fakeWindow } = createHarness();
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape', shiftKey: true }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape', ctrlKey: true }));
  assert.equal(calls.length, 0);
});

test('自定义暂停 / 继续键 F8：F8 触发，Esc、Shift+F8、合成 F8 均不触发', () => {
  const { calls, fakeWindow } = createHarness({
    storedConfig: { toggleKey: toggleKeyOf({ code: 'F8', key: 'F8', keyCode: 119 }) },
  });
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'F8', code: 'F8', shiftKey: true }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'F8', code: 'F8', isTrusted: false }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'F8', code: 'F8', repeat: true }));
  assert.equal(calls.length, 0, '只有真实的 F8 才能触发');

  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'F8', code: 'F8' }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'TOGGLE_PAUSE');
});

test('自定义组合键 Ctrl + Shift + K：修饰键需完全一致，主键按 code 匹配', () => {
  const { calls, fakeWindow } = createHarness({
    storedConfig: {
      toggleKey: toggleKeyOf({
        code: 'KeyK',
        key: 'K',
        keyCode: 75,
        modifiers: mods({ ctrl: true, shift: true }),
      }),
    },
  });
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'K', code: 'KeyK', shiftKey: true }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'k', code: 'KeyK' }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true, altKey: true }));
  assert.equal(calls.length, 0);

  // 大写锁定或不同布局下 key 可能变化，但 code 一致且修饰键一致即可触发
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true }));
  assert.equal(calls.length, 1);
});

test('弹窗修改暂停 / 继续键后通过 storage.onChanged 实时生效，无需刷新页面', () => {
  const { calls, fakeWindow, setStoredConfig } = createHarness();
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  assert.equal(calls.length, 1, '默认 Esc 生效');

  setStoredConfig({ toggleKey: toggleKeyOf({ code: 'F8', key: 'F8', keyCode: 119 }) });
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  assert.equal(calls.length, 1, '改为 F8 后 Esc 不再触发');
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'F8', code: 'F8' }));
  assert.equal(calls.length, 2, 'F8 立即生效');

  // 其他存储区域的变化与无效配置会被忽略，回退为默认 Esc
  setStoredConfig({ toggleKey: toggleKeyOf({ code: 'F9', key: 'F9', keyCode: 120 }) }, 'sync');
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'F8', code: 'F8' }));
  assert.equal(calls.length, 3, '非 local 区域的变化不影响当前键位');

  setStoredConfig({ toggleKey: { code: '', key: '' } });
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  assert.equal(calls.length, 4, '无效配置回退默认 Esc');
});

test('chrome.storage 不可用时仍按默认 Esc 工作且不抛错', () => {
  const { calls, fakeWindow } = createHarness({ withStorage: false });
  assert.doesNotThrow(() => fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' })));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'TOGGLE_PAUSE');
});

test('重复执行 content.js 不会重复注册监听', () => {
  const { added, fakeWindow, context } = createHarness();
  vm.runInContext(SOURCE, context, { filename: 'content.js' });
  assert.equal(added.length, 1, '第二次执行应被 FLAG 拦截');
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  assert.equal(added.length, 1);
});

test('chrome.runtime.sendMessage 抛错时不会向外传播', () => {
  const added = [];
  const fakeWindow = {
    addEventListener(type, listener) {
      added.push({ type, listener });
    },
  };
  const fakeChrome = {
    runtime: {
      lastError: undefined,
      sendMessage() {
        throw new Error('Extension context invalidated.');
      },
    },
  };
  const context = vm.createContext({ window: fakeWindow, chrome: fakeChrome });
  vm.runInContext(SOURCE, context, { filename: 'content.js' });
  const listener = added[0].listener;
  assert.doesNotThrow(() => listener(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' })));
});
