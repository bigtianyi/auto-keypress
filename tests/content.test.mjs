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
    Object.defineProperty(this, 'isTrusted', { value: init.isTrusted !== false });
  }
}

function createHarness() {
  const calls = [];
  const added = [];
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
  const context = vm.createContext({ window: fakeWindow, chrome: fakeChrome });
  vm.runInContext(SOURCE, context, { filename: 'content.js' });
  return { calls, added, fakeWindow };
}

test('content.js 注册一个捕获阶段的 keydown 监听', () => {
  const { added } = createHarness();
  assert.equal(added.length, 1);
  assert.equal(added[0].type, 'keydown');
  assert.equal(added[0].options, true);
});

test('真实（isTrusted）Esc 触发一次 ESC_TOGGLE 消息（暂停 / 继续）', () => {
  const { calls, fakeWindow } = createHarness();
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'ESC_TOGGLE');
  assert.deepEqual(Object.keys(calls[0]), ['type']);
});

test('页面脚本合成的 Esc、长按 repeat 与其他按键都不会触发暂停', () => {
  const { calls, fakeWindow } = createHarness();
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape', isTrusted: false }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape', repeat: true }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: ' ', code: 'Space' }));
  fakeWindow.dispatch(new FakeKeyboardEvent('keyup', { key: 'Escape', code: 'Escape' }));
  assert.deepEqual(calls, []);
});

test('带修饰键的真实 Esc 仍然会切换暂停', () => {
  const { calls, fakeWindow } = createHarness();
  fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape', shiftKey: true }));
  assert.equal(calls.length, 1);
});

test('重复执行 content.js 不会重复注册监听', () => {
  const { calls, added, fakeWindow } = createHarness();
  const context = vm.createContext({ window: fakeWindow, chrome: { runtime: { lastError: undefined, sendMessage() {} } } });
  vm.runInContext(SOURCE, context, { filename: 'content.js' });
  assert.equal(added.length, 1, '第二次执行应被 FLAG 拦截');
  // 使用最初的 harness 窗口重新验证消息只发一次
  const harness = createHarness();
  harness.fakeWindow.dispatch(new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  assert.equal(harness.calls.length, 1);
  assert.equal(calls.length, 0);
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
