/**
 * background.js — 按键序列循环引擎（Manifest V3 Service Worker）
 *
 * 通过 chrome.debugger 的 Input.dispatchKeyEvent 向目标标签页发送浏览器级别的
 * 真实按键（isTrusted = true），因此空格滚动页面、回车提交、按钮触发、输入框输入
 * 等默认行为都能生效；同时维护按键序列循环、计数、暂停/继续、状态与清理。
 *
 * 按键序列语义：按 steps 顺序依次执行“按下 → 保持 holdMs → 抬起 → 等待 gapMs”，
 * 一轮结束后回到第 1 个按键；repeatCount > 0 时完成指定轮数后自动停止。
 *
 * 暂停 / 继续键语义：运行中按暂停 / 继续键暂停（补发 keyUp，不会卡键）；暂停中再按继续。
 * 该键默认 Esc，可在弹窗底部自定义（如 F8、Ctrl+Shift+K），由 content.js 按存储中的
 * config.toggleKey 监听并发送 TOGGLE_PAUSE。弹窗中的“停止”按钮（或 STOP 消息）才会真正结束并断开调试器。
 *
 * 预设快捷键语义：每个预设可设置一个快捷键（如 K、J）。按下快捷键：
 *  - 该预设未运行：在当前标签页启动它；若正在运行其他预设 / 自定义配置，先停止再切换；
 *  - 该预设正在运行：暂停；已暂停：继续（与暂停 / 继续键的切换语义一致）。
 * content.js 匹配到预设快捷键后发送 PRESET_HOTKEY（携带 presetId），后台读取
 * chrome.storage.local 中的 presets 校验后执行；同一时间只允许一个会话，切换通过队列串行化。
 *
 * 依赖最低 Chrome 118：活跃的调试器会话会保持 Service Worker 存活。
 */

import { buildDispatchEvents, getReloadShortcut, keyBindingsEqual } from './keymap.js';
import { validateConfig, firstValidationError, sequenceLabel, sanitizeConfig } from './config.js';
import { sanitizePresetList, findPresetById, presetConfig } from './presets.js';

const DEBUGGER_VERSION = '1.3';

/** 当前运行中的会话；同一时间只允许一个。 */
let session = null;
/** 最近一次会话的结束结果，供弹窗展示。 */
let lastResult = null;
/** 正在连接调试器的启动上下文，可在连接完成前被 Esc / 停止请求取消。 */
let activeStart = null;
/** 预设快捷键消息串行队列：避免快速连按导致停止 / 启动交错。 */
let hotkeyQueue = Promise.resolve();

function errorText(err) {
  return String(err && err.message ? err.message : err || '');
}

function userError(message) {
  const err = new Error(message);
  err.userFacing = true;
  return err;
}

function describeAttachError(err) {
  if (err && err.userFacing) return err.message;
  const message = errorText(err);
  if (/Another debugger|already attached/i.test(message)) {
    return '无法连接该标签页：它正被开发者工具或其他调试器占用，请关闭后重试。';
  }
  if (/No tab with given id|No tab with id|tab was closed|Invalid tabId/i.test(message)) {
    return '目标标签页已关闭，请重新打开弹窗后重试。';
  }
  if (/Cannot access|chrome:\/\/|edge:\/\/|devtools:\/\/|chrome-extension:\/\/|not allowed|permission|Cannot attach|not supported/i.test(message)) {
    return '当前页面不支持模拟按键（chrome:// 页面、扩展商店等受保护页面无法使用），请切换到普通网页后重试。';
  }
  return `启动失败：${message || '未知错误'}`;
}

function describeRuntimeError(err) {
  const message = errorText(err);
  if (/Detached|debugger|Target closed/i.test(message)) {
    return '与标签页的调试连接已断开，循环已停止。';
  }
  return `模拟按键失败：${message || '未知错误'}`;
}

function describeDetachReason(reason) {
  if (reason === 'canceled_by_user') {
    return '调试连接已被取消（点击了 Chrome 顶部提示条上的“取消”），循环已停止。';
  }
  if (reason === 'replaced_with_devtools') {
    return '该标签页打开了开发者工具，调试连接被接管，循环已停止。';
  }
  return '调试连接已断开，循环已停止。';
}

/** 已运行的有效时长（扣除暂停时间）。 */
function activeDuration(s, now = Date.now()) {
  const pausedNow = s.paused && s.pausedAt ? now - s.pausedAt : 0;
  return Math.max(0, now - s.startedAt - s.pausedMs - pausedNow);
}

function snapshot() {
  const s = session;
  const starting = !s && activeStart !== null;
  const step = s ? s.config.steps[s.stepIndex] : null;
  return {
    active: Boolean(s),
    starting,
    paused: s ? Boolean(s.paused) : false,
    tabId: s ? s.tabId : null,
    keyLabel: s ? sequenceLabel(s.config.steps) : null,
    stepLabels: s ? s.config.steps.map((item) => item.key.label) : null,
    stepCount: s ? s.config.steps.length : null,
    stepIndex: s ? s.stepIndex : 0,
    stepKeyLabel: step ? step.key.label : null,
    holdMs: step ? step.holdMs : null,
    gapMs: step ? step.gapMs : null,
    repeatCount: s ? s.config.repeatCount : null,
    toggleKeyLabel: s && s.config.toggleKey ? s.config.toggleKey.label : null,
    presetId: s ? s.presetId : null,
    presetName: s ? s.presetName : null,
    count: s ? s.count : 0,
    cycles: s ? s.cycles : 0,
    startedAt: s ? s.startedAt : null,
    phase: s ? (s.paused ? 'paused' : s.phase) : 'idle',
    lastResult: lastResult ? { ...lastResult } : null,
  };
}

/**
 * 确保目标标签页（含子框架）中已注入暂停 / 继续键哨兵。
 * 通常 manifest 声明的 content_scripts 已注入；补注入用于扩展安装前就已打开的页面。
 * 若全框架注入失败（个别沙箱框架等），退回仅顶层框架。
 */
async function ensureEscGuard(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content.js'],
    });
    return true;
  } catch (_) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: false },
        files: ['content.js'],
      });
      return true;
    } catch (_e) {
      return false;
    }
  }
}

/** 记录启动阶段失败，便于用户关闭弹窗后重新打开仍能看到原因。 */
function recordFailure(config, message) {
  lastResult = {
    reason: 'error',
    count: 0,
    cycles: 0,
    keyLabel: sequenceLabel(config.steps),
    durationMs: 0,
    endedAt: Date.now(),
    error: message,
  };
  updateBadge(false);
}

/**
 * @param {false | 'running' | 'paused'} state
 * @param {string} [toggleLabel] 当前暂停 / 继续键的展示名（如 Esc、F8）。
 * @param {string|null} [presetName] 通过预设运行时显示预设名。
 */
async function updateBadge(state, toggleLabel = 'Esc', presetName = null) {
  const keyLabel = toggleLabel || 'Esc';
  const presetTag = presetName ? `预设「${presetName}」· ` : '';
  try {
    if (state === 'paused') {
      if (chrome.action.setBadgeBackgroundColor) {
        await chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
      }
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
      }
      await chrome.action.setBadgeText({ text: 'II' });
      await chrome.action.setTitle({ title: `按键连发器 · 已暂停（${presetTag}按 ${keyLabel} 继续）` });
    } else if (state === 'running') {
      if (chrome.action.setBadgeBackgroundColor) {
        await chrome.action.setBadgeBackgroundColor({ color: '#16A34A' });
      }
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
      }
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setTitle({ title: `按键连发器 · 运行中（${presetTag}按 ${keyLabel} 暂停）` });
    } else {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle({ title: '按键连发器' });
    }
  } catch (_) {
    // 徽标更新失败不应影响主流程。
  }
}

/**
 * 可被 stop / pause / resume / 调试器断连立即唤醒的等待。
 * @param {number} ms 等待毫秒数。
 * @returns {Promise<boolean>} true 表示计时自然结束；false 表示被暂停 / 停止 / 断连打断。
 */
function waitInterruptible(s, ms) {
  return new Promise((resolve) => {
    if (s.stopReason || s.paused) {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (completed) => {
      if (settled) return;
      settled = true;
      if (s.timer) clearTimeout(s.timer);
      s.timer = null;
      s.wake = null;
      resolve(completed);
    };
    s.timer = setTimeout(() => finish(true), ms);
    s.wake = () => finish(false);
  });
}

/** 暂停态等待：直到 resume（s.paused = false）或 stop / 断连（s.stopReason 置位）才返回。 */
function waitWhilePaused(s) {
  return new Promise((resolve) => {
    if (s.stopReason || !s.paused) {
      resolve();
      return;
    }
    s.wake = () => {
      s.wake = null;
      resolve();
    };
  });
}

/**
 * 核心循环：
 *   每个步骤：按下（keyDown）→ 保持 holdMs → 抬起（keyUp）并计数 → 等待 gapMs
 *   一轮结束：cycles += 1；达到 repeatCount（> 0）则完成并退出
 *   暂停：在 hold / gap / 暂停等待中都会立即醒来；已按下的键会补发 keyUp 并计数
 */
async function runSession(s) {
  const { tabId } = s;
  const steps = s.config.steps;

  try {
    while (!s.stopReason) {
      if (s.paused) {
        s.phase = 'paused';
        await waitWhilePaused(s);
        continue;
      }

      const stepIndex = s.stepIndex;
      const step = steps[stepIndex];
      const events = s.stepEvents[stepIndex];
      const reload = s.stepReloads[stepIndex];

      s.phase = 'pressing';
      if (reload) {
        // F5 / Ctrl+R 等刷新快捷键：CDP 键盘事件只能交给网页，无法稳定触发浏览器刷新，
        // 因此改用 Page.reload 直接重载目标标签页；该步骤没有“按住 / 抬起”过程。
        await chrome.debugger.sendCommand(
          { tabId },
          'Page.reload',
          { ignoreCache: Boolean(reload.ignoreCache) }
        );
        s.count += 1;
      } else {
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', events.keyDown);
        s.down = true;
        if (s.stopReason) break;

        s.phase = 'hold';
        await waitInterruptible(s, step.holdMs);

        // 无论是正常保持结束、暂停还是停止，都必须抬起按键并计入已发送次数。
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', events.keyUp);
        s.down = false;
        s.count += 1;
      }

      if (s.stopReason) break;

      const finishedCycle = stepIndex + 1 >= steps.length;
      if (finishedCycle) {
        s.cycles += 1;
        if (s.config.repeatCount > 0 && s.cycles >= s.config.repeatCount) {
          s.stopReason = 'completed';
          break;
        }
      }
      s.stepIndex = finishedCycle ? 0 : stepIndex + 1;

      // 间隔阶段：暂停时保留已等待的时间，恢复后补足剩余间隔；
      // 若暂停发生在抬起之后，也会先进入暂停等待，再走完本按键的间隔。
      s.phase = 'gap';
      let remainingGap = step.gapMs;
      for (;;) {
        if (s.paused) {
          s.phase = 'paused';
          await waitWhilePaused(s);
          if (s.stopReason) break;
          s.phase = 'gap';
        }
        const gapStartedAt = Date.now();
        const gapDone = await waitInterruptible(s, remainingGap);
        if (s.stopReason) break;
        if (gapDone) break;
        remainingGap = Math.max(0, remainingGap - (Date.now() - gapStartedAt));
      }
    }
  } catch (err) {
    if (!s.stopReason) {
      s.stopReason = 'error';
      s.error = describeRuntimeError(err);
    }
  } finally {
    if (s.down) {
      try {
        await chrome.debugger.sendCommand(
          { tabId },
          'Input.dispatchKeyEvent',
          s.stepEvents[s.stepIndex].keyUp
        );
        s.count += 1;
      } catch (_) {
        // 连接已断开时无法补发 keyUp，由浏览器在调试会话结束时清理按键状态。
      }
      s.down = false;
    }
    await finalizeSession(s);
  }
}

async function finalizeSession(s) {
  if (s.timer) {
    clearTimeout(s.timer);
    s.timer = null;
  }
  s.wake = null;

  try {
    await chrome.debugger.detach({ tabId: s.tabId });
  } catch (_) {
    // 已断开（例如标签页关闭）时忽略。
  }

  if (session === s) session = null;

  lastResult = {
    reason: s.stopReason || 'stopped',
    count: s.count,
    cycles: s.cycles,
    keyLabel: sequenceLabel(s.config.steps),
    durationMs: activeDuration(s),
    endedAt: Date.now(),
    error: s.error || null,
  };

  updateBadge(false);
}

async function startSession(rawTabId, rawConfig, options = {}) {
  if (session || activeStart) {
    return { ok: false, error: '循环正在运行或启动中，请先停止当前任务。' };
  }

  const validation = validateConfig(rawConfig);
  if (!validation.ok) {
    return { ok: false, error: firstValidationError(validation.errors) || '参数无效。' };
  }
  const config = validation.config;
  const presetId = options && typeof options.presetId === 'string' && options.presetId ? options.presetId : null;
  const presetName = presetId && options && typeof options.presetName === 'string' && options.presetName
    ? options.presetName
    : null;

  let resolveFinished;
  const finished = new Promise((resolve) => {
    resolveFinished = resolve;
  });
  const startCtx = { canceled: false, finished };
  activeStart = startCtx;
  lastResult = null;

  let tabId = Number.isInteger(rawTabId) ? rawTabId : null;
  let attached = false;

  try {
    if (tabId === null) {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tabId = tabs[0] && Number.isInteger(tabs[0].id) ? tabs[0].id : null;
    }
    if (tabId === null) {
      throw userError('找不到当前标签页，请打开一个普通网页后重试。');
    }

    try {
      await chrome.tabs.get(tabId);
    } catch (_) {
      throw userError('目标标签页已关闭，请重新打开弹窗后重试。');
    }

    if (startCtx.canceled) return { ok: false, error: '已取消启动。' };

    const guardReady = await ensureEscGuard(tabId);
    if (startCtx.canceled) return { ok: false, error: '已取消启动。' };
    if (!guardReady) {
      throw userError('无法在此页面启用暂停 / 继续键监听：chrome:// 页面、扩展商店等受保护页面不支持使用，请切换到普通网页后重试。');
    }

    await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
    attached = true;

    if (startCtx.canceled) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch (_) {
        // 忽略取消时的断开异常。
      }
      return { ok: false, error: '已取消启动。' };
    }

    const stepEvents = config.steps.map((step) => buildDispatchEvents(step.key));
    const stepReloads = config.steps.map((step) => getReloadShortcut(step.key));
    const s = {
      tabId,
      config,
      presetId,
      presetName,
      stepEvents,
      stepReloads,
      count: 0,
      cycles: 0,
      stepIndex: 0,
      startedAt: Date.now(),
      paused: false,
      pausedAt: null,
      pausedMs: 0,
      phase: 'pressing',
      stopReason: null,
      error: null,
      timer: null,
      wake: null,
      down: false,
      done: null,
    };

    session = s;
    activeStart = null;
    updateBadge('running', config.toggleKey.label, presetName);
    s.done = runSession(s);
    return { ok: true, state: snapshot() };
  } catch (err) {
    if (attached) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch (_) {
        // 忽略断开异常。
      }
    }
    const message = describeAttachError(err);
    recordFailure(config, message);
    return { ok: false, error: message };
  } finally {
    if (activeStart === startCtx) activeStart = null;
    resolveFinished();
  }
}

/** 暂停当前会话：立即打断 hold / gap 等待；已按下的键由 runSession 补发 keyUp。 */
function pauseSession() {
  const s = session;
  if (!s || s.stopReason || s.paused) return { ok: true, state: snapshot() };
  s.paused = true;
  s.pausedAt = Date.now();
  if (s.wake) s.wake();
  updateBadge('paused', s.config.toggleKey.label, s.presetName);
  return { ok: true, state: snapshot() };
}

/** 继续已暂停的会话：从当前步骤 / 间隔继续执行。 */
function resumeSession() {
  const s = session;
  if (!s || s.stopReason || !s.paused) return { ok: true, state: snapshot() };
  s.paused = false;
  if (s.pausedAt !== null) {
    s.pausedMs += Date.now() - s.pausedAt;
    s.pausedAt = null;
  }
  if (s.wake) s.wake();
  updateBadge('running', s.config.toggleKey.label, s.presetName);
  return { ok: true, state: snapshot() };
}

function togglePauseSession() {
  const s = session;
  if (!s || s.stopReason) return { ok: true, ignored: true, state: snapshot() };
  return s.paused ? resumeSession() : pauseSession();
}

async function stopSession(reason) {
  // 启动尚未完成：取消启动上下文即可。
  if (!session && activeStart) {
    activeStart.canceled = true;
    return { ok: true, state: snapshot() };
  }

  const s = session;
  if (!s) return { ok: true, state: snapshot() };

  if (!s.stopReason) s.stopReason = reason;
  if (s.wake) s.wake();
  if (s.done) {
    try {
      await s.done;
    } catch (_) {
      // runSession 已自行处理异常。
    }
  }
  return { ok: true, state: snapshot() };
}

/**
 * 处理预设快捷键（content.js 或弹窗发送 PRESET_HOTKEY）：
 *  - 同一预设正在运行 / 暂停：切换暂停 / 继续；
 *  - 正在运行其他任务：先停止再切换到该预设；
 *  - 空闲：在按键来源标签页（弹窗触发时由弹窗传入当前活动标签页 tabId，
 *    缺省时取当前活动标签页）启动该预设。
 */
async function handlePresetHotkey(presetId, sender, requestedTabId) {
  if (typeof presetId !== 'string' || !presetId) {
    return { ok: true, ignored: true, state: snapshot() };
  }

  let stored = null;
  try {
    stored = await chrome.storage.local.get(['presets', 'config']);
  } catch (_) {
    stored = null;
  }
  const presets = sanitizePresetList(stored && stored.presets);
  const preset = findPresetById(presets, presetId);
  if (!preset || !preset.hotkey) {
    return { ok: true, ignored: true, state: snapshot() };
  }

  const toggleKey = sanitizeConfig(stored && stored.config).toggleKey;
  if (keyBindingsEqual(preset.hotkey, toggleKey)) {
    return { ok: true, ignored: true, state: snapshot() };
  }

  const pc = presetConfig(preset);
  if (!pc) {
    return { ok: false, error: `预设「${preset.name}」的设置无效，无法启动。`, state: snapshot() };
  }
  const validation = validateConfig({ ...pc, toggleKey });
  if (!validation.ok) {
    return {
      ok: false,
      error: `预设「${preset.name}」无法启动：${firstValidationError(validation.errors) || '配置无效'}`,
      state: snapshot(),
    };
  }

  // 该预设正在运行 / 暂停：按快捷键切换暂停 / 继续。
  if (session && session.presetId === preset.id) {
    return togglePauseSession();
  }

  // 正在运行其他任务（或正在启动）：先停掉，再切换到当前预设。
  if (activeStart) {
    activeStart.canceled = true;
    try {
      await activeStart.finished;
    } catch (_) {
      // 启动已自行收尾。
    }
  }
  if (session) {
    await stopSession('switch');
  }

  const explicitTabId = Number.isInteger(requestedTabId) ? requestedTabId : null;
  const senderTabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : null;
  const tabId = explicitTabId !== null ? explicitTabId : senderTabId;
  return startSession(tabId, validation.config, { presetId: preset.id, presetName: preset.name });
}

function enqueuePresetHotkey(presetId, sender, tabId) {
  const task = hotkeyQueue.then(() => handlePresetHotkey(presetId, sender, tabId));
  hotkeyQueue = task.catch(() => {});
  return task;
}

/* ------------------------------ 事件监听 ------------------------------ */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message && message.type;

  if (type === 'GET_STATE') {
    sendResponse({ ok: true, state: snapshot() });
    return false;
  }

  if (type === 'START') {
    startSession(message.tabId, message.config, {
      presetId: message.presetId,
      presetName: message.presetName,
    })
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: describeAttachError(err) }));
    return true;
  }

  if (type === 'PRESET_HOTKEY') {
    enqueuePresetHotkey(message.presetId, sender, message.tabId)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: errorText(err), state: snapshot() }));
    return true;
  }

  if (type === 'STOP') {
    stopSession('user')
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: errorText(err) }));
    return true;
  }

  if (type === 'PAUSE') {
    if (!session && activeStart) {
      activeStart.canceled = true;
      sendResponse({ ok: true, canceled: true, state: snapshot() });
      return false;
    }
    sendResponse(pauseSession());
    return false;
  }

  if (type === 'RESUME') {
    sendResponse(resumeSession());
    return false;
  }

  // 暂停 / 继续键（content.js 发送 TOGGLE_PAUSE；兼容旧消息名 ESC_TOGGLE）：
  // 运行中暂停、暂停中继续；启动阶段则取消启动。
  if (type === 'TOGGLE_PAUSE' || type === 'ESC_TOGGLE') {
    if (!session && activeStart) {
      activeStart.canceled = true;
      sendResponse({ ok: true, canceled: true, state: snapshot() });
      return false;
    }
    if (!session) {
      sendResponse({ ok: true, ignored: true, state: snapshot() });
      return false;
    }
    sendResponse(togglePauseSession());
    return false;
  }

  return false;
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const s = session;
  if (!s || source.tabId !== s.tabId) return;
  if (!s.stopReason) {
    if (reason === 'target_closed') {
      s.stopReason = 'tab_closed';
    } else {
      s.stopReason = 'detached';
      s.error = describeDetachReason(reason);
    }
  }
  if (s.wake) s.wake();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const s = session;
  if (!s || s.tabId !== tabId) return;
  if (!s.stopReason) s.stopReason = 'tab_closed';
  if (s.wake) s.wake();
});

chrome.runtime.onInstalled.addListener(() => {
  updateBadge(false);
});

chrome.runtime.onStartup.addListener(() => {
  updateBadge(false);
});
