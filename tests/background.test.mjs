import test from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultConfig } from '../auto-keypress/config.js';
import { getPresetKey, sanitizeKey } from '../auto-keypress/keymap.js';

/**
 * 内存版 chrome API 模拟：覆盖 background.js 用到的全部接口。
 */
function createChromeMock() {
  const listeners = {
    message: [],
    detach: [],
    removed: [],
    installed: [],
    startup: [],
  };
  const log = {
    attachCalls: [],
    attach: [],
    detach: [],
    commands: [],
    badge: [],
    badgeColors: [],
    titles: [],
    scriptingCalls: [],
  };
  const state = { tabs: new Map([[1, { id: 1 }]]) };
  const fail = { attach: null, scripting: null };
  const hold = { attach: null };

  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
      onStartup: { addListener: (fn) => listeners.startup.push(fn) },
    },
    scripting: {
      executeScript: async ({ target, files }) => {
        log.scriptingCalls.push({
          tabId: target.tabId,
          allFrames: target.allFrames,
          files: [...files],
        });
        if (fail.scripting) throw new Error(fail.scripting);
        return [];
      },
    },
    tabs: {
      query: async () => [...state.tabs.values()],
      get: async (id) => {
        if (!state.tabs.has(id)) throw new Error(`No tab with id: ${id}`);
        return state.tabs.get(id);
      },
      onRemoved: { addListener: (fn) => listeners.removed.push(fn) },
    },
    debugger: {
      attach: async (target, version) => {
        log.attachCalls.push({ ...target, version });
        if (fail.attach) throw new Error(fail.attach);
        if (hold.attach) await hold.attach;
        log.attach.push({ ...target, version });
      },
      detach: async (target) => {
        log.detach.push(target.tabId);
      },
      sendCommand: async (target, method, params) => {
        log.commands.push({
          tabId: target.tabId,
          method,
          params: structuredClone(params),
          at: performance.now(),
        });
      },
      onDetach: { addListener: (fn) => listeners.detach.push(fn) },
    },
    action: {
      setBadgeText: async ({ text }) => {
        log.badge.push(text);
      },
      setBadgeBackgroundColor: async ({ color }) => {
        log.badgeColors.push(color);
      },
      setBadgeTextColor: async () => {},
      setTitle: async ({ title }) => {
        log.titles.push(title);
      },
    },
  };

  return { chrome, listeners, log, state, fail, hold };
}

let importCounter = 0;

async function setup() {
  const mock = createChromeMock();
  globalThis.chrome = mock.chrome;
  importCounter += 1;
  await import(`../auto-keypress/background.js?case=${importCounter}`);
  return mock;
}

function send(mock, message) {
  return new Promise((resolve, reject) => {
    const handler = mock.listeners.message[0];
    if (typeof handler !== 'function') {
      reject(new Error('onMessage listener was not registered'));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timeout waiting for response: ${message.type}`));
    }, 3000);
    const done = (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(response);
    };
    const keepChannelOpen = handler(message, {}, done);
    if (keepChannelOpen !== true && !settled) {
      clearTimeout(timer);
      reject(new Error(`Listener did not respond synchronously: ${message.type}`));
    }
  });
}

async function waitFor(predicate, { timeout = 2000, interval = 5, label = 'condition' } = {}) {
  const start = performance.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (performance.now() - start > timeout) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

async function getState(mock) {
  const res = await send(mock, { type: 'GET_STATE' });
  assert.equal(res.ok, true);
  return res.state;
}

async function waitForIdle(mock, label = 'idle') {
  return waitFor(
    async () => {
      const state = await getState(mock);
      return state.active || state.starting ? false : state;
    },
    { label, timeout: 3000 }
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stepsConfig(steps, repeatCount = 0) {
  return { steps, repeatCount };
}

function singleSpace(holdMs, gapMs, repeatCount) {
  return stepsConfig([{ key: getPresetKey('Space'), holdMs, gapMs }], repeatCount);
}

test('有限次数单键循环：Space 3 轮，按下/抬起成对且节奏正确，结束后自动停止并清理调试器', async () => {
  const mock = await setup();
  const config = singleSpace(20, 20, 3);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  assert.equal(started.state.active, true);
  assert.equal(started.state.keyLabel, 'Space');
  assert.equal(started.state.stepCount, 1);
  assert.equal(started.state.toggleKeyLabel, 'Esc', '未指定时默认暂停 / 继续键为 Esc');

  const finalState = await waitForIdle(mock, 'completed session');
  assert.equal(finalState.lastResult.reason, 'completed');
  assert.equal(finalState.lastResult.count, 3);
  assert.equal(finalState.lastResult.cycles, 3);
  assert.equal(finalState.lastResult.error, null);
  assert.equal(finalState.count, 0, '空闲快照不保留上一会话计数');

  const commands = mock.log.commands;
  assert.equal(commands.length, 6);
  assert.deepEqual(
    commands.map((c) => c.params.type),
    ['keyDown', 'keyUp', 'keyDown', 'keyUp', 'keyDown', 'keyUp']
  );
  for (let i = 0; i < commands.length; i += 2) {
    const down = commands[i];
    const up = commands[i + 1];
    assert.equal(down.method, 'Input.dispatchKeyEvent');
    assert.equal(down.tabId, 1);
    assert.equal(down.params.text, ' ');
    assert.equal(down.params.code, 'Space');
    assert.equal(down.params.windowsVirtualKeyCode, 32);
    assert.equal(up.params.type, 'keyUp');
    assert.equal(up.params.code, 'Space');
    assert.ok(up.at - down.at >= 12, `按住时长过短: ${up.at - down.at}`);
    if (i + 2 < commands.length) {
      assert.ok(commands[i + 2].at - up.at >= 12, `间隔过短: ${commands[i + 2].at - up.at}`);
    }
  }

  assert.deepEqual(mock.log.scriptingCalls, [
    { tabId: 1, allFrames: true, files: ['content.js'] },
  ]);
  assert.deepEqual(mock.log.attach, [{ tabId: 1, version: '1.3' }]);
  assert.deepEqual(mock.log.detach, [1]);
  assert.deepEqual(mock.log.badge, ['ON', '']);
  assert.ok(mock.log.titles.some((t) => t.includes('运行中')));
  assert.equal(mock.log.titles.at(-1), '按键连发器');
});

test('按键序列 X → 1：按顺序循环 3 轮，共派发 6 次真实按键并正确计数', async () => {
  const mock = await setup();
  const config = stepsConfig(
    [
      { key: getPresetKey('KeyX'), holdMs: 20, gapMs: 25 },
      { key: getPresetKey('Digit1'), holdMs: 20, gapMs: 25 },
    ],
    3
  );

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  assert.equal(started.state.keyLabel, 'X → 1');
  assert.deepEqual(started.state.stepLabels, ['X', '1']);
  assert.equal(started.state.stepCount, 2);
  assert.equal(started.state.stepIndex, 0);

  const idle = await waitForIdle(mock, 'X→1 completed');
  assert.equal(idle.lastResult.reason, 'completed');
  assert.equal(idle.lastResult.count, 6, '3 轮 × 2 个按键');
  assert.equal(idle.lastResult.cycles, 3);
  assert.equal(idle.lastResult.keyLabel, 'X → 1');
  assert.equal(idle.lastResult.error, null);

  const commands = mock.log.commands;
  assert.equal(commands.length, 12);
  const expected = [
    ['keyDown', 'KeyX', 'x', 'x', 88],
    ['keyUp', 'KeyX', 'x', undefined, 88],
    ['keyDown', 'Digit1', '1', '1', 49],
    ['keyUp', 'Digit1', '1', undefined, 49],
  ];
  for (let i = 0; i < commands.length; i += 1) {
    const cmd = commands[i];
    const exp = expected[i % 4];
    assert.equal(cmd.method, 'Input.dispatchKeyEvent');
    assert.equal(cmd.params.type, exp[0], `命令 ${i} 类型`);
    assert.equal(cmd.params.code, exp[1], `命令 ${i} code`);
    assert.equal(cmd.params.key, exp[2], `命令 ${i} key`);
    assert.equal(cmd.params.text, exp[3], `命令 ${i} text`);
    assert.equal(cmd.params.windowsVirtualKeyCode, exp[4], `命令 ${i} keyCode`);
  }
  // 每个 keyDown 后紧跟同键 keyUp
  for (let i = 0; i < commands.length; i += 2) {
    assert.equal(commands[i + 1].params.code, commands[i].params.code);
    assert.ok(commands[i + 1].at - commands[i].at >= 12, '按住时长过短');
  }
  assert.deepEqual(mock.log.badge, ['ON', '']);
  assert.deepEqual(mock.log.detach, [1]);
});

test('每个按键拥有独立的按住时长与间隔：X(30/40) → 1(80/90)', async () => {
  const mock = await setup();
  const config = stepsConfig(
    [
      { key: getPresetKey('KeyX'), holdMs: 30, gapMs: 40 },
      { key: getPresetKey('Digit1'), holdMs: 80, gapMs: 90 },
    ],
    1
  );

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  const idle = await waitForIdle(mock, 'timing completed');
  assert.equal(idle.lastResult.reason, 'completed');
  assert.equal(idle.lastResult.count, 2);
  assert.equal(idle.lastResult.cycles, 1);

  const [downX, upX, down1, up1] = mock.log.commands;
  assert.deepEqual(mock.log.commands.map((c) => c.params.type), ['keyDown', 'keyUp', 'keyDown', 'keyUp']);
  const holdX = upX.at - downX.at;
  const gapX = down1.at - upX.at;
  const hold1 = up1.at - down1.at;
  assert.ok(holdX >= 24 && holdX < 300, `X 按住时长应约为 30ms，实际 ${holdX.toFixed(1)}ms`);
  assert.ok(gapX >= 34 && gapX < 400, `X 间隔应约为 40ms，实际 ${gapX.toFixed(1)}ms`);
  assert.ok(hold1 >= 72 && hold1 < 400, `1 按住时长应约为 80ms，实际 ${hold1.toFixed(1)}ms`);
});

test('结束后可以再次启动，不会残留上一次会话（含旧版单键配置兼容）', async () => {
  const mock = await setup();
  const config = singleSpace(10, 10, 1);

  const first = await send(mock, { type: 'START', config });
  assert.equal(first.ok, true, '未传 tabId 时应通过 chrome.tabs.query 找到当前标签页');
  let idle = await waitForIdle(mock);
  assert.equal(idle.lastResult.reason, 'completed');
  assert.equal(idle.lastResult.count, 1);

  const second = await send(mock, {
    type: 'START',
    tabId: 1,
    // 旧版单键结构（不含 steps），验证兼容迁移
    config: { key: getPresetKey('Enter'), holdMs: 10, gapMs: 10, repeatCount: 1 },
  });
  assert.equal(second.ok, true);
  idle = await waitForIdle(mock);
  assert.equal(idle.lastResult.reason, 'completed');
  assert.equal(idle.lastResult.keyLabel, 'Enter');
  assert.equal(idle.lastResult.count, 1);
  assert.equal(mock.log.commands.length, 4);
  assert.equal(mock.log.commands[2].params.type, 'keyDown');
  assert.equal(mock.log.commands[2].params.text, '\r');
});

test('自定义暂停 / 继续键 F8：状态带 toggleKeyLabel，徽标标题提示 F8，TOGGLE_PAUSE 正常暂停 / 继续', async () => {
  const mock = await setup();
  const config = {
    steps: [{ key: getPresetKey('KeyX'), holdMs: 400, gapMs: 30 }],
    repeatCount: 1,
    toggleKey: { code: 'F8', key: 'F8', keyCode: 119, modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
  };

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  assert.equal(started.state.toggleKeyLabel, 'F8');
  await waitFor(() => mock.log.titles.includes('按键连发器 · 运行中（按 F8 暂停）'), {
    label: 'running title with F8',
  });

  await waitFor(async () => {
    const state = await getState(mock);
    return state.active && mock.log.commands.length >= 1 ? state : null;
  }, { label: 'custom toggle first keyDown' });

  const paused = await send(mock, { type: 'TOGGLE_PAUSE' });
  assert.equal(paused.ok, true);
  assert.equal(paused.state.paused, true);
  assert.equal(paused.state.toggleKeyLabel, 'F8');
  await waitFor(() => mock.log.titles.includes('按键连发器 · 已暂停（按 F8 继续）'), {
    label: 'paused title with F8',
  });

  const resumed = await send(mock, { type: 'TOGGLE_PAUSE' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state.paused, false);
  await waitFor(() => mock.log.titles.includes('按键连发器 · 运行中（按 F8 暂停）'), {
    label: 'resumed title with F8',
  });

  const idle = await waitForIdle(mock, 'completed custom toggle session');
  assert.equal(idle.lastResult.reason, 'completed');
  assert.equal(idle.toggleKeyLabel, null, '空闲快照不保留上一会话的键位');
  assert.equal(mock.log.titles.at(-1), '按键连发器');
});

test('目标按键与暂停 / 继续键冲突、或暂停 / 继续键无效时拒绝启动', async () => {
  const mock = await setup();
  const f8 = { code: 'F8', key: 'F8', keyCode: 119 };

  const conflict = await send(mock, {
    type: 'START',
    tabId: 1,
    config: { steps: [{ key: f8, holdMs: 50, gapMs: 100 }], repeatCount: 0, toggleKey: f8 },
  });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /第 1 个按键不能与暂停 \/ 继续键（F8）相同/);
  assert.equal(mock.log.attachCalls.length, 0, '配置冲突时不应连接调试器');

  const badToggle = await send(mock, {
    type: 'START',
    tabId: 1,
    config: {
      steps: [{ key: getPresetKey('KeyX'), holdMs: 50, gapMs: 100 }],
      repeatCount: 0,
      toggleKey: { code: 'ShiftLeft', key: 'Shift', keyCode: 16 },
    },
  });
  assert.equal(badToggle.ok, false);
  assert.match(badToggle.error, /暂停 \/ 继续键无效/);
  assert.equal(mock.log.attachCalls.length, 0);
});

test('保持按下期间按 Esc：暂停而不是停止，立即补发 keyUp 且不计数卡键；再按 Esc 从下一个按键继续', async () => {
  const mock = await setup();
  const config = stepsConfig(
    [
      { key: getPresetKey('KeyX'), holdMs: 400, gapMs: 30 },
      { key: getPresetKey('Digit1'), holdMs: 20, gapMs: 20 },
    ],
    1
  );

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);

  await waitFor(async () => {
    const state = await getState(mock);
    return state.active && mock.log.commands.length >= 1 ? state : null;
  }, { label: 'first keyDown' });
  assert.equal(mock.log.commands.length, 1, '此时应处于保持按下阶段');
  assert.equal(mock.log.commands[0].params.type, 'keyDown');
  assert.equal(mock.log.commands[0].params.code, 'KeyX');

  const paused = await send(mock, { type: 'ESC_TOGGLE' });
  assert.equal(paused.ok, true);
  assert.equal(paused.state.active, true, 'Esc 应暂停而不是结束会话');
  assert.equal(paused.state.paused, true);
  assert.equal(paused.state.phase, 'paused');

  const pausedState = await waitFor(async () => {
    const state = await getState(mock);
    return state.paused && state.count === 1 && mock.log.commands.length === 2 ? state : null;
  }, { label: 'paused after keyUp' });
  assert.equal(pausedState.active, true);
  assert.deepEqual(
    mock.log.commands.map((c) => `${c.params.type}:${c.params.code}`),
    ['keyDown:KeyX', 'keyUp:KeyX'],
    '暂停时应立即补发 keyUp，不能卡键'
  );
  assert.equal(mock.log.detach.length, 0, '暂停期间不解除调试器连接');
  assert.ok(mock.log.badge.includes('II'), '暂停时徽标应切换为 II');
  assert.ok(mock.log.titles.some((t) => t.includes('已暂停')));
  assert.ok(mock.log.badgeColors.includes('#D97706'));

  // 暂停期间不应再派发任何按键
  await sleep(160);
  assert.equal(mock.log.commands.length, 2, '暂停期间不能继续发送按键');
  assert.equal((await getState(mock)).paused, true);

  // 再按 Esc 继续：已完成的第 1 个按键不会重按，直接从第 2 个按键继续
  const resumed = await send(mock, { type: 'ESC_TOGGLE' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state.paused, false);
  assert.equal(resumed.state.stepIndex, 1);
  assert.equal(resumed.state.active, true);

  const idle = await waitForIdle(mock, 'completed after resume');
  assert.equal(idle.lastResult.reason, 'completed');
  assert.equal(idle.lastResult.count, 2);
  assert.equal(idle.lastResult.cycles, 1);
  assert.equal(idle.lastResult.error, null);
  assert.deepEqual(
    mock.log.commands.map((c) => `${c.params.type}:${c.params.code}`),
    ['keyDown:KeyX', 'keyUp:KeyX', 'keyDown:Digit1', 'keyUp:Digit1'],
    '恢复后应从第 2 个按键继续，而不是重按 X'
  );
  assert.equal(mock.log.badge.at(-1), '');
  assert.deepEqual(mock.log.detach, [1]);
});

test('PAUSE / RESUME 显式暂停继续；暂停期间停止：干净结束并清理', async () => {
  const mock = await setup();
  const config = singleSpace(400, 50, 0);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);

  await waitFor(() => mock.log.commands.length === 1, { label: 'keyDown before pause' });
  const paused = await send(mock, { type: 'PAUSE' });
  assert.equal(paused.state.paused, true);
  await waitFor(() => mock.log.commands.length === 2, { label: 'keyUp on pause' });
  assert.deepEqual(mock.log.commands.map((c) => c.params.type), ['keyDown', 'keyUp']);

  const resumed = await send(mock, { type: 'RESUME' });
  assert.equal(resumed.state.paused, false);
  await waitFor(() => mock.log.commands.length >= 3, { label: 'keyDown after resume' });

  const stopped = await send(mock, { type: 'STOP' });
  assert.equal(stopped.state.active, false);
  assert.equal(stopped.state.lastResult.reason, 'user');
  assert.ok(stopped.state.lastResult.durationMs >= 0);
  assert.equal(stopped.state.lastResult.error, null);

  // 停止时若正按住某键，应补发 keyUp 且计数与抬起次数一致
  const downs = mock.log.commands.filter((c) => c.params.type === 'keyDown').length;
  const ups = mock.log.commands.filter((c) => c.params.type === 'keyUp').length;
  assert.equal(ups, downs, 'keyDown 与 keyUp 必须成对');
  assert.equal(stopped.state.lastResult.count, ups);
  assert.deepEqual(mock.log.detach, [1]);
  assert.equal(mock.log.badge.at(-1), '');
});

test('暂停态下直接停止：不发送多余按键，原因记为 user', async () => {
  const mock = await setup();
  const config = singleSpace(400, 50, 0);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  await waitFor(() => mock.log.commands.length === 1, { label: 'keyDown' });

  await send(mock, { type: 'ESC_TOGGLE' });
  await waitFor(async () => {
    const state = await getState(mock);
    return state.paused && state.count === 1 ? state : null;
  }, { label: 'paused' });

  const stopStartedAt = performance.now();
  const stopped = await send(mock, { type: 'STOP' });
  const elapsed = performance.now() - stopStartedAt;
  assert.equal(stopped.state.active, false);
  assert.equal(stopped.state.paused, false);
  assert.equal(stopped.state.lastResult.reason, 'user');
  assert.equal(stopped.state.lastResult.count, 1);
  assert.ok(elapsed < 250, `暂停态停止应立即完成，实际 ${elapsed}ms`);
  assert.deepEqual(mock.log.commands.map((c) => c.params.type), ['keyDown', 'keyUp']);
  assert.deepEqual(mock.log.detach, [1]);
  assert.equal(mock.log.badge.at(-1), '');
});

test('间隔等待期间暂停 / 继续：不补发多余按键，且能立即打断长等待', async () => {
  const mock = await setup();
  const config = singleSpace(10, 10000, 0);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);

  await waitFor(
    async () => {
      const state = await getState(mock);
      return state.active && state.phase === 'gap' && state.count === 1;
    },
    { label: 'gap phase' }
  );
  assert.equal(mock.log.commands.length, 2);

  const pauseStartedAt = performance.now();
  const paused = await send(mock, { type: 'PAUSE' });
  const pauseElapsed = performance.now() - pauseStartedAt;
  assert.equal(paused.state.paused, true);
  assert.ok(pauseElapsed < 200, `暂停应打断 10s 间隔等待，实际 ${pauseElapsed}ms`);
  assert.equal(mock.log.commands.length, 2, '间隔阶段暂停不应发送多余按键');

  await sleep(120);
  assert.equal(mock.log.commands.length, 2);
  assert.equal((await getState(mock)).paused, true);

  const resumed = await send(mock, { type: 'RESUME' });
  assert.equal(resumed.state.paused, false);

  const stopStartedAt = performance.now();
  const stopped = await send(mock, { type: 'STOP' });
  const stopElapsed = performance.now() - stopStartedAt;
  assert.equal(stopped.state.lastResult.reason, 'user');
  assert.equal(stopped.state.lastResult.count, 1);
  assert.equal(mock.log.commands.length, 2);
  assert.ok(stopElapsed < 300, `停止应打断长等待，实际 ${stopElapsed}ms`);
});

test('启动失败：映射开发者工具占用与受限页面错误，且不残留启动状态', async () => {
  const mock = await setup();
  const config = singleSpace(10, 10, 1);

  mock.fail.attach = 'Another debugger is already attached to the tab with id: 1.';
  let res = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(res.ok, false);
  assert.match(res.error, /开发者工具或其他调试器/);
  assert.equal(mock.log.attach.length, 0);

  mock.fail.attach = 'Cannot access a chrome:// URL';
  res = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(res.ok, false);
  assert.match(res.error, /当前页面不支持模拟按键/);

  mock.fail.attach = 'Something unexpected happened';
  res = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(res.ok, false);
  assert.match(res.error, /启动失败：Something unexpected happened/);

  // 失败后 activeStart 应已清理，可以重新启动
  mock.fail.attach = null;
  const retry = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(retry.ok, true);
  const idle = await waitForIdle(mock);
  assert.equal(idle.lastResult.reason, 'completed');
});

test('参数非法时拒绝启动，不连接调试器', async () => {
  const mock = await setup();

  const res = await send(mock, {
    type: 'START',
    tabId: 1,
    config: singleSpace(5, 100, 1),
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /按住时长/);
  assert.equal(mock.log.attachCalls.length, 0);

  const esc = await send(mock, {
    type: 'START',
    tabId: 1,
    config: stepsConfig([
      { key: getPresetKey('KeyX'), holdMs: 50, gapMs: 100 },
      { key: { key: 'Escape', code: 'Escape', keyCode: 27, modifiers: {} }, holdMs: 50, gapMs: 100 },
    ]),
  });
  assert.equal(esc.ok, false);
  assert.match(esc.error, /第 2 个按键不能是 Esc/);
  assert.equal(mock.log.attachCalls.length, 0);

  const empty = await send(mock, {
    type: 'START',
    tabId: 1,
    config: stepsConfig([], 0),
  });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /至少添加一个按键/);
});

test('重复启动会被拒绝', async () => {
  const mock = await setup();
  const config = singleSpace(50, 5000, 0);

  const first = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(first.ok, true);

  const second = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(second.ok, false);
  assert.match(second.error, /正在运行或启动中/);

  const stopped = await send(mock, { type: 'STOP' });
  assert.equal(stopped.state.active, false);
  assert.equal(mock.log.commands.length, 2);
});

test('按住期间目标标签页被关闭：干净停止并标记 tab_closed', async () => {
  const mock = await setup();
  const config = singleSpace(500, 50, 0);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  await waitFor(() => mock.log.commands.length === 1, { label: 'keyDown' });

  for (const listener of mock.listeners.removed) listener(1);

  const idle = await waitForIdle(mock);
  assert.equal(idle.lastResult.reason, 'tab_closed');
  assert.equal(idle.lastResult.error, null);
  assert.equal(idle.lastResult.count, 1);
  assert.deepEqual(
    mock.log.commands.map((c) => c.params.type),
    ['keyDown', 'keyUp']
  );
  assert.equal(mock.log.badge.at(-1), '');
});

test('用户取消调试提示条：停止并给出明确错误', async () => {
  const mock = await setup();
  const config = singleSpace(1000, 50, 0);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  await waitFor(() => mock.log.commands.length === 1, { label: 'keyDown' });

  for (const listener of mock.listeners.detach) listener({ tabId: 1 }, 'canceled_by_user');

  const idle = await waitForIdle(mock);
  assert.equal(idle.lastResult.reason, 'detached');
  assert.match(idle.lastResult.error, /取消/);
  assert.equal(mock.log.commands.length, 2);
});

test('调试器 target_closed 断连按标签页关闭处理，而不是报错', async () => {
  const mock = await setup();
  const config = singleSpace(1000, 50, 0);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  await waitFor(() => mock.log.commands.length === 1, { label: 'keyDown' });

  for (const listener of mock.listeners.detach) listener({ tabId: 1 }, 'target_closed');

  const idle = await waitForIdle(mock);
  assert.equal(idle.lastResult.reason, 'tab_closed');
  assert.equal(idle.lastResult.error, null);
});

test('连接调试器期间按下 Esc 会取消启动，不进入运行状态', async () => {
  const mock = await setup();
  let releaseAttach;
  mock.hold.attach = new Promise((resolve) => {
    releaseAttach = resolve;
  });

  const config = singleSpace(10, 10, 1);
  const startPromise = send(mock, { type: 'START', tabId: 1, config });

  await waitFor(() => mock.log.attachCalls.length === 1, { label: 'attach called' });
  const cancelRes = await send(mock, { type: 'ESC_TOGGLE' });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.canceled, true);

  releaseAttach();
  const startRes = await startPromise;
  assert.equal(startRes.ok, false);
  assert.match(startRes.error, /取消/);

  const idle = await waitForIdle(mock);
  assert.equal(idle.lastResult, null);
  assert.equal(mock.log.commands.length, 0, '被取消的启动不应发送任何按键');
  assert.deepEqual(mock.log.detach, [1], '连接完成后应立即断开调试器');
  assert.ok(!mock.log.badge.includes('ON'), '被取消的启动不应点亮 ON 徽标');
});

test('空闲时收到 Esc / PAUSE 消息会被忽略', async () => {
  const mock = await setup();
  const state = await getState(mock);
  assert.equal(state.active, false);
  assert.equal(state.lastResult, null);
  assert.equal(state.paused, false);

  const esc = await send(mock, { type: 'ESC_TOGGLE' });
  assert.equal(esc.ok, true);
  assert.equal(esc.ignored, true);
  assert.equal(mock.log.attach.length, 0);

  const pause = await send(mock, { type: 'PAUSE' });
  assert.equal(pause.ok, true);
  assert.equal(pause.state.active, false);
  assert.equal(mock.log.attach.length, 0);
});

test('目标标签页不存在时返回明确提示', async () => {
  const mock = await setup();
  const config = singleSpace(10, 10, 1);

  const res = await send(mock, { type: 'START', tabId: 999, config });
  assert.equal(res.ok, false);
  assert.match(res.error, /目标标签页已关闭/);
  assert.equal(mock.log.attachCalls.length, 0);
  assert.equal(mock.log.scriptingCalls.length, 0);

  const state = await getState(mock);
  assert.equal(state.lastResult.reason, 'error');
  assert.match(state.lastResult.error, /目标标签页已关闭/);
  assert.equal(state.lastResult.keyLabel, 'Space');
});

test('暂停 / 继续键哨兵注入失败时拒绝启动；全框架失败会回退到顶层框架', async () => {
  const mock = await setup();
  const config = singleSpace(10, 10, 1);

  mock.fail.scripting = 'Cannot access contents of the page';
  const failed = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /无法在此页面启用暂停 \/ 继续键监听/);
  assert.equal(mock.log.attachCalls.length, 0, '注入失败时不应连接调试器');
  assert.deepEqual(
    mock.log.scriptingCalls.map((call) => call.allFrames),
    [true, false],
    'allFrames 注入失败后应回退为仅顶层框架'
  );
  assert.equal(mock.log.badge.includes('ON'), false);

  // 仅 allFrames 失败、顶层成功时仍然允许启动
  mock.log.scriptingCalls.length = 0;
  let calls = 0;
  mock.chrome.scripting.executeScript = async ({ target, files }) => {
    calls += 1;
    mock.log.scriptingCalls.push({ tabId: target.tabId, allFrames: target.allFrames, files: [...files] });
    if (target.allFrames) throw new Error('frame injection failed');
    return [];
  };
  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  assert.equal(calls, 2);
  const idle = await waitForIdle(mock);
  assert.equal(idle.lastResult.reason, 'completed');
  assert.equal(mock.log.attachCalls.length, 1);
});

test('F5 刷新快捷键：使用 Page.reload 真实重载页面，不派发键盘事件，忽略按住时长，完成后清理', async () => {
  const mock = await setup();
  const f5 = sanitizeKey({ code: 'F5', key: 'F5', keyCode: 116 });
  const config = stepsConfig([{ key: f5, holdMs: 500, gapMs: 30 }], 2);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  assert.equal(started.state.keyLabel, 'F5');
  const startedAt = performance.now();
  const finalState = await waitForIdle(mock, 'F5 reload session');
  const elapsed = performance.now() - startedAt;

  assert.equal(finalState.lastResult.reason, 'completed');
  assert.equal(finalState.lastResult.count, 2);
  assert.equal(finalState.lastResult.cycles, 2);
  assert.equal(finalState.lastResult.error, null);
  assert.ok(elapsed < 400, `刷新步骤不应等待 holdMs=500，实际耗时 ${Math.round(elapsed)}ms`);

  assert.deepEqual(mock.log.commands.map((c) => c.method), ['Page.reload', 'Page.reload']);
  assert.deepEqual(mock.log.commands.map((c) => c.params), [{ ignoreCache: false }, { ignoreCache: false }]);
  for (const command of mock.log.commands) assert.equal(command.tabId, 1);
  assert.equal(mock.log.commands.some((c) => c.method === 'Input.dispatchKeyEvent'), false);
  assert.deepEqual(mock.log.detach, [1]);
  assert.equal(mock.log.badge.at(-1), '');
});

test('Ctrl+F5 使用忽略缓存重载；X → Ctrl+F5 混合序列按序执行', async () => {
  const mock = await setup();
  const x = getPresetKey('KeyX');
  const hardReload = sanitizeKey({ code: 'F5', key: 'F5', keyCode: 116, modifiers: { ctrl: true } });
  const config = stepsConfig(
    [
      { key: x, holdMs: 10, gapMs: 20 },
      { key: hardReload, holdMs: 500, gapMs: 20 },
    ],
    1
  );

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  assert.equal(started.state.keyLabel, 'X → Ctrl + F5');
  const finalState = await waitForIdle(mock, 'mixed reload session');

  assert.equal(finalState.lastResult.reason, 'completed');
  assert.equal(finalState.lastResult.count, 2);
  assert.equal(finalState.lastResult.cycles, 1);

  const commands = mock.log.commands;
  assert.deepEqual(
    commands.map((c) => c.method),
    ['Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Page.reload']
  );
  assert.deepEqual(commands.map((c) => c.params.type), ['keyDown', 'keyUp', undefined]);
  assert.equal(commands[2].params.ignoreCache, true);
});

test('F5 刷新循环运行中停止：不再继续重载页面，并断开调试器', async () => {
  const mock = await setup();
  const f5 = sanitizeKey({ code: 'F5', key: 'F5', keyCode: 116 });
  const config = stepsConfig([{ key: f5, holdMs: 10, gapMs: 250 }], 0);

  const started = await send(mock, { type: 'START', tabId: 1, config });
  assert.equal(started.ok, true);
  await waitFor(() => mock.log.commands.length >= 1, { label: 'first reload dispatched' });

  const stopped = await send(mock, { type: 'STOP' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state.active, false);
  assert.equal(stopped.state.lastResult.reason, 'user');
  assert.equal(stopped.state.lastResult.count, 1);
  assert.deepEqual(mock.log.detach, [1]);

  await sleep(350);
  assert.equal(mock.log.commands.length, 1, '停止后不应再执行 Page.reload');
});
