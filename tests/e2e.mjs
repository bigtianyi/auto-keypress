/**
 * 真实 Chrome 端到端验证（无头模式 + 已加载扩展）— v1.4 按键序列 + 可自定义暂停/继续键 + 预设管理。
 *
 * 覆盖：
 *  - 弹窗 UI：默认序列、快捷按键添加、录制替换 / 添加、每键独立时间、删除、校验错误、旧版存档迁移
 *  - 预设：保存 A → B 组合为预设、重载后持久化、同名更新、保存第二个、一键套用（含循环次数）、
 *    无效名称 / 无效时间拒绝、删除取消与确认、Esc 取消，运行中隐藏并锁定
 *  - 真实 chrome.debugger 派发 isTrusted 按键：X → 1 序列按序循环、每键按住/间隔时长
 *  - 无限循环运行态、截图、徽标
 *  - Esc 暂停 / 继续：合成 Esc 不误停、真实 Esc 暂停时补发 keyUp 不卡键、暂停期间计数冻结
 *  - 弹窗按钮暂停 / 继续 / 停止，弹窗内 Esc 切换暂停 / 继续且不关闭弹窗
 *  - F5 / Ctrl+R 刷新快捷键：Page.reload 真实重载，刷新循环中可暂停 / 继续
 *  - 自定义暂停 / 继续键：默认 Esc，底部键帽录制 F8 / Ctrl+Shift+K、冲突拒绝、恢复默认、
 *    网页与弹窗按自定义键暂停 / 继续、Esc 与合成按键不误触发、storage 实时同步
 *  - 预设快捷键：保存表单录制 / 沿用 / 清除快捷键、芯片徽标录制与清除、冲突拒绝、
 *    网页真实按键 K 启动 / 暂停 / 继续预设 A、J 切换到预设 B、Esc 暂停、按键被拦截不输入网页、
 *    弹窗内按快捷键触发、输入框内不误触发、storage 实时同步与重载后保留
 *  - 深色模式与未捕获异常检查
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT, 'auto-keypress');
const TMP_DIR = path.join(ROOT, '.tmp');
const PROFILE_DIR = path.join(TMP_DIR, `e2e-profile-${process.pid}`);
const SHOTS_DIR = path.join(TMP_DIR, 'shots');
// 正式版 Chrome 137+ 已禁用命令行 --load-extension；这里改用 Chrome DevTools Protocol 的
// Extensions.loadUnpacked（需要 --enable-unsafe-extension-debugging），在真实的
// Google Chrome 中加载未打包扩展进行验证。真实使用时在 chrome://extensions 手动加载。
const BROWSER = process.env.E2E_BROWSER || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const CLIENT = 'e2e';
const EXTENSION_NAME = '按键连发器';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

class CDP {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ws = new WebSocket(url);
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer, method } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  async open() {
    await new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve();
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (err) => reject(new Error(`WebSocket error: ${err.message || 'unknown'}`)), { once: true });
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId;
    this.nextId += 1;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch (_) {
      // ignore
    }
  }
}

async function evalIn(cdp, sessionId, expression, { awaitPromise = true } = {}) {
  const res = await cdp.send(
    'Runtime.evaluate',
    { expression, awaitPromise, returnByValue: true, userGesture: true },
    sessionId
  );
  if (res.exceptionDetails) {
    const desc = res.exceptionDetails.exception && res.exceptionDetails.exception.description;
    throw new Error(`Runtime.evaluate failed: ${desc || res.exceptionDetails.text}`);
  }
  return res.result ? res.result.value : undefined;
}

async function waitUntil(fn, { timeout = 8000, interval = 40, label = 'condition' } = {}) {
  const start = Date.now();
  let lastError = null;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() - start > timeout) {
      throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ''}`);
    }
    await sleep(interval);
  }
}

/* ----------------------------- 本地测试页服务 ----------------------------- */

const serverState = {
  reports: [],
  commands: new Map(),
};

function pageHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>AutoKeyPresser E2E Target</title>
<style>
  html, body { margin: 0; padding: 0; }
  body { height: 6000px; background: linear-gradient(#fff, #eef2ff 900px, #fdf2f8 3000px, #ecfeff); font-family: sans-serif; }
  #box { position: fixed; left: 24px; top: 24px; width: 360px; height: 44px; font-size: 24px; padding: 4px 12px; z-index: 10; }
  #btn { position: fixed; right: 24px; bottom: 24px; padding: 16px 24px; font-size: 18px; z-index: 10; }
  #hint { position: fixed; left: 24px; top: 100px; color: #64748b; font-size: 16px; z-index: 10; }
  .block { position: absolute; left: 24px; width: 600px; height: 360px; border-radius: 20px; background: #e0e7ff; display: flex; align-items: center; justify-content: center; font: 700 28px sans-serif; color: #3730a3; }
</style>
</head>
<body>
<input id="box" autocomplete="off" placeholder="输入框">
<button id="btn">按钮</button>
<div id="hint">测试页面：输入框接收按键</div>
<div class="block" style="top: 360px">Scroll Block 1</div>
<div class="block" style="top: 1060px">Scroll Block 2</div>
<div class="block" style="top: 1760px">Scroll Block 3</div>
<div class="block" style="top: 2460px">Scroll Block 4</div>
<div class="block" style="top: 3160px">Scroll Block 5</div>
<script>
(() => {
  const client = new URLSearchParams(location.search).get('client') || 'default';
  const box = document.getElementById('box');
  let seq = 0;
  const send = (payload) => {
    seq += 1;
    fetch('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client, seq, t: performance.now(), ...payload }),
    }).catch(() => {});
  };
  const describe = (e) => {
    const target = e.target;
    const targetName = target === window ? 'WINDOW' : (target && target.id) || (target && target.tagName) || 'UNKNOWN';
    let value;
    try { if (target && 'value' in target) value = String(target.value); } catch (_) {}
    return {
      type: e.type,
      key: e.key,
      code: e.code,
      keyCode: e.keyCode,
      isTrusted: e.isTrusted,
      repeat: e.repeat,
      ctrl: e.ctrlKey,
      shift: e.shiftKey,
      alt: e.altKey,
      meta: e.metaKey,
      target: targetName,
      value,
    };
  };
  for (const type of ['keydown', 'keyup', 'keypress', 'click', 'input']) {
    window.addEventListener(type, (e) => {
      send({ kind: 'event', event: describe(e) });
    }, true);
  }
  window.addEventListener('scroll', () => {
    send({ kind: 'scroll', y: window.scrollY });
  }, { passive: true });

  setInterval(() => {
    send({
      kind: 'heartbeat',
      y: window.scrollY,
      boxValue: box.value,
      active: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null,
    });
  }, 200);

  setInterval(async () => {
    try {
      const res = await fetch('/cmd?client=' + encodeURIComponent(client));
      const data = await res.json();
      for (const cmd of data.commands || []) {
        if (cmd.type === 'esc') {
          window.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true,
          }));
          send({ kind: 'cmd', cmd: 'esc' });
        } else if (cmd.type === 'key') {
          window.dispatchEvent(new KeyboardEvent('keydown', {
            key: cmd.key, code: cmd.code, keyCode: cmd.keyCode, which: cmd.keyCode, bubbles: true, cancelable: true,
          }));
          send({ kind: 'cmd', cmd: 'key', key: cmd.key, code: cmd.code });
        } else if (cmd.type === 'focus-box') {
          box.focus();
          send({ kind: 'cmd', cmd: 'focus-box', active: document.activeElement ? document.activeElement.id : null });
        } else if (cmd.type === 'clear-box') {
          box.value = '';
          send({ kind: 'cmd', cmd: 'clear-box' });
        } else if (cmd.type === 'blur') {
          if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
          send({ kind: 'cmd', cmd: 'blur', active: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null });
        } else if (cmd.type === 'reset-events') {
          window.scrollTo(0, 0);
          send({ kind: 'cmd', cmd: 'reset-events', y: window.scrollY });
        }
      }
    } catch (_) {}
  }, 90);

  send({ kind: 'ready' });
})();
</script>
</body>
</html>`;
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/target.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(pageHtml());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/report') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > 1e6) req.destroy();
        });
        req.on('end', () => {
          try {
            serverState.reports.push(JSON.parse(body));
          } catch (_) {}
          res.writeHead(204);
          res.end();
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/cmd') {
        const client = url.searchParams.get('client') || '';
        const commands = serverState.commands.get(client) || [];
        serverState.commands.set(client, []);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ commands }));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function enqueueCommand(type, client = CLIENT, extra = {}) {
  const list = serverState.commands.get(client) || [];
  list.push({ type, ...extra });
  serverState.commands.set(client, list);
}

function clientReports(client = CLIENT) {
  return serverState.reports.filter((r) => r.client === client);
}

function trustedEvents(client = CLIENT) {
  return clientReports(client).filter((r) => r.kind === 'event' && r.event.isTrusted);
}

function latestHeartbeat() {
  const heartbeats = clientReports().filter((r) => r.kind === 'heartbeat');
  return heartbeats.at(-1) || null;
}

function countCommands(cmd, client = CLIENT) {
  return clientReports(client).filter((r) => r.kind === 'cmd' && r.cmd === cmd).length;
}

/* ----------------------------- 主流程 ----------------------------- */

const results = [];
let passed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.log(`  FAIL  ${name}\n        ${err.message.split('\n').join('\n        ')}`);
  }
}

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.mkdirSync(SHOTS_DIR, { recursive: true });

  const { server, port: httpPort } = await startServer();
  const debugPort = await getFreePort();
  const stderrLog = fs.createWriteStream(path.join(TMP_DIR, 'e2e-chrome.log'));
  const chrome = spawn(
    BROWSER,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--disable-smooth-scrolling',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      '--enable-unsafe-extension-debugging',
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${debugPort}`,
      '--window-size=900,760',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  chrome.stderr.pipe(stderrLog);

  let cdp = null;
  let popup = null;
  let targetA = null;
  let workerSession = null;
  let extId = null;

  try {
    // 等待调试端口就绪
    const version = await waitUntil(
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
          return res.ok ? res.json() : null;
        } catch (_) {
          return null;
        }
      },
      { timeout: 15000, interval: 150, label: 'Chrome DevTools endpoint' }
    );

    cdp = new CDP(version.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Target.setDiscoverTargets', { discover: true });

    const loaded = await cdp.send('Extensions.loadUnpacked', { path: EXT_DIR });
    assert.ok(loaded && loaded.id, 'Extensions.loadUnpacked 应返回扩展 ID');
    console.log(`Loaded unpacked extension via CDP: ${loaded.id} (${version.Browser})`);

    // 浏览器可能带有多个内置扩展的 Service Worker：逐个读取扩展名，找到“按键连发器”。
    const foundWorker = await waitUntil(
      async () => {
        const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        const workers = targets.filter((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
        for (const candidate of workers) {
          let sessionId = null;
          try {
            const attached = await cdp.send('Target.attachToTarget', { targetId: candidate.id, flatten: true });
            sessionId = attached.sessionId;
            await cdp.send('Runtime.enable', {}, sessionId);
            const name = await evalIn(cdp, sessionId, `chrome.runtime.getManifest().name`);
            if (name === EXTENSION_NAME) {
              return { candidate, sessionId };
            }
            await cdp.send('Target.detachFromTarget', { sessionId });
          } catch (_) {
            if (sessionId) {
              try {
                await cdp.send('Target.detachFromTarget', { sessionId });
              } catch (_e) {
                // ignore
              }
            }
          }
        }
        return null;
      },
      { timeout: 12000, interval: 300, label: 'extension service worker (按键连发器)' }
    );
    extId = new URL(foundWorker.candidate.url).host;
    workerSession = foundWorker.sessionId;
    console.log(`Extension ID: ${extId} (${EXTENSION_NAME})`);
    console.log(
      'Worker info:',
      await evalIn(
        cdp,
        workerSession,
        `JSON.stringify({ id: chrome.runtime.id, name: chrome.runtime.getManifest().name, version: chrome.runtime.getManifest().version, popupUrl: chrome.runtime.getURL('popup.html') })`
      )
    );

    const createTarget = async (url) => {
      const { targetId } = await cdp.send('Target.createTarget', { url });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Page.enable', {}, sessionId);
      return { targetId, sessionId };
    };
    const activate = async (target) => {
      await cdp.send('Target.activateTarget', { targetId: target.targetId });
      await sleep(120);
    };

    // 目标页：先注入并确认就绪，然后断开自动化会话，让扩展独占 debugger 连接
    targetA = await createTarget(`http://127.0.0.1:${httpPort}/target.html?client=${CLIENT}`);
    await waitUntil(
      async () => evalIn(cdp, targetA.sessionId, `document.readyState === 'complete' && !!document.getElementById('box')`),
      { label: 'target page ready' }
    );
    await waitUntil(() => clientReports().some((r) => r.kind === 'ready'), { label: 'target page reported ready' });
    await cdp.send('Target.detachFromTarget', { sessionId: targetA.sessionId });
    targetA.sessionId = null;

    // 弹窗页（扩展页面）作为可操作 UI，保持会话
    popup = await createTarget(`chrome-extension://${extId}/popup.html`);
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width: 372, height: 760, deviceScaleFactor: 2, mobile: false },
      popup.sessionId
    );

    const waitForPopupReady = () =>
      waitUntil(
        async () =>
          evalIn(
            cdp,
            popup.sessionId,
            `document.readyState === 'complete' && !!document.getElementById('actionBtn') && document.getElementById('controls').disabled === false`
          ),
        { timeout: 8000, label: 'popup initialized' }
      );

    try {
      await waitForPopupReady();
    } catch (err) {
      const diag = await evalIn(
        cdp,
        popup.sessionId,
        `JSON.stringify({ ready: document.readyState, url: location.href, title: document.title, controls: document.getElementById('controls') && document.getElementById('controls').disabled, action: document.getElementById('actionBtn') && document.getElementById('actionBtn').disabled, text: document.body ? document.body.innerText.slice(0, 200) : null })`
      ).catch((e) => `diag failed: ${e.message}`);
      console.log('POPUP DIAG:', diag);
      console.log('EVENTS:', JSON.stringify(cdp.events.slice(-12)).slice(0, 4000));
      throw err;
    }
    await activate(popup);

    const pEval = (expression) => evalIn(cdp, popup.sessionId, expression);
    const getSWState = () =>
      pEval(
        `new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_STATE' }, (res) => resolve(res && res.state ? res.state : { error: chrome.runtime.lastError && chrome.runtime.lastError.message })))`
      );
    const getBadge = async () => {
      try {
        return await pEval(`chrome.action.getBadgeText({})`);
      } catch (_) {
        return null;
      }
    };
    const getTitle = async () => {
      try {
        return await pEval(`chrome.action.getTitle({})`);
      } catch (_) {
        return null;
      }
    };
    const storageConfig = () =>
      pEval(`new Promise((resolve) => chrome.storage.local.get('config', (r) => resolve(r ? r.config : null)))`);
    const storagePresets = () =>
      pEval(
        `new Promise((resolve) => chrome.storage.local.get('presets', (r) => resolve(r && Array.isArray(r.presets) ? r.presets : [])))`
      );
    const clearStoredPresets = () =>
      pEval(`new Promise((resolve) => chrome.storage.local.remove('presets', () => resolve(true)))`);

    /** 直接写入 storage 中的配置并刷新弹窗（用于各测试段的确定性起点）。 */
    const setConfig = async (steps, repeatCount = 0, toggleKey = null) => {
      const payload = {
        steps: steps.map((s) => ({
          preset: s.preset || null,
          key: s.key || null,
          holdMs: s.hold === undefined ? 50 : s.hold,
          gapMs: s.gap === undefined ? 200 : s.gap,
        })),
        repeatCount,
        toggleKey: toggleKey || null,
      };
      await pEval(`(async () => {
        const mod = await import('./keymap.js');
        const payload = ${JSON.stringify(payload)};
        const steps = payload.steps.map((s) => ({
          key: s.preset ? mod.getPresetKey(s.preset) : mod.sanitizeKey(s.key),
          holdMs: s.holdMs,
          gapMs: s.gapMs,
        }));
        const config = { steps, repeatCount: payload.repeatCount };
        if (payload.toggleKey) config.toggleKey = mod.sanitizeToggleKey(payload.toggleKey);
        await chrome.storage.local.set({ config });
        return true;
      })()`);
      await cdp.send('Page.reload', {}, popup.sessionId);
      await sleep(180);
      await waitForPopupReady();
      await pEval(`(() => {
        const banner = document.getElementById('banner');
        if (banner && !banner.hidden) document.getElementById('bannerClose').click();
        if (document.activeElement) document.activeElement.blur();
        return true;
      })()`);
      await sleep(60);
    };

    /** 直接写旧版（v1.0）单键存档并刷新弹窗，用于迁移验证。 */
    const setLegacyConfig = async (preset, holdMs, gapMs, repeatCount) => {
      await pEval(`(async () => {
        const mod = await import('./keymap.js');
        await chrome.storage.local.set({ config: { key: mod.getPresetKey(${JSON.stringify(preset)}), holdMs: ${holdMs}, gapMs: ${gapMs}, repeatCount: ${repeatCount} } });
        return true;
      })()`);
      await cdp.send('Page.reload', {}, popup.sessionId);
      await sleep(180);
      await waitForPopupReady();
      await sleep(60);
    };

    const setInput = async (id, value) => {
      await pEval(`(() => {
        const el = document.getElementById(${JSON.stringify(id)});
        el.focus();
        el.value = ${JSON.stringify(String(value))};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        return true;
      })()`);
      await sleep(50);
    };

    const setStepInput = async (index, field, value) => {
      const selector = `.step[data-index="${index}"] input[data-field="${field}"]`;
      await pEval(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.focus();
        el.value = ${JSON.stringify(String(value))};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        return true;
      })()`);
      await sleep(60);
    };

    const dispatchKey = async (sessionId, { key, code, keyCode, modifiers = 0 }) => {
      await cdp.send(
        'Input.dispatchKeyEvent',
        { type: 'rawKeyDown', modifiers, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode },
        sessionId
      );
      await cdp.send(
        'Input.dispatchKeyEvent',
        { type: 'keyUp', modifiers, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode },
        sessionId
      );
    };

    const screenshot = async (name) => {
      const height = await pEval(`Math.ceil(document.querySelector('.app').getBoundingClientRect().height)`);
      const { data } = await cdp.send(
        'Page.captureScreenshot',
        {
          format: 'png',
          clip: { x: 0, y: 0, width: 372, height, scale: 1 },
          captureBeyondViewport: true,
          fromSurface: true,
        },
        popup.sessionId
      );
      const file = path.join(SHOTS_DIR, `${name}.png`);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      return { file, height };
    };

    const popupUiState = () =>
      pEval(`(() => {
        const el = (id) => document.getElementById(id);
        const steps = Array.from(document.querySelectorAll('#stepList .step[data-index]')).map((row) => {
          const keyBtn = row.querySelector('.step-key');
          const holdWrap = row.querySelector('.step-field[data-field="hold"]');
          const gapWrap = row.querySelector('.step-field[data-field="gap"]');
          const holdInput = row.querySelector('input[data-field="holdMs"]');
          const gapInput = row.querySelector('input[data-field="gapMs"]');
          const removeBtn = row.querySelector('.step-remove');
          return {
            index: Number(row.dataset.index),
            keycaps: Array.from(row.querySelectorAll('.step-key kbd')).map((k) => k.textContent),
            recording: keyBtn.dataset.recording === 'true',
            keyInvalid: keyBtn.classList.contains('invalid'),
            hold: holdInput ? holdInput.value : null,
            gap: gapInput ? gapInput.value : null,
            reload: row.classList.contains('step-reload'),
            reloadTag: keyBtn.querySelector('.step-tag') ? keyBtn.querySelector('.step-tag').textContent : null,
            actionText: row.querySelector('.step-action .f-value') ? row.querySelector('.step-action .f-value').textContent : null,
            holdInvalid: holdWrap ? holdWrap.classList.contains('invalid') : false,
            gapInvalid: gapWrap ? gapWrap.classList.contains('invalid') : false,
            removeDisabled: removeBtn ? removeBtn.disabled : false,
          };
        });
        const liveChips = Array.from(document.querySelectorAll('#liveSeq .live-chip'));
        const presetChips = Array.from(document.querySelectorAll('#presetChips .preset-chip'));
        const altBtn = el('altBtn');
        return {
          status: el('statusText').textContent,
          statusState: el('statusPill').dataset.state,
          actionMode: el('actionBtn').dataset.mode,
          actionLabel: el('actionLabel').textContent,
          actionDisabled: el('actionBtn').disabled,
          controlsDisabled: el('controls').disabled,
          altHidden: altBtn.hidden,
          altMode: altBtn.hidden ? null : altBtn.dataset.mode,
          altLabel: el('altLabel').textContent,
          liveHidden: el('livePanel').hidden,
          liveTitle: el('liveTitle').textContent,
          liveKey: el('liveKey').textContent,
          liveTime: el('liveTime').textContent,
          liveCount: el('liveCount').textContent,
          liveRate: el('liveRate').textContent,
          livePhase: el('livePhase').textContent,
          livePaused: el('livePanel').dataset.paused || null,
          liveSeq: liveChips.map((c) => c.textContent),
          liveSeqCurrent: liveChips.findIndex((c) => c.classList.contains('current')),
          bannerHidden: el('banner').hidden,
          bannerKind: el('banner').dataset.kind || null,
          bannerText: el('bannerText').textContent,
          rate: el('rateBadge').textContent,
          countWrapHidden: el('countWrap').hidden,
          countInvalid: el('countWrap').classList.contains('invalid'),
          repeat: el('repeatInput').value,
          repeatFixedActive: el('repeatFixed').classList.contains('active'),
          repeatInfiniteActive: el('repeatInfinite').classList.contains('active'),
          stepCount: steps.length,
          steps,
          ghost: !!document.querySelector('.step-ghost'),
          addRecording: el('addStepBtn').dataset.recording === 'true',
          addLabel: el('addStepLabel').textContent,
          addDisabled: el('addStepBtn').disabled,
          seqHint: el('seqHint').textContent,
          presets: Array.from(document.querySelectorAll('#presets .preset')).map((b) => b.dataset.preset + ':' + b.textContent),
          presetRowHidden: el('presetListRow').hidden,
          presetFormHidden: el('presetForm').hidden,
          presetConfirmHidden: el('presetConfirm').hidden,
          presetConfirmText: el('presetConfirmText').textContent,
          presetFormInvalid: el('presetForm').classList.contains('invalid'),
          presetNameValue: el('presetNameInput').value,
          presetEmpty: !!el('presetEmpty'),
          presetChipCount: presetChips.length,
          presetChips: presetChips.map((chip) => {
            const hkBtn = chip.querySelector('.preset-chip-hotkey');
            const hkKbd = hkBtn ? Array.from(hkBtn.querySelectorAll('kbd')).map((k) => k.textContent) : [];
            return {
              id: chip.dataset.id,
              name: chip.querySelector('.preset-chip-apply').textContent,
              active: chip.classList.contains('active'),
              title: chip.title,
              hotkey: hkBtn ? {
                recording: hkBtn.dataset.recording === 'true',
                keycaps: hkKbd,
                text: hkBtn.textContent.trim(),
                title: hkBtn.title,
                aria: hkBtn.getAttribute('aria-label'),
              } : null,
            };
          }),
          presetFormHotkeyRecording: el('presetHotkeyBtn').dataset.recording === 'true',
          presetFormHotkeyKeycaps: Array.from(el('presetHotkeyBtn').querySelectorAll('kbd')).map((k) => k.textContent),
          presetFormHotkeyText: el('presetHotkeyContent').textContent.trim(),
          presetFormHotkeyTitle: el('presetHotkeyBtn').title,
          presetFormHotkeyHasKey: el('presetHotkeyBtn').classList.contains('has-key'),
          presetFormHotkeyInvalid: el('presetHotkeyBtn').classList.contains('invalid'),
          presetBarDisplay: getComputedStyle(el('presetBar')).display,
          activeElementId: document.activeElement ? document.activeElement.id : null,
          toggleKeycaps: Array.from(document.querySelectorAll('#toggleKeyBtn .keycaps kbd')).map((k) => k.textContent),
          toggleRecording: el('toggleKeyBtn').dataset.recording === 'true',
          toggleTitle: el('toggleKeyBtn').title,
          toggleAria: el('toggleKeyBtn').getAttribute('aria-label'),
          toggleKeyDisabled: el('toggleKeyBtn').disabled,
          toggleResetHidden: el('toggleResetBtn').hidden,
          toggleResetDisabled: el('toggleResetBtn').disabled,
          toggleInvalid: el('toggleKeyBtn').classList.contains('invalid'),
          footerNote: el('footerNote').textContent,
          footerCompact: el('footer').classList.contains('footer-compact'),
          footerText: el('footer').textContent.replace(/\\s+/g, ' ').trim(),
        };
      })()`);

    const startFromPopup = async () => {
      await activate(targetA);
      await pEval(`document.getElementById('actionBtn').click(); true`);
    };

    console.log('\n[1] 初始 UI、序列编辑与校验');

    await check('弹窗初始状态：待机、默认序列 [Space 50ms / 200ms]、无限循环、约 4.0 次/秒', async () => {
      const ui = await popupUiState();
      assert.equal(ui.status, '待机中');
      assert.equal(ui.statusState, 'idle');
      assert.equal(ui.actionMode, 'start');
      assert.equal(ui.actionLabel, '开始循环');
      assert.equal(ui.actionDisabled, false);
      assert.equal(ui.controlsDisabled, false);
      assert.equal(ui.altHidden, true);
      assert.equal(ui.stepCount, 1);
      assert.deepEqual(ui.steps[0].keycaps, ['Space']);
      assert.equal(ui.steps[0].hold, '50');
      assert.equal(ui.steps[0].gap, '200');
      assert.equal(ui.steps[0].removeDisabled, true, '只有一个按键时删除按钮应禁用');
      assert.equal(ui.countWrapHidden, true);
      assert.equal(ui.repeatInfiniteActive, true);
      assert.equal(ui.rate, '约 4.0 次/秒');
      assert.equal(ui.ghost, false);
      assert.equal(ui.addLabel, '添加按键');
      assert.equal(ui.addDisabled, false);
      assert.equal(ui.seqHint, '按序号顺序循环执行');
      assert.deepEqual(ui.presets, ['Space:空格', 'Enter:回车', 'KeyX:X', 'Digit1:1', 'KeyA:A', 'ArrowDown:↓']);
      assert.equal(ui.bannerHidden, true);
      assert.equal(ui.presetChipCount, 0);
      assert.equal(ui.presetEmpty, true);
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetFormHidden, true);
      assert.equal(ui.presetConfirmHidden, true);
      assert.deepEqual(ui.toggleKeycaps, ['Esc'], '默认暂停 / 继续键为 Esc');
      assert.equal(ui.toggleResetHidden, true, '默认 Esc 时不显示“恢复默认”');
      assert.equal(ui.toggleKeyDisabled, false);
      assert.equal(ui.toggleRecording, false);
      assert.equal(ui.footerCompact, false);
      assert.match(ui.footerText, /暂停 \/ 继续键/);

      const { file, height } = await screenshot('01-idle');
      assert.ok(fs.statSync(file).size > 5000);
      assert.ok(height <= 600, `空闲态弹窗高度应在 Chrome 600px 限制内，实际 ${height}px`);
      console.log(`        idle screenshot: ${path.relative(ROOT, file)} (${height} css px)`);
    });

    await check('快捷添加按键与每键独立时间：添加 X 后调整第 2 个按键的时间，速率同步更新，删除后回到单键', async () => {
      await activate(popup);
      await pEval(`document.querySelector('.preset[data-preset="KeyX"]').click(); true`);
      await sleep(80);
      let ui = await popupUiState();
      assert.equal(ui.stepCount, 2);
      assert.deepEqual(ui.steps.map((s) => s.keycaps), [['Space'], ['X']]);
      assert.equal(ui.steps[1].hold, '50');
      assert.equal(ui.steps[1].gap, '200');
      assert.equal(ui.steps[1].removeDisabled, false);
      assert.equal(ui.rate, '约 4.0 次/秒');

      await setStepInput(1, 'holdMs', 100);
      await setStepInput(1, 'gapMs', 300);
      ui = await popupUiState();
      assert.equal(ui.steps[0].hold, '50', '第 1 个按键的按住时长不应被联动修改');
      assert.equal(ui.steps[0].gap, '200', '第 1 个按键的间隔不应被联动修改');
      assert.equal(ui.steps[1].hold, '100');
      assert.equal(ui.steps[1].gap, '300');
      // 一轮 = (50+200) + (100+300) = 650ms，2 个按键 → 2*1000/650 ≈ 3.1 次/秒
      assert.equal(ui.rate, '约 3.1 次/秒');
      const stored = await storageConfig();
      assert.equal(stored.steps.length, 2);
      assert.equal(stored.steps[0].holdMs, 50);
      assert.equal(stored.steps[1].holdMs, 100);
      assert.equal(stored.steps[1].gapMs, 300);
      assert.equal(stored.steps[1].key.label, 'X');

      // 删除第 2 个按键
      await pEval(`document.querySelector('.step[data-index="1"] .step-remove').click(); true`);
      await sleep(80);
      ui = await popupUiState();
      assert.equal(ui.stepCount, 1);
      assert.deepEqual(ui.steps[0].keycaps, ['Space']);
      assert.equal(ui.steps[0].removeDisabled, true);
      assert.equal(ui.rate, '约 4.0 次/秒');
      assert.equal((await storageConfig()).steps.length, 1);

      // 恢复默认时间，便于后续录制测试
      await setStepInput(0, 'holdMs', 50);
      await setStepInput(0, 'gapMs', 200);
    });

    await check('录制添加与取消：点击添加后按 X 追加到末尾（继承上一项时间），再添加按 Esc 取消且不改动序列', async () => {
      await pEval(`document.getElementById('addStepBtn').click(); true`);
      await sleep(80);
      let ui = await popupUiState();
      assert.equal(ui.addRecording, true);
      assert.equal(ui.addLabel, '按下按键中…');
      assert.equal(ui.ghost, true);
      assert.match(ui.seqHint, /按下新按键即可加入序列 · Esc 取消/);

      const shot = await screenshot('02-recording');
      console.log(`        recording screenshot: ${path.relative(ROOT, shot.file)} (height ${shot.height} css px)`);

      await dispatchKey(popup.sessionId, { key: 'x', code: 'KeyX', keyCode: 88 });
      await sleep(160);
      ui = await popupUiState();
      assert.equal(ui.ghost, false);
      assert.equal(ui.addRecording, false);
      assert.equal(ui.addLabel, '添加按键');
      assert.equal(ui.stepCount, 2);
      assert.deepEqual(ui.steps.map((s) => s.keycaps), [['Space'], ['X']]);
      assert.equal(ui.steps[1].hold, '50');
      assert.equal(ui.steps[1].gap, '200');
      let stored = await storageConfig();
      assert.equal(stored.steps.length, 2);
      assert.equal(stored.steps[1].key.label, 'X');
      assert.equal(stored.steps[1].key.code, 'KeyX');
      assert.equal(stored.steps[1].key.key, 'x');

      // 再次添加后按 Esc 取消
      await pEval(`document.getElementById('addStepBtn').click(); true`);
      await sleep(80);
      assert.equal((await popupUiState()).ghost, true);
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.ghost, false);
      assert.equal(ui.addRecording, false);
      assert.equal(ui.stepCount, 2, 'Esc 取消后不应新增按键');
      assert.equal(ui.seqHint, '按序号顺序循环执行');
      stored = await storageConfig();
      assert.equal(stored.steps.length, 2);
    });

    await check('点击按键重新录制 Ctrl + Shift + K：键帽显示三个键、持久化 modifiers 且不产生文本', async () => {
      await pEval(`document.querySelector('.step[data-index="0"] .step-key').click(); true`);
      await sleep(80);
      let ui = await popupUiState();
      assert.equal(ui.steps[0].recording, true);
      assert.deepEqual(ui.steps[0].keycaps, []);
      assert.match(ui.seqHint, /按下新按键替换第 1 个 · Esc 取消/);

      await dispatchKey(popup.sessionId, { key: 'K', code: 'KeyK', keyCode: 75, modifiers: 2 | 8 }); // Ctrl + Shift
      await sleep(160);
      ui = await popupUiState();
      assert.equal(ui.steps[0].recording, false);
      assert.deepEqual(ui.steps[0].keycaps, ['Ctrl', 'Shift', 'K']);
      assert.deepEqual(ui.steps[1].keycaps, ['X'], '只应替换第 1 个按键');
      const stored = await storageConfig();
      assert.equal(stored.steps[0].key.label, 'Ctrl + Shift + K');
      assert.equal(stored.steps[0].key.modifiers.ctrl, true);
      assert.equal(stored.steps[0].key.modifiers.shift, true);
      assert.equal(stored.steps[0].key.modifiers.alt, false);
      assert.equal(stored.steps[0].key.text, '');
    });

    console.log('\n[1.5] 预设管理：保存 / 更新 / 套用 / 删除');

    await check('预设：保存 A → B 循环为预设（内联表单、空名称校验、写入本地存储、重载后仍存在并高亮）', async () => {
      await clearStoredPresets();
      await setConfig(
        [
          { key: { key: 'a', code: 'KeyA', keyCode: 65 }, hold: 30, gap: 60 },
          { key: { key: 'b', code: 'KeyB', keyCode: 66 }, hold: 40, gap: 70 },
        ],
        0
      );
      await activate(popup);

      let ui = await popupUiState();
      assert.equal(ui.stepCount, 2);
      assert.deepEqual(ui.steps.map((s) => s.keycaps), [['A'], ['B']]);
      assert.equal(ui.presetChipCount, 0);
      assert.equal(ui.presetEmpty, true);
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetFormHidden, true);
      assert.equal(ui.presetConfirmHidden, true);
      assert.match(
        await pEval(`document.getElementById('presetEmpty').textContent`),
        /还没有预设/
      );

      // 打开“存为预设”内联表单：预填当前序列名称并聚焦全选
      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(120);
      ui = await popupUiState();
      assert.equal(ui.presetRowHidden, true);
      assert.equal(ui.presetFormHidden, false);
      assert.equal(ui.presetConfirmHidden, true);
      assert.equal(ui.presetNameValue, 'A → B', '无匹配预设时应以当前序列作为建议名称');
      assert.equal(ui.activeElementId, 'presetNameInput');
      assert.equal(ui.presetFormInvalid, false);
      let shot = await screenshot('09-preset-save-form');
      assert.ok(shot.height <= 600, `保存表单打开时弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        preset form screenshot: ${path.relative(ROOT, shot.file)} (${shot.height} css px)`);

      // 空名称：提示错误、表单保持打开、不写入存储
      await setInput('presetNameInput', '   ');
      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await sleep(160);
      ui = await popupUiState();
      assert.equal(ui.presetFormHidden, false, '名称为空时表单应保持打开');
      assert.equal(ui.presetFormInvalid, true);
      assert.equal(ui.bannerHidden, false);
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /请先给预设起个名字/);
      assert.equal(ui.presetChipCount, 0);
      assert.deepEqual(await storagePresets(), []);

      // 超过 16 个字符：程序化赋值绕过 maxlength，仍应由逻辑拒绝
      await setInput('presetNameInput', '一'.repeat(17));
      assert.equal(ui.bannerHidden, false);
      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await sleep(160);
      ui = await popupUiState();
      assert.equal(ui.presetFormHidden, false);
      assert.equal(ui.presetFormInvalid, true);
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /预设名称最多 16 个字符/);
      assert.deepEqual(await storagePresets(), []);

      // 重新输入会清除错误态与提示条
      await setInput('presetNameInput', 'AB 循环');
      ui = await popupUiState();
      assert.equal(ui.presetFormInvalid, false);
      assert.equal(ui.bannerHidden, true);

      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetFormHidden === true && cur.presetChipCount === 1 && cur.bannerHidden === false;
      }, { label: 'preset saved' });
      ui = await popupUiState();
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetFormHidden, true);
      assert.equal(ui.presetConfirmHidden, true);
      assert.equal(ui.bannerKind, 'success');
      assert.match(ui.bannerText, /已保存预设「AB 循环」/);
      assert.equal(ui.presetEmpty, false);
      assert.equal(ui.presetChipCount, 1);
      assert.equal(ui.presetChips[0].name, 'AB 循环');
      assert.equal(ui.presetChips[0].active, true, '刚保存的预设与当前配置一致，应高亮');
      assert.match(ui.presetChips[0].title, /^AB 循环：A → B · 无限循环 · 约 10 次\/秒$/);

      const stored = await storagePresets();
      assert.equal(stored.length, 1);
      assert.equal(typeof stored[0].id, 'string');
      assert.equal(stored[0].name, 'AB 循环');
      assert.equal(stored[0].repeatCount, 0);
      assert.deepEqual(
        stored[0].steps.map((s) => [s.key.label, s.holdMs, s.gapMs]),
        [['A', 30, 60], ['B', 40, 70]]
      );

      shot = await screenshot('10-preset-saved');
      assert.ok(shot.height <= 600, `保存预设后弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        preset saved screenshot: ${path.relative(ROOT, shot.file)} (${shot.height} css px)`);

      // 重载弹窗：预设仍在、当前配置仍与之匹配
      await cdp.send('Page.reload', {}, popup.sessionId);
      await sleep(220);
      await waitForPopupReady();
      await pEval(`(() => { const b = document.getElementById('banner'); if (b && !b.hidden) document.getElementById('bannerClose').click(); return true; })()`);
      await sleep(80);
      ui = await popupUiState();
      assert.equal(ui.presetChipCount, 1);
      assert.equal(ui.presetChips[0].name, 'AB 循环');
      assert.equal(ui.presetChips[0].active, true, '重开弹窗后当前配置仍与预设一致，应保持高亮');
      assert.equal(ui.presetEmpty, false);
      assert.equal(ui.stepCount, 2);
      assert.deepEqual(ui.steps.map((s) => s.keycaps), [['A'], ['B']]);
    });

    await check('预设：改动后同名保存为“更新”（不新增、保留 id、更新内容），再保存第二个带指定轮数的预设', async () => {
      await activate(popup);
      // 改动第 2 个按键的间隔：不再与已保存预设一致，高亮取消
      await setStepInput(1, 'gapMs', 90);
      let ui = await popupUiState();
      assert.equal(ui.steps[1].gap, '90');
      assert.equal(ui.presetChips[0].active, false, '改动后不再与预设一致，高亮应取消');
      const idBefore = (await storagePresets())[0].id;

      // 同名（带多余空白）保存 → 更新已有预设
      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(100);
      ui = await popupUiState();
      assert.equal(ui.presetNameValue, 'A → B', '无匹配预设时建议名称为当前序列而不是旧预设名');
      await setInput('presetNameInput', '  AB 循环  ');
      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetFormHidden === true && cur.bannerKind === 'success';
      }, { label: 'preset updated' });
      ui = await popupUiState();
      assert.match(ui.bannerText, /已更新预设「AB 循环」/);
      assert.equal(ui.presetChipCount, 1, '同名保存不应新增预设');
      assert.equal(ui.presetChips[0].active, true);
      let stored = await storagePresets();
      assert.equal(stored.length, 1);
      assert.equal(stored[0].id, idBefore, '更新应保留原 id');
      assert.equal(stored[0].name, 'AB 循环');
      assert.equal(stored[0].steps[1].gapMs, 90);

      // 保存第二个预设：X → 1，指定 2 轮
      await setConfig(
        [
          { key: { key: 'x', code: 'KeyX', keyCode: 88 }, hold: 30, gap: 60 },
          { key: { key: '1', code: 'Digit1', keyCode: 49 }, hold: 40, gap: 70 },
        ],
        2
      );
      await activate(popup);
      ui = await popupUiState();
      assert.equal(ui.presetChipCount, 1);
      assert.equal(ui.presetChips[0].active, false);

      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(100);
      ui = await popupUiState();
      assert.equal(ui.presetNameValue, 'X → 1');
      await setInput('presetNameInput', 'X1 两轮');
      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetFormHidden === true && cur.presetChipCount === 2;
      }, { label: 'second preset saved' });
      ui = await popupUiState();
      assert.equal(ui.bannerKind, 'success');
      assert.match(ui.bannerText, /已保存预设「X1 两轮」/);
      assert.deepEqual(ui.presetChips.map((c) => [c.name, c.active]), [['AB 循环', false], ['X1 两轮', true]]);
      stored = await storagePresets();
      assert.equal(stored.length, 2);
      assert.equal(stored[1].name, 'X1 两轮');
      assert.equal(stored[1].repeatCount, 2);
      assert.deepEqual(stored[1].steps.map((s) => s.key.label), ['X', '1']);

      const shot = await screenshot('11-preset-two-chips');
      assert.ok(shot.height <= 600, `两个预设时弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        two presets screenshot: ${path.relative(ROOT, shot.file)} (${shot.height} css px)`);
    });

    let firstPresetId = null;

    await check('预设：点击芯片一键套用（序列、每键时间、循环方式全部恢复），无效时间配置拒绝保存', async () => {
      await setConfig([{ preset: 'Space', hold: 50, gap: 200 }], 0);
      await activate(popup);
      let ui = await popupUiState();
      assert.equal(ui.presetChipCount, 2);
      assert.ok(ui.presetChips.every((c) => !c.active), '默认单键序列不应匹配任何预设');

      // 套用第一个预设：AB 循环（A 30/60 → B 40/90，无限循环）
      await pEval(`(() => {
        document.querySelectorAll('#presetChips .preset-chip')[0].querySelector('.preset-chip-apply').click();
        return true;
      })()`);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.stepCount === 2 && cur.bannerKind === 'success';
      }, { label: 'apply AB preset' });
      ui = await popupUiState();
      assert.match(ui.bannerText, /已套用预设「AB 循环」/);
      assert.deepEqual(ui.steps.map((s) => [s.keycaps.join('+'), s.hold, s.gap]), [['A', '30', '60'], ['B', '40', '90']]);
      assert.equal(ui.countWrapHidden, true, '无限循环预设应切回“无限循环”');
      assert.equal(ui.repeatInfiniteActive, true);
      // 一轮 = (30+60) + (40+90) = 220ms，2 个按键 → 9.1 次/秒
      assert.equal(ui.rate, '约 9.1 次/秒');
      assert.deepEqual(ui.presetChips.map((c) => c.active), [true, false]);
      let storedCfg = await storageConfig();
      assert.equal(storedCfg.steps.length, 2);
      assert.equal(storedCfg.steps[0].holdMs, 30);
      assert.equal(storedCfg.steps[1].gapMs, 90);
      assert.equal(storedCfg.steps[1].key.label, 'B');
      assert.equal(storedCfg.repeatCount, 0);

      // 套用第二个预设：X1 两轮（指定次数恢复为 2 轮）
      await pEval(`(() => {
        document.querySelectorAll('#presetChips .preset-chip')[1].querySelector('.preset-chip-apply').click();
        return true;
      })()`);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.steps[0].keycaps[0] === 'X' && cur.bannerKind === 'success';
      }, { label: 'apply X1 preset' });
      ui = await popupUiState();
      assert.match(ui.bannerText, /已套用预设「X1 两轮」/);
      assert.deepEqual(ui.steps.map((s) => [s.keycaps.join('+'), s.hold, s.gap]), [['X', '30', '60'], ['1', '40', '70']]);
      assert.equal(ui.countWrapHidden, false);
      assert.equal(ui.repeatFixedActive, true);
      assert.equal(ui.repeat, '2');
      // 一轮 = (30+60) + (40+70) = 200ms，2 个按键 → 10 次/秒
      assert.equal(ui.rate, '约 10 次/秒');
      assert.deepEqual(ui.presetChips.map((c) => c.active), [false, true]);
      storedCfg = await storageConfig();
      assert.equal(storedCfg.repeatCount, 2);
      firstPresetId = ui.presetChips[0].id;

      // 当前时间无效时拒绝保存为新预设
      await setStepInput(0, 'holdMs', 5);
      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(100);
      await setInput('presetNameInput', '坏预设');
      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await sleep(200);
      ui = await popupUiState();
      assert.equal(ui.presetFormHidden, false, '配置无效时应保留表单');
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /第 1 个按键的按住时长需为 10–60000 之间的整数/);
      assert.equal(ui.steps[0].hold, '5', '应保留用户输入的错误值');
      assert.equal(ui.steps[0].holdInvalid, true);
      assert.equal((await storagePresets()).length, 2, '无效配置不应写入预设');

      // 修正后取消保存，回到预设列表；当前配置恢复为 X1 两轮，高亮恢复
      await setStepInput(0, 'holdMs', 30);
      ui = await popupUiState();
      assert.equal(ui.steps[0].holdInvalid, false);
      assert.equal(ui.bannerHidden, true);
      await pEval(`document.getElementById('presetCancelBtn').click(); true`);
      await sleep(100);
      ui = await popupUiState();
      assert.equal(ui.presetFormHidden, true);
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetChipCount, 2);
      assert.deepEqual(ui.presetChips.map((c) => c.active), [false, true]);
    });

    await check('预设：删除需二次确认（可取消 / Esc 退出）；确认后从列表与存储移除，仅删目标预设', async () => {
      // 点击删除：进入确认行，默认焦点在“取消”，不直接删除
      await pEval(`document.querySelectorAll('#presetChips .preset-chip')[0].querySelector('.preset-chip-del').click(); true`);
      await sleep(120);
      let ui = await popupUiState();
      assert.equal(ui.presetRowHidden, true);
      assert.equal(ui.presetConfirmHidden, false);
      assert.equal(ui.presetConfirmText, '删除预设「AB 循环」？');
      assert.equal(ui.activeElementId, 'presetCancelDeleteBtn');
      assert.equal((await storagePresets()).length, 2);
      const shot = await screenshot('12-preset-delete-confirm');
      assert.ok(shot.height <= 600, `删除确认时弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        delete confirm screenshot: ${path.relative(ROOT, shot.file)} (${shot.height} css px)`);

      // 取消删除
      await pEval(`document.getElementById('presetCancelDeleteBtn').click(); true`);
      await sleep(100);
      ui = await popupUiState();
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetConfirmHidden, true);
      assert.equal(ui.presetChipCount, 2);
      assert.equal(ui.bannerHidden, true);
      assert.equal((await storagePresets()).length, 2);

      // Esc 退出删除确认
      await pEval(`document.querySelectorAll('#presetChips .preset-chip')[0].querySelector('.preset-chip-del').click(); true`);
      await sleep(100);
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(160);
      ui = await popupUiState();
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetConfirmHidden, true);
      assert.equal(ui.presetChipCount, 2);
      assert.equal((await storagePresets()).length, 2);
      assert.equal(await pEval(`1 + 1`), 2, '在预设确认状态按 Esc 不应关闭弹窗');

      // 再次点击删除并确认
      await pEval(`document.querySelectorAll('#presetChips .preset-chip')[0].querySelector('.preset-chip-del').click(); true`);
      await sleep(100);
      await pEval(`document.getElementById('presetConfirmBtn').click(); true`);
      await waitUntil(async () => (await popupUiState()).presetChipCount === 1, { label: 'preset deleted' });
      await sleep(80);
      ui = await popupUiState();
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetConfirmHidden, true);
      assert.equal(ui.bannerKind, 'info');
      assert.match(ui.bannerText, /已删除预设「AB 循环」/);
      assert.deepEqual(ui.presetChips.map((c) => [c.name, c.active]), [['X1 两轮', true]]);
      assert.notEqual(ui.presetChips[0].id, firstPresetId);
      const stored = await storagePresets();
      assert.equal(stored.length, 1);
      assert.equal(stored[0].name, 'X1 两轮');
      assert.ok(stored.every((p) => p.name !== 'AB 循环'));
    });

    await check('预设：保存表单按 Esc 或“取消”直接关闭，不写入存储', async () => {
      await pEval(`(() => { const b = document.getElementById('banner'); if (b && !b.hidden) document.getElementById('bannerClose').click(); return true; })()`);
      await sleep(60);

      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(100);
      let ui = await popupUiState();
      assert.equal(ui.presetFormHidden, false);
      await setInput('presetNameInput', '不想保存');
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(160);
      ui = await popupUiState();
      assert.equal(ui.presetFormHidden, true);
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetChipCount, 1);
      assert.equal(ui.bannerHidden, true);
      assert.equal((await storagePresets()).length, 1);

      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(100);
      await pEval(`document.getElementById('presetCancelBtn').click(); true`);
      await sleep(100);
      ui = await popupUiState();
      assert.equal(ui.presetFormHidden, true);
      assert.equal(ui.presetRowHidden, false);
      assert.equal(ui.presetChipCount, 1);
      assert.equal((await storagePresets()).length, 1);
    });

    await check('旧版单键存档迁移：读取 { key, holdMs, gapMs, repeatCount } 后显示为单步序列并保留时间与次数', async () => {
      await setLegacyConfig('Space', 80, 120, 5);
      const ui = await popupUiState();
      assert.equal(ui.stepCount, 1);
      assert.deepEqual(ui.steps[0].keycaps, ['Space']);
      assert.equal(ui.steps[0].hold, '80');
      assert.equal(ui.steps[0].gap, '120');
      assert.equal(ui.countWrapHidden, false);
      assert.equal(ui.repeatFixedActive, true);
      assert.equal(ui.repeat, '5');
      // 1000 / (80 + 120) = 5.0 次/秒
      assert.equal(ui.rate, '约 5.0 次/秒');
      assert.equal(ui.bannerHidden, true);
    });

    await check('校验错误：按住时长 5ms 时点击开始，显示错误提示并标红对应字段，不启动循环', async () => {
      await setConfig([{ preset: 'Space', hold: 50, gap: 200 }], 0);
      await setStepInput(0, 'holdMs', 5);
      await pEval(`document.getElementById('actionBtn').click(); true`);
      await sleep(180);
      const ui = await popupUiState();
      assert.equal(ui.bannerHidden, false);
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /第 1 个按键的按住时长需为 10–60000 之间的整数/);
      assert.equal(ui.steps[0].hold, '5', '校验失败时应保留用户输入的错误值，便于修改');
      assert.equal(ui.steps[0].holdInvalid, true);
      assert.equal(ui.steps[0].gapInvalid, false);
      assert.equal(ui.actionMode, 'start');
      assert.equal(ui.controlsDisabled, false);
      const state = await getSWState();
      assert.equal(state.active, false);
      assert.equal(state.starting, false);
      const shot = await screenshot('03-validation-error');
      console.log(`        error screenshot: ${path.relative(ROOT, shot.file)} (height ${shot.height} css px)`);

      // 修正后字段错误与提示条自动清除
      await setStepInput(0, 'holdMs', 30);
      const fixed = await popupUiState();
      assert.equal(fixed.steps[0].hold, '30');
      assert.equal(fixed.steps[0].holdInvalid, false);
      assert.equal(fixed.bannerHidden, true);
      assert.equal((await storageConfig()).steps[0].holdMs, 30);
    });

    await check('校验错误：间隔 5ms 标红间隔字段；指定次数输入 0 被拒绝并标红次数输入框，切回无限循环后清除', async () => {
      await setStepInput(0, 'gapMs', 5);
      await pEval(`document.getElementById('actionBtn').click(); true`);
      await sleep(180);
      let ui = await popupUiState();
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /第 1 个按键的间隔时间需为 10–3600000 之间的整数/);
      assert.equal(ui.steps[0].gap, '5');
      assert.equal(ui.steps[0].gapInvalid, true);
      assert.equal(ui.steps[0].holdInvalid, false);
      assert.equal((await getSWState()).active, false);
      await setStepInput(0, 'gapMs', 200);
      assert.equal((await popupUiState()).steps[0].gapInvalid, false);

      await pEval(`document.getElementById('repeatFixed').click(); true`);
      await sleep(80);
      await setInput('repeatInput', 0);
      await pEval(`document.getElementById('actionBtn').click(); true`);
      await sleep(180);
      ui = await popupUiState();
      assert.equal(ui.bannerHidden, false);
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /指定次数需为 1–1000000 之间的整数/);
      assert.equal(ui.repeat, '0');
      assert.equal(ui.countInvalid, true);
      assert.equal(ui.countWrapHidden, false);
      assert.equal(ui.actionMode, 'start');
      assert.equal((await getSWState()).active, false);

      await pEval(`document.getElementById('repeatInfinite').click(); true`);
      await sleep(80);
      ui = await popupUiState();
      assert.equal(ui.countWrapHidden, true);
      assert.equal(ui.countInvalid, false);
      assert.equal(ui.bannerHidden, true);
    });

    console.log('\n[2] 按键序列有限次数循环（真实按键）');

    await check('X → 1 序列循环 2 轮：按序发出 4 次 isTrusted 按键、每键独立时长、输入框得到 x1x1、自动结束并显示完成提示', async () => {
      await setConfig(
        [
          { preset: 'KeyX', hold: 30, gap: 60 },
          { preset: 'Digit1', hold: 40, gap: 70 },
        ],
        2
      );
      const ui0 = await popupUiState();
      assert.equal(ui0.stepCount, 2);
      assert.equal(ui0.steps[0].hold, '30');
      assert.equal(ui0.steps[0].gap, '60');
      assert.equal(ui0.steps[1].hold, '40');
      assert.equal(ui0.steps[1].gap, '70');
      assert.equal(ui0.countWrapHidden, false);
      assert.equal(ui0.repeat, '2');
      // 一轮 = 30+60+40+70 = 200ms，2 个按键 → 10 次/秒
      assert.equal(ui0.rate, '约 10 次/秒');

      // 聚焦输入框，用真实按键验证序列顺序与输入效果
      const clearBefore = countCommands('clear-box');
      const focusBefore = countCommands('focus-box');
      enqueueCommand('clear-box');
      enqueueCommand('focus-box');
      await waitUntil(() => countCommands('clear-box') > clearBefore && countCommands('focus-box') > focusBefore, {
        timeout: 4000,
        label: 'focus input command',
      });
      const hb = await waitUntil(() => {
        const h = latestHeartbeat();
        return h && h.active === 'box' ? h : null;
      }, { label: 'input focused' });
      assert.equal(hb.active, 'box');

      const startIndex = clientReports().length;
      await startFromPopup();
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active === true;
      }, { label: 'sequence session active' });

      const idle = await waitUntil(async () => {
        const state = await getSWState();
        return state && !state.active && !state.starting && state.lastResult ? state : null;
      }, { timeout: 8000, label: 'sequence completed' });

      assert.equal(idle.lastResult.reason, 'completed');
      assert.equal(idle.lastResult.count, 4);
      assert.equal(idle.lastResult.cycles, 2);
      assert.equal(idle.lastResult.error, null);
      assert.equal(idle.lastResult.keyLabel, 'X → 1');
      assert.equal(await getBadge(), '');

      await sleep(300);
      await activate(popup);
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.liveHidden === true && ui.bannerHidden === false && ui.bannerKind === 'success';
      }, { label: 'popup completed render' });
      const ui = await popupUiState();
      assert.equal(ui.status, '待机中');
      assert.equal(ui.actionMode, 'start');
      assert.equal(ui.controlsDisabled, false);
      assert.equal(ui.liveHidden, true);
      assert.equal(ui.altHidden, true);
      assert.match(ui.bannerText, /循环完成 · 共发送 4 次/);

      const newReports = clientReports().slice(startIndex);
      const trusted = newReports.filter((r) => r.kind === 'event' && r.event.isTrusted);
      const keyEvents = trusted
        .filter((r) => (r.event.type === 'keydown' || r.event.type === 'keyup') && (r.event.code === 'KeyX' || r.event.code === 'Digit1'))
        .sort((a, b) => a.seq - b.seq);
      assert.deepEqual(
        keyEvents.map((r) => `${r.event.type}:${r.event.code}`),
        [
          'keydown:KeyX',
          'keyup:KeyX',
          'keydown:Digit1',
          'keyup:Digit1',
          'keydown:KeyX',
          'keyup:KeyX',
          'keydown:Digit1',
          'keyup:Digit1',
        ],
        '应按 X 按下/抬起 → 1 按下/抬起 的顺序循环 2 轮'
      );
      for (const r of keyEvents) {
        assert.equal(r.event.target, 'box');
        assert.equal(r.event.repeat, false);
        if (r.event.code === 'KeyX') {
          assert.equal(r.event.key, 'x');
          assert.equal(r.event.keyCode, 88);
        } else {
          assert.equal(r.event.key, '1');
          assert.equal(r.event.keyCode, 49);
        }
      }

      // 每键按住时长与间隔（以事件到达顺序的 performance.now() 近似）
      const downs = keyEvents.filter((r) => r.event.type === 'keydown');
      const ups = keyEvents.filter((r) => r.event.type === 'keyup');
      for (let i = 0; i < downs.length; i += 1) {
        const down = downs[i];
        const up = ups[i];
        const nextDown = downs[i + 1];
        const holdMs = up.t - down.t;
        if (down.event.code === 'KeyX') {
          assert.ok(holdMs >= 24 && holdMs < 400, `X 按住时长应约为 30ms，实际 ${holdMs.toFixed(1)}ms`);
        } else {
          assert.ok(holdMs >= 33 && holdMs < 400, `1 按住时长应约为 40ms，实际 ${holdMs.toFixed(1)}ms`);
        }
        if (nextDown) {
          const gapMs = nextDown.t - up.t;
          const expected = down.event.code === 'KeyX' ? 60 : 70;
          assert.ok(gapMs >= expected - 15 && gapMs < 600, `${down.event.code} 后间隔应约为 ${expected}ms，实际 ${gapMs.toFixed(1)}ms`);
        }
      }

      // 真实输入效果：4 次字符输入得到 x1x1，input 事件均为 isTrusted
      const value = await waitUntil(() => {
        const h = latestHeartbeat();
        return h && h.boxValue === 'x1x1' ? h.boxValue : null;
      }, { timeout: 3000, label: 'input value x1x1' });
      assert.equal(value, 'x1x1');
      const inputEvents = newReports.filter((r) => r.kind === 'event' && r.event.type === 'input');
      assert.equal(inputEvents.length, 4, `应产生 4 次 input 事件，实际 ${inputEvents.length}`);
      assert.ok(inputEvents.every((r) => r.event.isTrusted));
      assert.deepEqual(inputEvents.map((r) => r.event.value), ['x', 'x1', 'x1x', 'x1x1']);

      // keypress 只针对可打印字符产生
      const presses = trusted.filter((r) => r.event.type === 'keypress');
      assert.deepEqual(presses.map((r) => r.event.code), ['KeyX', 'Digit1', 'KeyX', 'Digit1']);
    });

    console.log('\n[3] 无限循环、运行态与 Esc 暂停 / 继续');

    await check('运行态：live 面板显示序列与轮次、计时/计数增长、控件锁定、暂停/停止按钮与徽标 ON，并截图', async () => {
      await setConfig(
        [
          { preset: 'KeyX', hold: 60, gap: 120 },
          { preset: 'Digit1', hold: 60, gap: 120 },
        ],
        0
      );
      await startFromPopup();
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active === true && state.count >= 3;
      }, { timeout: 6000, label: 'infinite sequence running' });

      await activate(popup);
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.liveHidden === false && Number(ui.liveCount) >= 3 && ui.statusState === 'running';
      }, { label: 'popup running render' });
      await sleep(1100); // 让计时器至少跨过 1 秒
      const ui = await popupUiState();
      assert.equal(ui.status, '运行中');
      assert.equal(ui.statusState, 'running');
      assert.equal(ui.actionMode, 'stop');
      assert.equal(ui.actionLabel, '停止循环');
      assert.equal(ui.controlsDisabled, true);
      assert.equal(ui.altHidden, false);
      assert.equal(ui.altMode, 'pause');
      assert.equal(ui.altLabel, '暂停');
      assert.equal(ui.liveHidden, false);
      assert.equal(ui.liveTitle, '正在循环');
      assert.equal(ui.liveKey, 'X → 1');
      assert.deepEqual(ui.liveSeq, ['X', '1']);
      assert.ok(ui.liveSeqCurrent === 0 || ui.liveSeqCurrent === 1);
      // 一轮 = (60+120)*2 = 360ms，2 个按键 → 2*1000/360 ≈ 5.6 次/秒
      assert.equal(ui.liveRate, '约 5.6 次/秒');
      assert.match(ui.liveTime, /^00:0[1-9]$/);
      assert.match(ui.livePhase, /^第 \d+ 轮$/);
      assert.ok(Number(ui.liveCount) >= 4, `运行计数应持续增长，实际 ${ui.liveCount}`);
      assert.equal(await getBadge(), 'ON');
      assert.equal(ui.bannerHidden, true);
      assert.equal(ui.presetBarDisplay, 'none', '运行中预设栏应与快捷按键一起隐藏，保持运行态高度');
      const shot = await screenshot('04-running');
      assert.ok(shot.height <= 600, `运行态弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        running screenshot: ${path.relative(ROOT, shot.file)} (height ${shot.height} css px)`);
    });

    let frozenCount = 0;
    let escTab = null;

    await check('Esc 暂停：合成 Esc 不会误暂停；在网页标签页按下真实 Esc 后暂停、补发 keyUp、计数冻结、徽标 II，弹窗显示已暂停并截图', async () => {
      // 负向验证：目标页脚本自己 dispatch 的合成 Esc（isTrusted=false）不应暂停
      const escCmdBefore = countCommands('esc');
      enqueueCommand('esc');
      await waitUntil(() => countCommands('esc') > escCmdBefore, {
        timeout: 3000,
        label: 'synthetic Esc dispatched in target page',
      });
      await sleep(320);
      const duringUntrusted = await getSWState();
      assert.equal(duringUntrusted.active, true, '合成 Esc 不应暂停循环');
      assert.equal(duringUntrusted.paused, false, '合成 Esc 不应暂停循环');
      assert.equal(duringUntrusted.lastResult, null);
      assert.ok(
        clientReports().some((r) => r.kind === 'event' && r.event.key === 'Escape' && r.event.isTrusted === false),
        '目标页应确实收到过合成的 Esc 事件'
      );

      // 正向验证：另一个网页标签页中通过 CDP 发送真实（isTrusted）Esc（content script 注入到所有页面）
      escTab = await createTarget(`http://127.0.0.1:${httpPort}/target.html?client=esc-tab`);
      await waitUntil(
        async () => evalIn(cdp, escTab.sessionId, `document.readyState === 'complete' && !!document.getElementById('box')`),
        { label: 'Esc tab ready' }
      );
      await waitUntil(() => clientReports('esc-tab').some((r) => r.kind === 'ready'), { label: 'Esc tab reported ready' });
      await activate(escTab);
      await dispatchKey(escTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });

      const paused = await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active === true && state.paused === true ? state : null;
      }, { timeout: 3000, label: 'paused by trusted Esc' });
      assert.equal(paused.paused, true);
      assert.equal(await getBadge(), 'II');

      // 暂停后等待可能正在保持的按键抬起：计数冻结、不再有新的真实按键事件
      await sleep(350);
      const frozen = await getSWState();
      assert.equal(frozen.active, true);
      assert.equal(frozen.paused, true);
      frozenCount = frozen.count;
      const trustedBefore = trustedEvents().filter((r) => r.event.type === 'keydown').length;
      await sleep(650);
      const stillFrozen = await getSWState();
      assert.equal(stillFrozen.count, frozenCount, '暂停期间不应再发送按键，计数应保持不变');
      assert.equal(stillFrozen.paused, true);
      const trustedAfter = trustedEvents().filter((r) => r.event.type === 'keydown').length;
      assert.equal(trustedAfter, trustedBefore, '暂停期间不应再出现新的 keydown 事件');

      // 全程 keydown / keyup 成对，不能卡键（包括暂停时正按住的键）
      for (const code of ['KeyX', 'Digit1']) {
        const downs = trustedEvents().filter((r) => r.event.type === 'keydown' && r.event.code === code).length;
        const ups = trustedEvents().filter((r) => r.event.type === 'keyup' && r.event.code === code).length;
        assert.equal(ups, downs, `${code} 的 keydown 与 keyup 数量应一致，不能卡键`);
      }

      // 弹窗暂停态
      await activate(popup);
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.statusState === 'paused' && ui.actionMode === 'resume';
      }, { label: 'popup paused render' });
      const ui = await popupUiState();
      assert.equal(ui.status, '已暂停');
      assert.equal(ui.actionMode, 'resume');
      assert.equal(ui.actionLabel, '继续循环');
      assert.equal(ui.altHidden, false);
      assert.equal(ui.altMode, 'stop');
      assert.equal(ui.altLabel, '停止');
      assert.equal(ui.controlsDisabled, true);
      assert.equal(ui.liveHidden, false);
      assert.equal(ui.livePaused, 'true');
      assert.equal(ui.liveTitle, '已暂停');
      assert.equal(ui.liveKey, 'X → 1');
      assert.deepEqual(ui.liveSeq, ['X', '1']);
      assert.match(ui.livePhase, /^已暂停 · 第 \d+ 轮$/);
      assert.equal(ui.liveCount, String(frozenCount));
      assert.equal(await getBadge(), 'II');
      const shot = await screenshot('05-paused');
      console.log(`        paused screenshot: ${path.relative(ROOT, shot.file)} (height ${shot.height} css px)`);
    });

    await check('再次按真实 Esc 继续：从暂停处恢复运行，计数继续增长，徽标回到 ON', async () => {
      await activate(escTab);
      await dispatchKey(escTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      const resumed = await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active === true && state.paused === false ? state : null;
      }, { timeout: 3000, label: 'resumed by trusted Esc' });
      assert.equal(resumed.paused, false);
      assert.equal(await getBadge(), 'ON');
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && state.count > frozenCount;
      }, { timeout: 4000, label: 'count grows after resume' });

      await activate(popup);
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.statusState === 'running' && ui.actionMode === 'stop';
      }, { label: 'popup running after resume' });
      const ui = await popupUiState();
      assert.equal(ui.actionLabel, '停止循环');
      assert.equal(ui.altMode, 'pause');
      assert.equal(ui.altLabel, '暂停');
      assert.equal(ui.liveTitle, '正在循环');

      await cdp.send('Target.closeTarget', { targetId: escTab.targetId });
      escTab = null;
    });

    await check('弹窗按钮：暂停 → 继续 → 停止；停止后显示“已停止”提示且不再发送任何按键', async () => {
      await activate(popup);
      await waitUntil(async () => (await popupUiState()).actionMode === 'stop', { label: 'stop button visible' });

      // 暂停按钮
      await pEval(`document.getElementById('altBtn').click(); true`);
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && state.paused ? state : null;
      }, { timeout: 3000, label: 'paused by alt button' });
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.statusState === 'paused' && ui.actionMode === 'resume' && ui.altMode === 'stop';
      }, { label: 'popup paused by alt button' });
      assert.equal(await getBadge(), 'II');

      // 继续按钮
      await pEval(`document.getElementById('actionBtn').click(); true`);
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && !state.paused ? state : null;
      }, { timeout: 3000, label: 'resumed by action button' });
      const resumedCount = (await getSWState()).count;
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && !state.paused && state.count > resumedCount;
      }, { timeout: 4000, label: 'count grows after button resume' });
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.statusState === 'running' && ui.actionMode === 'stop';
      }, { label: 'popup running after button resume' });

      // 停止按钮
      await pEval(`document.getElementById('actionBtn').click(); true`);
      const idle = await waitUntil(async () => {
        const state = await getSWState();
        return state && !state.active && state.lastResult ? state : null;
      }, { timeout: 5000, label: 'user stop completed' });
      assert.equal(idle.lastResult.reason, 'user');
      assert.ok(idle.lastResult.count >= 4);
      assert.equal(await getBadge(), '');

      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.actionMode === 'start' && ui.bannerHidden === false && ui.bannerKind === 'info';
      }, { label: 'user stop banner' });
      const ui = await popupUiState();
      assert.match(ui.bannerText, /已停止 · 共发送 \d+ 次/);
      const parsed = Number((ui.bannerText.match(/共发送 (\d+) 次/) || [])[1]);
      assert.equal(parsed, idle.lastResult.count);
      assert.equal(ui.controlsDisabled, false);
      assert.equal(ui.liveHidden, true);
      assert.equal(ui.altHidden, true);
      assert.notEqual(ui.presetBarDisplay, 'none', '停止后预设栏应恢复显示');
      assert.equal(ui.presetChipCount, 1, '已保存的预设仍应显示');
      assert.equal(ui.presetChips[0].name, 'X1 两轮');
      assert.equal(ui.presetChips[0].active, false, '当前序列与预设不同，不应高亮');

      // 停止后不应再出现任何 isTrusted 按键事件
      const trustedBefore = trustedEvents().filter((r) => r.event.type === 'keydown').length;
      await sleep(700);
      const trustedAfter = trustedEvents().filter((r) => r.event.type === 'keydown').length;
      assert.equal(trustedAfter, trustedBefore, '停止后不应再发送按键');

      const shot = await screenshot('06-stopped');
      assert.ok(shot.height <= 600, `双按键序列 + 停止提示 + 预设栏的弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        stopped screenshot: ${path.relative(ROOT, shot.file)} (height ${shot.height} css px)`);
    });

    await check('弹窗内按 Esc：切换暂停 / 继续而不关闭弹窗；暂停时点击“停止”可结束循环', async () => {
      await setConfig(
        [
          { preset: 'KeyX', hold: 50, gap: 100 },
          { preset: 'Digit1', hold: 50, gap: 100 },
        ],
        0
      );
      await startFromPopup();
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active === true && state.count >= 2;
      }, { timeout: 6000, label: 'popup-esc session running' });
      await activate(popup);
      await waitUntil(async () => (await popupUiState()).actionMode === 'stop', { label: 'running UI before popup Esc' });

      // 第一次 Esc：暂停，弹窗保持打开
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && state.paused ? state : null;
      }, { timeout: 3000, label: 'paused by popup Esc' });
      assert.equal(await pEval(`1 + 1`), 2, '按 Esc 暂停后弹窗页面应保持打开');
      const destroyed = cdp.events.some(
        (e) => e.method === 'Target.targetDestroyed' && e.params && e.params.targetId === popup.targetId
      );
      assert.equal(destroyed, false, '按 Esc 后弹窗不应关闭');
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.statusState === 'paused' && ui.actionMode === 'resume';
      }, { label: 'popup paused via Esc' });
      assert.equal(await getBadge(), 'II');

      // 第二次 Esc：继续
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && !state.paused ? state : null;
      }, { timeout: 3000, label: 'resumed by popup Esc' });
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.statusState === 'running' && ui.actionMode === 'stop';
      }, { label: 'popup running via Esc' });
      assert.equal(await getBadge(), 'ON');

      // 第三次 Esc：暂停后点击“停止”
      await sleep(260);
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && state.paused ? state : null;
      }, { timeout: 3000, label: 'paused again by popup Esc' });
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.statusState === 'paused' && ui.altMode === 'stop';
      }, { label: 'paused UI with stop alt button' });
      const shot = await screenshot('07-paused-popup-stop');
      console.log(`        paused-alt screenshot: ${path.relative(ROOT, shot.file)} (height ${shot.height} css px)`);

      await pEval(`document.getElementById('altBtn').click(); true`);
      const idle = await waitUntil(async () => {
        const state = await getSWState();
        return state && !state.active && state.lastResult ? state : null;
      }, { timeout: 5000, label: 'stopped from paused state' });
      assert.equal(idle.lastResult.reason, 'user');
      assert.equal(await pEval(`1 + 1`), 2, '停止后弹窗仍应保持打开');
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.actionMode === 'start' && ui.bannerHidden === false && ui.bannerKind === 'info';
      }, { label: 'stopped banner from paused state' });
      const ui = await popupUiState();
      assert.match(ui.bannerText, /已停止 · 共发送 \d+ 次/);
      assert.equal(await getBadge(), '');

      // 停止后 keydown / keyup 仍成对
      for (const code of ['KeyX', 'Digit1']) {
        const downs = trustedEvents().filter((r) => r.event.type === 'keydown' && r.event.code === code).length;
        const ups = trustedEvents().filter((r) => r.event.type === 'keyup' && r.event.code === code).length;
        assert.equal(ups, downs, `${code} 的 keydown 与 keyup 数量应一致，不能卡键`);
      }
    });

    await check('F5 刷新快捷键：UI 显示刷新动作、不再有按住输入框；循环真正重载页面 2 次且不派发键盘事件，自动完成后提示', async () => {
      await setConfig([{ key: { code: 'F5', key: 'F5', keyCode: 116 }, hold: 500, gap: 500 }], 2);

      const ui0 = await popupUiState();
      assert.equal(ui0.stepCount, 1);
      assert.deepEqual(ui0.steps[0].keycaps, ['F5']);
      assert.equal(ui0.steps[0].reload, true);
      assert.equal(ui0.steps[0].reloadTag, '刷新');
      assert.equal(ui0.steps[0].actionText, '刷新页面');
      assert.equal(ui0.steps[0].hold, null, '刷新步骤不显示按住输入框');
      assert.equal(ui0.steps[0].gap, '500');
      assert.equal(ui0.rate, '约 2.0 次/秒', '刷新步骤的按住时长不计入频率');
      assert.equal(ui0.repeatFixedActive, true);
      assert.equal(ui0.repeat, '2');
      const idleShot = await screenshot('09-f5-step');
      console.log(`        f5 step screenshot: ${path.relative(ROOT, idleShot.file)} (height ${idleShot.height} css px)`);

      const readyBefore = clientReports().filter((r) => r.kind === 'ready').length;
      const keyDownBefore = trustedEvents().filter((r) => r.event.type === 'keydown').length;

      await startFromPopup();
      const done = await waitUntil(async () => {
        const state = await getSWState();
        return state && !state.active && state.lastResult ? state : null;
      }, { timeout: 12000, label: 'F5 reload session completed' });

      assert.equal(done.lastResult.reason, 'completed');
      assert.equal(done.lastResult.count, 2);
      assert.equal(done.lastResult.cycles, 2);
      assert.equal(done.lastResult.error, null);
      assert.equal(await getBadge(), '');

      const readyAfter = clientReports().filter((r) => r.kind === 'ready').length;
      assert.equal(readyAfter - readyBefore, 2, 'F5 应真实重载页面 2 次');
      const keyDownAfter = trustedEvents().filter((r) => r.event.type === 'keydown').length;
      assert.equal(keyDownAfter, keyDownBefore, '刷新步骤不应再向页面派发键盘事件');

      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.statusState === 'idle' && ui.bannerHidden === false && /循环完成/.test(ui.bannerText);
      }, { label: 'F5 completed banner' });
      const ui = await popupUiState();
      assert.match(ui.bannerText, /循环完成 · 共发送 2 次/);
      assert.equal(ui.actionMode, 'start');
      assert.equal(ui.controlsDisabled, false);
    });

    await check('F5 刷新循环中按 Esc 暂停 / 继续：暂停期间不再重载页面，继续后恢复刷新，停止后清理干净', async () => {
      await setConfig([{ key: { code: 'F5', key: 'F5', keyCode: 116 }, hold: 10, gap: 800 }], 0);

      // 在另一个网页标签页中发送真实 Esc（content script 注入到所有网页）
      const f5EscTab = await createTarget(`http://127.0.0.1:${httpPort}/target.html?client=f5-esc`);
      await waitUntil(
        async () => evalIn(cdp, f5EscTab.sessionId, `document.readyState === 'complete' && !!document.getElementById('box')`),
        { label: 'F5 Esc tab ready' }
      );
      await waitUntil(() => clientReports('f5-esc').some((r) => r.kind === 'ready'), { label: 'F5 Esc tab reported ready' });

      const readyBefore = clientReports().filter((r) => r.kind === 'ready').length;
      await startFromPopup();
      await waitUntil(
        () => clientReports().filter((r) => r.kind === 'ready').length >= readyBefore + 2,
        { timeout: 6000, label: 'two F5 reloads before pause' }
      );

      // 在另一个网页标签页按真实 Esc 暂停
      await activate(f5EscTab);
      await dispatchKey(f5EscTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && state.paused ? state : null;
      }, { timeout: 3000, label: 'paused F5 loop' });
      assert.equal(await getBadge(), 'II');

      await sleep(150);
      const pausedReady = clientReports().filter((r) => r.kind === 'ready').length;
      await sleep(900);
      assert.equal(
        clientReports().filter((r) => r.kind === 'ready').length,
        pausedReady,
        '暂停期间不应继续重载页面'
      );

      // 再按 Esc 继续，等待下一次重载发生
      await dispatchKey(f5EscTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && !state.paused ? state : null;
      }, { timeout: 3000, label: 'resumed F5 loop' });
      await waitUntil(
        () => clientReports().filter((r) => r.kind === 'ready').length > pausedReady,
        { timeout: 5000, label: 'reload after resume' }
      );

      await activate(popup);
      await waitUntil(async () => (await popupUiState()).actionMode === 'stop', { label: 'F5 running UI' });
      await pEval(`document.getElementById('actionBtn').click(); true`);
      const idle = await waitUntil(async () => {
        const state = await getSWState();
        return state && !state.active && state.lastResult ? state : null;
      }, { timeout: 5000, label: 'F5 user stop' });
      assert.equal(idle.lastResult.reason, 'user');
      assert.equal(idle.lastResult.error, null);
      assert.equal(await getBadge(), '');
    });

    console.log('\n[3.5] 自定义暂停 / 继续键（默认 Esc）');

    await check('自定义暂停 / 继续键：默认 Esc；点击底部键帽录制 F8 / 组合键并持久化；与序列按键冲突时拒绝；可恢复默认', async () => {
      await setConfig([{ preset: 'KeyX', hold: 50, gap: 200 }], 0);
      await activate(popup);
      let ui = await popupUiState();
      assert.deepEqual(ui.toggleKeycaps, ['Esc']);
      assert.equal(ui.toggleResetHidden, true);
      assert.equal(ui.footerCompact, false);
      assert.match(ui.toggleTitle, /当前：Esc/);
      assert.match(ui.footerText, /暂停 \/ 继续键/);
      assert.equal(ui.toggleKeyDisabled, false);

      // 点击键帽进入录制，按 Esc 取消并保持 Esc
      await pEval(`document.getElementById('toggleKeyBtn').click(); true`);
      await sleep(60);
      ui = await popupUiState();
      assert.equal(ui.toggleRecording, true);
      assert.equal(ui.footerNote, 'Esc 取消');
      assert.equal(ui.toggleResetHidden, true);
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(80);
      ui = await popupUiState();
      assert.equal(ui.toggleRecording, false);
      assert.deepEqual(ui.toggleKeycaps, ['Esc']);
      assert.match(ui.toggleTitle, /当前：Esc/);

      // 录制 F8：立即写入存储并显示“恢复默认”
      await pEval(`document.getElementById('toggleKeyBtn').click(); true`);
      await sleep(50);
      await dispatchKey(popup.sessionId, { key: 'F8', code: 'F8', keyCode: 119 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.toggleRecording, false);
      assert.deepEqual(ui.toggleKeycaps, ['F8']);
      assert.equal(ui.toggleResetHidden, false);
      assert.equal(ui.footerCompact, false);
      assert.match(ui.bannerText, /暂停 \/ 继续键已设为「F8」/);
      assert.equal((await storageConfig()).toggleKey.code, 'F8');
      assert.equal((await storageConfig()).toggleKey.label, 'F8');
      let shot = await screenshot('13-toggle-f8');
      assert.ok(shot.height <= 600, `自定义 F8 时弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        toggle F8 screenshot: ${path.relative(ROOT, shot.file)} (${shot.height} css px)`);

      // 重载弹窗后保留 F8
      await cdp.send('Page.reload', {}, popup.sessionId);
      await sleep(180);
      await waitForPopupReady();
      await sleep(100);
      ui = await popupUiState();
      assert.deepEqual(ui.toggleKeycaps, ['F8']);
      assert.equal(ui.toggleResetHidden, false);
      assert.match(ui.toggleTitle, /当前：F8/);

      // 试图把暂停键设为序列中已有的 X：拒绝并保留 F8
      await pEval(`document.getElementById('toggleKeyBtn').click(); true`);
      await sleep(50);
      await dispatchKey(popup.sessionId, { key: 'x', code: 'KeyX', keyCode: 88 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.toggleRecording, false);
      assert.deepEqual(ui.toggleKeycaps, ['F8']);
      assert.match(ui.bannerText, /无法将「X」设为暂停 \/ 继续键：它已是第 1 个按键/);
      assert.equal((await storageConfig()).toggleKey.code, 'F8');

      // 录制目标按键时按 F8：拒绝并保持录制态，序列不变
      await pEval(`document.getElementById('addStepBtn').click(); true`);
      await sleep(60);
      await dispatchKey(popup.sessionId, { key: 'F8', code: 'F8', keyCode: 119 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.stepCount, 1);
      assert.equal(ui.ghost, true, '冲突时应保持录制态，等待换一个按键');
      assert.match(ui.bannerText, /「F8」已是暂停 \/ 继续键/);
      assert.equal((await storageConfig()).steps.length, 1);
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(80);

      // 组合键 Ctrl + Shift + K（CDP modifiers：Ctrl=2 Shift=8 → 10）
      await pEval(`document.getElementById('toggleKeyBtn').click(); true`);
      await sleep(50);
      await dispatchKey(popup.sessionId, { key: 'K', code: 'KeyK', keyCode: 75, modifiers: 10 });
      await sleep(140);
      ui = await popupUiState();
      assert.deepEqual(ui.toggleKeycaps, ['Ctrl', 'Shift', 'K']);
      assert.equal(ui.footerCompact, true, '组合键较长时应收起底部说明避免溢出');
      assert.equal((await storageConfig()).toggleKey.code, 'KeyK');
      assert.deepEqual((await storageConfig()).toggleKey.modifiers, { alt: false, ctrl: true, meta: false, shift: true });
      shot = await screenshot('14-toggle-combo');
      assert.ok(shot.height <= 600, `组合键暂停键弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        toggle combo screenshot: ${path.relative(ROOT, shot.file)} (${shot.height} css px)`);

      // 点击“恢复默认”回到 Esc
      await pEval(`document.getElementById('toggleResetBtn').click(); true`);
      await sleep(140);
      ui = await popupUiState();
      assert.deepEqual(ui.toggleKeycaps, ['Esc']);
      assert.equal(ui.toggleResetHidden, true);
      assert.equal(ui.footerCompact, false);
      assert.equal((await storageConfig()).toggleKey.code, 'Escape');
    });

    let customTab = null;

    await check('自定义暂停 / 继续键 F8 运行中生效：弹窗与网页均用 F8 暂停 / 继续，Esc 与合成 F8 不再误触发', async () => {
      await setConfig([{ preset: 'KeyX', hold: 60, gap: 100 }], 0, {
        code: 'F8',
        key: 'F8',
        keyCode: 119,
      });
      const ui0 = await popupUiState();
      assert.deepEqual(ui0.toggleKeycaps, ['F8']);

      // 另一个网页标签页用于真实 / 合成按键（content script 注入到所有网页）
      customTab = await createTarget(`http://127.0.0.1:${httpPort}/target.html?client=custom-toggle`);
      await waitUntil(
        async () => evalIn(cdp, customTab.sessionId, `document.readyState === 'complete' && !!document.getElementById('box')`),
        { label: 'custom toggle tab ready' }
      );
      await waitUntil(() => clientReports('custom-toggle').some((r) => r.kind === 'ready'), {
        label: 'custom toggle tab reported ready',
      });

      await startFromPopup();
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active === true && state.toggleKeyLabel === 'F8' && state.count >= 2 ? state : null;
      }, { timeout: 6000, label: 'F8 toggle session running' });

      // 弹窗内按 F8：暂停并保持弹窗打开；再按 F8 继续
      await activate(popup);
      await waitUntil(async () => (await popupUiState()).actionMode === 'stop', { label: 'running UI before F8' });
      await dispatchKey(popup.sessionId, { key: 'F8', code: 'F8', keyCode: 119 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && state.paused ? state : null;
      }, { timeout: 3000, label: 'paused by popup F8' });
      assert.equal(await pEval(`1 + 1`), 2, '按 F8 暂停后弹窗应保持打开');
      await waitUntil(async () => (await popupUiState()).statusState === 'paused', { label: 'popup paused UI via F8' });
      assert.equal(await getBadge(), 'II');
      await dispatchKey(popup.sessionId, { key: 'F8', code: 'F8', keyCode: 119 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && !state.paused ? state : null;
      }, { timeout: 3000, label: 'resumed by popup F8' });
      assert.equal(await getBadge(), 'ON');

      // 网页标签页：真实 Esc 不再暂停（暂停键已改为 F8）
      await activate(customTab);
      await dispatchKey(customTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(280);
      let state = await getSWState();
      assert.equal(state.active, true);
      assert.equal(state.paused, false, '暂停键为 F8 时 Esc 不应再暂停');

      // 页面脚本合成的 F8 不触发暂停
      enqueueCommand('key', 'custom-toggle', { key: 'F8', code: 'F8', keyCode: 119 });
      await waitUntil(
        () => clientReports('custom-toggle').some((r) => r.kind === 'cmd' && r.cmd === 'key' && r.code === 'F8'),
        { timeout: 3000, label: 'synthetic F8 dispatched' }
      );
      await sleep(220);
      state = await getSWState();
      assert.equal(state.paused, false, '合成 F8 不应暂停');

      // 真实 F8 暂停，计数冻结；再按真实 F8 继续
      await dispatchKey(customTab.sessionId, { key: 'F8', code: 'F8', keyCode: 119 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && state.paused ? state : null;
      }, { timeout: 3000, label: 'paused by trusted F8 in page' });
      assert.equal(await getBadge(), 'II');
      await sleep(200);
      const pausedCount = (await getSWState()).count;
      await sleep(280);
      assert.equal((await getSWState()).count, pausedCount, '暂停期间计数应冻结');
      await dispatchKey(customTab.sessionId, { key: 'F8', code: 'F8', keyCode: 119 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && !state.paused && state.count > pausedCount ? state : null;
      }, { timeout: 3000, label: 'resumed by trusted F8 in page' });

      // 停止
      await activate(popup);
      await waitUntil(async () => (await popupUiState()).actionMode === 'stop', { label: 'F8 running UI before stop' });
      await pEval(`document.getElementById('actionBtn').click(); true`);
      await waitUntil(async () => {
        const state = await getSWState();
        return state && !state.active && state.lastResult ? state : null;
      }, { timeout: 5000, label: 'F8 session stopped' });
      await waitUntil(async () => {
        const ui = await popupUiState();
        return ui.actionMode === 'start' && ui.toggleResetHidden === false;
      }, { label: 'popup idle with F8 reset visible' });
    });

    await check('恢复默认 Esc 后，已打开的网页立即用 Esc 暂停 / 继续（无需刷新页面）', async () => {
      await activate(popup);
      await pEval(`document.getElementById('toggleResetBtn').click(); true`);
      await sleep(140);
      let ui = await popupUiState();
      assert.deepEqual(ui.toggleKeycaps, ['Esc']);
      assert.equal(ui.toggleResetHidden, true);
      assert.equal((await storageConfig()).toggleKey.code, 'Escape');

      await startFromPopup();
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active === true && state.toggleKeyLabel === 'Esc' && state.count >= 2 ? state : null;
      }, { timeout: 6000, label: 'Esc default session running after reset' });

      // 复用 customTab（已打开且已注入 content script），不刷新页面直接按真实 Esc
      await activate(customTab);
      await dispatchKey(customTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && state.paused ? state : null;
      }, { timeout: 3000, label: 'paused by Esc after reset' });
      assert.equal(await getBadge(), 'II');
      await dispatchKey(customTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const state = await getSWState();
        return state && state.active && !state.paused ? state : null;
      }, { timeout: 3000, label: 'resumed by Esc after reset' });
      assert.equal(await getBadge(), 'ON');

      await activate(popup);
      await waitUntil(async () => (await popupUiState()).actionMode === 'stop', { label: 'running UI before final stop' });
      await pEval(`document.getElementById('actionBtn').click(); true`);
      await waitUntil(async () => {
        const state = await getSWState();
        return state && !state.active && state.lastResult ? state : null;
      }, { timeout: 5000, label: 'final stop after reset' });
      assert.equal(await getBadge(), '');
    });

    console.log('\n[3.6] 预设快捷键：每个预设独立快捷键（按一次启动 / 再按暂停 / 切换）');

    await check('预设快捷键：保存表单录制 K（冲突拒绝、Esc 取消、可重录），保存后芯片显示 K 并持久化', async () => {
      await clearStoredPresets();
      await setConfig(
        [
          { key: { key: 'x', code: 'KeyX', keyCode: 88 }, hold: 40, gap: 60 },
          { key: { key: '1', code: 'Digit1', keyCode: 49 }, hold: 40, gap: 60 },
        ],
        0
      );
      await activate(popup);
      let ui = await popupUiState();
      assert.equal(ui.presetChipCount, 0);

      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(100);
      await setInput('presetNameInput', '预设 A');
      ui = await popupUiState();
      assert.equal(ui.presetFormHotkeyRecording, false);
      assert.deepEqual(ui.presetFormHotkeyKeycaps, []);
      assert.equal(ui.presetFormHotkeyText, '快捷键');
      assert.equal(ui.presetFormHotkeyHasKey, false);
      assert.match(ui.presetFormHotkeyTitle, /为这个预设设置快捷键/);

      // 点击进入录制，按 Esc 取消
      await pEval(`document.getElementById('presetHotkeyBtn').click(); true`);
      await sleep(80);
      ui = await popupUiState();
      assert.equal(ui.presetFormHotkeyRecording, true);
      assert.match(ui.presetFormHotkeyText, /请按键/);
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(120);
      ui = await popupUiState();
      assert.equal(ui.presetFormHotkeyRecording, false);
      assert.equal(ui.presetFormHotkeyText, '快捷键');

      // 按序列中已有的 X：拒绝并保持录制态
      await pEval(`document.getElementById('presetHotkeyBtn').click(); true`);
      await sleep(60);
      await dispatchKey(popup.sessionId, { key: 'x', code: 'KeyX', keyCode: 88 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.presetFormHotkeyRecording, true);
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /「X」已是当前序列中的第 1 个按键，不能同时作为快捷键/);
      assert.equal(ui.presetFormHotkeyHasKey, false);

      // 按 K：录制成功（尚未保存，不写入存储）
      await dispatchKey(popup.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.presetFormHotkeyRecording, false);
      assert.deepEqual(ui.presetFormHotkeyKeycaps, ['K']);
      assert.equal(ui.presetFormHotkeyHasKey, true);
      assert.match(ui.presetFormHotkeyTitle, /预设快捷键：K/);
      assert.equal(ui.bannerHidden, true);
      assert.equal((await storagePresets()).length, 0, '录制后尚未保存，不应写入存储');

      // 重录：J → K
      await pEval(`document.getElementById('presetHotkeyBtn').click(); true`);
      await sleep(60);
      await dispatchKey(popup.sessionId, { key: 'j', code: 'KeyJ', keyCode: 74 });
      await sleep(120);
      ui = await popupUiState();
      assert.deepEqual(ui.presetFormHotkeyKeycaps, ['J']);
      await pEval(`document.getElementById('presetHotkeyBtn').click(); true`);
      await sleep(60);
      await dispatchKey(popup.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await sleep(120);
      ui = await popupUiState();
      assert.deepEqual(ui.presetFormHotkeyKeycaps, ['K']);

      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetFormHidden === true && cur.presetChipCount === 1;
      }, { label: 'preset A with hotkey saved' });
      await sleep(80);
      ui = await popupUiState();
      assert.equal(ui.bannerKind, 'success');
      assert.match(ui.bannerText, /已保存预设「预设 A」（快捷键 K）/);
      assert.equal(ui.presetChips[0].name, '预设 A');
      assert.deepEqual(ui.presetChips[0].hotkey.keycaps, ['K']);
      assert.equal(ui.presetChips[0].hotkey.recording, false);
      assert.match(ui.presetChips[0].title, /快捷键 K$/);
      assert.match(ui.presetChips[0].hotkey.title, /快捷键 K：按一次启动 \/ 暂停/);
      let stored = await storagePresets();
      assert.equal(stored.length, 1);
      assert.equal(stored[0].hotkey.code, 'KeyK');
      assert.equal(stored[0].hotkey.label, 'K');
      assert.deepEqual(stored[0].hotkey.modifiers, { alt: false, ctrl: false, meta: false, shift: false });

      const shot = await screenshot('15-preset-hotkey-saved');
      assert.ok(shot.height <= 600, `带快捷键的预设弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        preset hotkey screenshot: ${path.relative(ROOT, shot.file)} (${shot.height} css px)`);
    });

    await check('预设快捷键：第二个预设录制 J；同名更新时表单沿用原快捷键，Backspace 清除后可重录', async () => {
      await setConfig(
        [
          { key: { key: 'a', code: 'KeyA', keyCode: 65 }, hold: 50, gap: 70 },
          { key: { key: 'b', code: 'KeyB', keyCode: 66 }, hold: 50, gap: 70 },
        ],
        0
      );
      await activate(popup);
      let ui = await popupUiState();
      assert.equal(ui.presetChipCount, 1);
      assert.deepEqual(ui.presetChips[0].hotkey.keycaps, ['K']);

      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(100);
      ui = await popupUiState();
      assert.equal(ui.presetNameValue, 'A → B');
      assert.equal(ui.presetFormHotkeyText, '快捷键', '新名称无对应预设时不沿用快捷键');
      await setInput('presetNameInput', '预设 B');
      await pEval(`document.getElementById('presetHotkeyBtn').click(); true`);
      await sleep(60);

      // 按 K：已是预设 A 的快捷键，拒绝并保持录制态
      await dispatchKey(popup.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.presetFormHotkeyRecording, true);
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /「K」已是预设「预设 A」的快捷键，请换一个按键/);

      // 按 J：录制成功并保存
      await dispatchKey(popup.sessionId, { key: 'j', code: 'KeyJ', keyCode: 74 });
      await sleep(120);
      ui = await popupUiState();
      assert.equal(ui.presetFormHotkeyRecording, false);
      assert.deepEqual(ui.presetFormHotkeyKeycaps, ['J']);
      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetFormHidden === true && cur.presetChipCount === 2;
      }, { label: 'preset B with hotkey saved' });
      await sleep(80);
      ui = await popupUiState();
      assert.match(ui.bannerText, /已保存预设「预设 B」（快捷键 J）/);
      assert.deepEqual(ui.presetChips.map((c) => c.hotkey.keycaps.join('')), ['K', 'J']);
      assert.match(ui.presetChips[1].title, /快捷键 J$/);
      let stored = await storagePresets();
      assert.equal(stored.length, 2);
      assert.equal(stored[1].name, '预设 B');
      assert.equal(stored[1].hotkey.code, 'KeyJ');
      assert.equal(stored[1].hotkey.label, 'J');

      const shot = await screenshot('16-preset-hotkeys');
      assert.ok(shot.height <= 600, `两个带快捷键的预设弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        two preset hotkeys screenshot: ${path.relative(ROOT, shot.file)} (${shot.height} css px)`);

      // 同名更新：表单沿用原快捷键 J 展示
      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(120);
      ui = await popupUiState();
      assert.equal(ui.presetNameValue, '预设 B');
      assert.deepEqual(ui.presetFormHotkeyKeycaps, ['J'], '同名更新时表单应沿用并展示原快捷键');
      assert.equal(ui.presetFormHotkeyHasKey, true);
      assert.match(ui.presetFormHotkeyTitle, /沿用该预设的快捷键：J/);
      const formShot = await screenshot('17-preset-form-hotkey');
      assert.ok(formShot.height <= 600, `带快捷键按钮的保存表单弹窗高度应 ≤ 600px，实际 ${formShot.height}px`);
      console.log(`        preset form hotkey screenshot: ${path.relative(ROOT, formShot.file)} (${formShot.height} css px)`);

      // 点击录制后按 Backspace：清除快捷键（显示占位），保存后预设 B 不再有快捷键
      await pEval(`document.getElementById('presetHotkeyBtn').click(); true`);
      await sleep(60);
      await dispatchKey(popup.sessionId, { key: 'Backspace', code: 'Backspace', keyCode: 8 });
      await sleep(120);
      ui = await popupUiState();
      assert.equal(ui.presetFormHotkeyRecording, false);
      assert.equal(ui.presetFormHotkeyText, '快捷键');
      assert.equal(ui.presetFormHotkeyHasKey, false);
      await pEval(`document.getElementById('presetSaveBtn').click(); true`);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetFormHidden === true && cur.bannerKind === 'success';
      }, { label: 'preset B hotkey cleared by form' });
      ui = await popupUiState();
      assert.match(ui.bannerText, /已更新预设「预设 B」$/);
      assert.deepEqual(ui.presetChips[1].hotkey.keycaps, []);
      stored = await storagePresets();
      assert.equal(stored[1].hotkey, null);
      assert.equal(stored[0].hotkey.code, 'KeyK', '更新预设 B 不应影响预设 A 的快捷键');

      // 芯片快捷键按钮重新录制 J
      await pEval(`(() => { document.querySelectorAll('#presetChips .preset-chip')[1].querySelector('.preset-chip-hotkey').click(); return true; })()`);
      await sleep(80);
      ui = await popupUiState();
      assert.equal(ui.presetChips[1].hotkey.recording, true);
      assert.match(ui.presetChips[1].hotkey.text, /按键…/);
      await dispatchKey(popup.sessionId, { key: 'j', code: 'KeyJ', keyCode: 74 });
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetChips[1].hotkey.keycaps.join('') === 'J' && cur.bannerKind === 'success';
      }, { label: 'chip hotkey J recorded' });
      ui = await popupUiState();
      assert.equal(ui.presetChips[1].hotkey.recording, false);
      assert.match(ui.bannerText, /预设「预设 B」快捷键已设为「J」/);
      stored = await storagePresets();
      assert.equal(stored[1].hotkey.code, 'KeyJ');
    });

    await check('预设快捷键：芯片录制拒绝与目标按键 / 其他预设快捷键 / 暂停键冲突；Backspace 清除后网页立即失效', async () => {
      await activate(popup);
      let ui = await popupUiState();

      // 录制预设 B 快捷键时按 X（预设 A 中的目标按键）→ 拒绝
      await pEval(`(() => { document.querySelectorAll('#presetChips .preset-chip')[1].querySelector('.preset-chip-hotkey').click(); return true; })()`);
      await sleep(80);
      await dispatchKey(popup.sessionId, { key: 'x', code: 'KeyX', keyCode: 88 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.presetChips[1].hotkey.recording, true);
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /「X」已是预设「预设 A」中的第 1 个按键，不能同时作为快捷键/);

      // 按 K（预设 A 的快捷键）→ 拒绝
      await dispatchKey(popup.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.presetChips[1].hotkey.recording, true);
      assert.match(ui.bannerText, /「K」已是预设「预设 A」的快捷键，请换一个按键/);
      assert.equal((await storagePresets())[1].hotkey.label, 'J', '冲突不应改动原快捷键');

      // Esc 取消录制，弹窗保持打开
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(120);
      ui = await popupUiState();
      assert.equal(ui.presetChips[1].hotkey.recording, false);
      assert.deepEqual(ui.presetChips[1].hotkey.keycaps, ['J']);
      assert.equal(await pEval(`1 + 1`), 2, '取消录制不应关闭弹窗');

      // 暂停键设为 F8 后，预设快捷键不能录制 F8
      await pEval(`document.getElementById('toggleKeyBtn').click(); true`);
      await sleep(50);
      await dispatchKey(popup.sessionId, { key: 'F8', code: 'F8', keyCode: 119 });
      await sleep(140);
      assert.equal((await storageConfig()).toggleKey.code, 'F8');
      await pEval(`(() => { document.querySelectorAll('#presetChips .preset-chip')[0].querySelector('.preset-chip-hotkey').click(); return true; })()`);
      await sleep(80);
      await dispatchKey(popup.sessionId, { key: 'F8', code: 'F8', keyCode: 119 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.presetChips[0].hotkey.recording, true);
      assert.equal(ui.bannerKind, 'error');
      assert.match(ui.bannerText, /「F8」已是暂停 \/ 继续键，不能同时作为预设快捷键/);
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(100);
      await pEval(`document.getElementById('toggleResetBtn').click(); true`);
      await sleep(140);
      assert.equal((await storageConfig()).toggleKey.code, 'Escape');
      ui = await popupUiState();
      assert.deepEqual(ui.toggleKeycaps, ['Esc']);

      // Backspace 清除预设 A 的快捷键
      await pEval(`(() => { document.querySelectorAll('#presetChips .preset-chip')[0].querySelector('.preset-chip-hotkey').click(); return true; })()`);
      await sleep(80);
      await dispatchKey(popup.sessionId, { key: 'Backspace', code: 'Backspace', keyCode: 8 });
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetChips[0].hotkey.recording === false && cur.bannerKind === 'info';
      }, { label: 'chip hotkey A cleared' });
      ui = await popupUiState();
      assert.match(ui.bannerText, /已清除预设「预设 A」的快捷键/);
      assert.deepEqual(ui.presetChips[0].hotkey.keycaps, []);
      assert.match(ui.presetChips[0].hotkey.title, /为预设「预设 A」设置快捷键/);
      let stored = await storagePresets();
      assert.equal(stored[0].hotkey, null);
      assert.equal(stored[1].hotkey.code, 'KeyJ');

      // 已打开的网页立即生效：按 K 不再启动预设 A，按 J 仍可启动预设 B
      assert.equal((await getSWState()).active, false);
      await activate(customTab);
      await dispatchKey(customTab.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await sleep(380);
      let state = await getSWState();
      assert.equal(state.active, false, '清除快捷键后按 K 不应再启动预设 A');
      await dispatchKey(customTab.sessionId, { key: 'j', code: 'KeyJ', keyCode: 74 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused && s.presetId === stored[1].id && s.count >= 2 ? s : null;
      }, { timeout: 6000, label: 'preset B started by J after A hotkey cleared' });
      await dispatchKey(customTab.sessionId, { key: 'j', code: 'KeyJ', keyCode: 74 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && s.paused ? s : null;
      }, { timeout: 3000, label: 'preset B paused by J' });
      await activate(popup);
      // 已暂停状态下主按钮是“继续循环”，次按钮才是“停止”
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.statusState === 'paused' && cur.actionMode === 'resume' && cur.altMode === 'stop' ? cur : null;
      }, { timeout: 4000, label: 'paused UI before stop after clear' });
      await pEval(`document.getElementById('altBtn').click(); true`);
      await waitUntil(async () => {
        const s = await getSWState();
        return s && !s.active && s.lastResult ? s : null;
      }, { timeout: 5000, label: 'stopped after clear test' });
      await waitUntil(async () => (await popupUiState()).actionMode === 'start', { label: 'popup idle after clear test' });

      // 重新为预设 A 录制 K，恢复状态供后续运行测试使用
      await pEval(`(() => { const b = document.getElementById('banner'); if (b && !b.hidden) document.getElementById('bannerClose').click(); document.querySelectorAll('#presetChips .preset-chip')[0].querySelector('.preset-chip-hotkey').click(); return true; })()`);
      await sleep(80);
      await dispatchKey(popup.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.presetChips[0].hotkey.keycaps.join('') === 'K' && cur.bannerKind === 'success';
      }, { label: 'chip hotkey A re-recorded' });
      assert.equal((await storagePresets())[0].hotkey.code, 'KeyK');
    });

    await check('网页内真实按键：K 启动 / 暂停 / 继续预设 A，J 切换到预设 B 并暂停，Esc 也可暂停，按键不输入网页', async () => {
      const stored = await storagePresets();
      const [presetA, presetB] = stored;
      assert.equal(presetA.hotkey.code, 'KeyK');
      assert.equal(presetB.hotkey.code, 'KeyJ');
      assert.equal((await getSWState()).active, false);

      // 准备：焦点在网页输入框并清空，验证快捷键 K 不会输入到网页
      await activate(customTab);
      enqueueCommand('clear-box', 'custom-toggle');
      enqueueCommand('focus-box', 'custom-toggle');
      await waitUntil(
        () => clientReports('custom-toggle').some((r) => r.kind === 'cmd' && r.cmd === 'focus-box'),
        { timeout: 3000, label: 'custom tab box focused' }
      );
      await sleep(160);
      const keyKDownBefore = trustedEvents('custom-toggle').filter((r) => r.event.type === 'keydown' && r.event.code === 'KeyK').length;

      await dispatchKey(customTab.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused && s.presetId === presetA.id && s.presetName === '预设 A' && s.count >= 4 ? s : null;
      }, { timeout: 6000, label: 'preset A started by K in page' });
      assert.equal(await getBadge(), 'ON');
      assert.match(await getTitle(), /运行中（预设「预设 A」· 按 Esc 暂停）/);
      assert.equal(
        trustedEvents('custom-toggle').filter((r) => r.event.type === 'keydown' && r.event.code === 'KeyK').length,
        keyKDownBefore,
        '快捷键 K 的 keydown 应被拦截，不传给网页'
      );
      await sleep(180);
      const hb = clientReports('custom-toggle').filter((r) => r.kind === 'heartbeat').at(-1) || {};
      const boxValue = hb.boxValue || '';
      assert.equal(hb.active, 'box', '输入框应保持焦点');
      assert.ok(!boxValue.includes('k'), `快捷键 K 不应输入到输入框，实际值：${boxValue}`);
      assert.ok(boxValue.includes('x') && boxValue.includes('1'), `预设 A 的 X / 1 应正常输入，实际值：${boxValue}`);

      // 再按 K：暂停，计数冻结
      await dispatchKey(customTab.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && s.paused ? s : null;
      }, { timeout: 3000, label: 'preset A paused by K' });
      assert.equal(await getBadge(), 'II');
      assert.match(await getTitle(), /已暂停（预设「预设 A」· 按 Esc 继续）/);
      const pausedCount = (await getSWState()).count;
      await sleep(260);
      assert.equal((await getSWState()).count, pausedCount, '暂停期间计数应冻结');

      // 再按 K：继续
      await dispatchKey(customTab.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused && s.count > pausedCount ? s : null;
      }, { timeout: 3000, label: 'preset A resumed by K' });
      assert.equal(await getBadge(), 'ON');

      // 按 J：停止预设 A 并切换到预设 B（运行中）
      await dispatchKey(customTab.sessionId, { key: 'j', code: 'KeyJ', keyCode: 74 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused && s.presetId === presetB.id && s.presetName === '预设 B' && s.count >= 3 ? s : null;
      }, { timeout: 6000, label: 'switched to preset B by J' });
      assert.equal(await getBadge(), 'ON');
      assert.match(await getTitle(), /运行中（预设「预设 B」· 按 Esc 暂停）/);

      // 按 J 暂停预设 B
      await dispatchKey(customTab.sessionId, { key: 'j', code: 'KeyJ', keyCode: 74 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && s.paused && s.presetId === presetB.id ? s : null;
      }, { timeout: 3000, label: 'preset B paused by J' });
      assert.equal(await getBadge(), 'II');

      // 预设 B 暂停中按 K：切换到预设 A 并直接运行
      await dispatchKey(customTab.sessionId, { key: 'k', code: 'KeyK', keyCode: 75 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused && s.presetId === presetA.id && s.count >= 2 ? s : null;
      }, { timeout: 6000, label: 'switched from paused B to running A by K' });
      assert.equal(await getBadge(), 'ON');

      // 网页内 Esc：暂停预设 A，再按 Esc 继续
      await dispatchKey(customTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && s.paused && s.presetId === presetA.id ? s : null;
      }, { timeout: 3000, label: 'preset A paused by Esc' });
      assert.equal(await getBadge(), 'II');
      await dispatchKey(customTab.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused ? s : null;
      }, { timeout: 3000, label: 'preset A resumed by Esc' });

      // 打开弹窗：运行面板显示预设名称，点击停止
      await activate(popup);
      await waitUntil(async () => {
        const cur = await popupUiState();
        return cur.actionMode === 'stop' && cur.statusState === 'running' ? cur : null;
      }, { label: 'popup shows running preset session' });
      let ui = await popupUiState();
      assert.equal(ui.liveHidden, false);
      assert.equal(ui.liveTitle, '正在循环 · 预设「预设 A」');
      await pEval(`document.getElementById('actionBtn').click(); true`);
      await waitUntil(async () => {
        const s = await getSWState();
        return s && !s.active && s.lastResult ? s : null;
      }, { timeout: 5000, label: 'preset session stopped from popup' });
      await waitUntil(async () => (await popupUiState()).actionMode === 'start', { label: 'popup idle after preset stop' });
      await sleep(100);
      ui = await popupUiState();
      assert.equal(ui.liveHidden, true);
      assert.equal(await getBadge(), '');
      assert.equal(await getTitle(), '按键连发器');
    });

    await check('弹窗内按快捷键：K 启动预设 A，J 切换预设 B，再按 J 暂停，Esc 继续；输入框内不误触发；重载后仍保留', async () => {
      // 激活普通网页作为目标标签页（弹窗内触发时由后台选取当前活动标签页）
      await activate(targetA);
      await pEval(`(() => { const b = document.getElementById('banner'); if (b && !b.hidden) document.getElementById('bannerClose').click(); if (document.activeElement) document.activeElement.blur(); return true; })()`);
      await sleep(120);
      let ui = await popupUiState();
      assert.equal(ui.presetChipCount, 2);
      assert.deepEqual(ui.presetChips.map((c) => c.hotkey.keycaps.join('')), ['K', 'J']);

      // 弹窗内按 K：启动预设 A（弹窗内监听 window keydown，这里直接派发同样的事件对象；
      // 不用 CDP Input 是为了避免 headless 下输入事件切换活动标签页，干扰后台对当前网页的选取）
      const popupKey = async (key, code, keyCode) => {
        await pEval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(code)}, keyCode: ${keyCode}, which: ${keyCode}, bubbles: true, cancelable: true })); true`);
        await sleep(80);
      };
      await popupKey('k', 'KeyK', 75);
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused && s.presetName === '预设 A' && s.count >= 2 ? s : null;
      }, { timeout: 6000, label: 'preset A started by popup K' });
      assert.equal(await pEval(`1 + 1`), 2, '弹窗内按快捷键不应关闭弹窗');
      await waitUntil(async () => (await popupUiState()).liveTitle === '正在循环 · 预设「预设 A」', {
        label: 'popup live title preset A',
      });

      // 按 J：切换到预设 B
      await popupKey('j', 'KeyJ', 74);
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused && s.presetName === '预设 B' && s.count >= 2 ? s : null;
      }, { timeout: 6000, label: 'preset B switched by popup J' });
      await waitUntil(async () => (await popupUiState()).liveTitle === '正在循环 · 预设「预设 B」', {
        label: 'popup live title preset B',
      });

      // 再按 J：暂停
      await popupKey('j', 'KeyJ', 74);
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && s.paused && s.presetName === '预设 B' ? s : null;
      }, { timeout: 3000, label: 'preset B paused by popup J' });
      await waitUntil(async () => (await popupUiState()).liveTitle === '已暂停 · 预设「预设 B」', {
        label: 'popup paused title preset B',
      });
      assert.equal(await getBadge(), 'II');

      // 按 Esc：继续
      await popupKey('Escape', 'Escape', 27);
      await waitUntil(async () => {
        const s = await getSWState();
        return s && s.active && !s.paused ? s : null;
      }, { timeout: 3000, label: 'preset B resumed by popup Esc' });

      // 停止
      await pEval(`document.getElementById('actionBtn').click(); true`);
      await waitUntil(async () => {
        const s = await getSWState();
        return s && !s.active && s.lastResult ? s : null;
      }, { timeout: 5000, label: 'preset session stopped before input test' });
      await waitUntil(async () => (await popupUiState()).actionMode === 'start', { label: 'popup idle before input test' });
      await sleep(100);

      // 保存表单输入框内按 K / J：正常输入文字，不触发预设快捷键
      await pEval(`document.getElementById('savePresetBtn').click(); true`);
      await sleep(100);
      await pEval(`(() => { const el = document.getElementById('presetNameInput'); el.focus(); el.select(); return true; })()`);
      for (const ch of ['k', 'j']) {
        const vk = ch === 'k' ? 75 : 74;
        const code = ch === 'k' ? 'KeyK' : 'KeyJ';
        await cdp.send(
          'Input.dispatchKeyEvent',
          { type: 'keyDown', key: ch, code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
          popup.sessionId
        );
        await cdp.send(
          'Input.dispatchKeyEvent',
          { type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
          popup.sessionId
        );
        await sleep(60);
      }
      await sleep(180);
      ui = await popupUiState();
      assert.equal(ui.presetNameValue, 'kj', '输入框获得焦点时快捷键应作为普通文字输入');
      let state = await getSWState();
      assert.equal(state.active, false, '输入框内按键不应启动预设');
      // Esc 关闭保存表单，回到列表
      await dispatchKey(popup.sessionId, { key: 'Escape', code: 'Escape', keyCode: 27 });
      await sleep(140);
      ui = await popupUiState();
      assert.equal(ui.presetFormHidden, true);
      assert.equal(ui.presetRowHidden, false);

      // 重载弹窗后快捷键仍保留
      await cdp.send('Page.reload', {}, popup.sessionId);
      await sleep(220);
      await waitForPopupReady();
      await sleep(120);
      ui = await popupUiState();
      assert.deepEqual(ui.presetChips.map((c) => c.hotkey.keycaps.join('')), ['K', 'J']);
      assert.match(ui.presetChips[0].title, /快捷键 K$/);
      assert.match(ui.presetChips[1].title, /快捷键 J$/);
    });

    console.log('\n[4] 深色模式与收尾检查');

    await check('深色模式渲染与空闲态截图（双按键序列）', async () => {
      await setConfig(
        [
          { preset: 'KeyX', hold: 50, gap: 200 },
          { preset: 'Digit1', hold: 80, gap: 250 },
        ],
        0
      );
      await pEval(`(() => { if (document.activeElement) document.activeElement.blur(); return true; })()`);
      await sleep(150);
      await cdp.send(
        'Emulation.setEmulatedMedia',
        { features: [{ name: 'prefers-color-scheme', value: 'dark' }] },
        popup.sessionId
      );
      await sleep(260);
      const shot = await screenshot('08-dark-idle');
      assert.ok(shot.height <= 600, `深色模式双按键序列弹窗高度应 ≤ 600px，实际 ${shot.height}px`);
      console.log(`        dark screenshot: ${path.relative(ROOT, shot.file)} (height ${shot.height} css px)`);
      await cdp.send(
        'Emulation.setEmulatedMedia',
        { features: [{ name: 'prefers-color-scheme', value: 'light' }] },
        popup.sessionId
      );
      await sleep(150);
      const state = await getSWState();
      assert.equal(state.active, false);
    });

    // 控制台与未捕获异常检查
    await check('扩展弹窗与 Service Worker 无未捕获异常', async () => {
      const exceptions = cdp.events.filter(
        (e) => e.method === 'Runtime.exceptionThrown' && (e.sessionId === popup.sessionId || e.sessionId === workerSession)
      );
      const errors = cdp.events.filter((e) => {
        if (e.method !== 'Runtime.consoleAPICalled') return false;
        const isOurs = [popup && popup.sessionId, workerSession].filter(Boolean);
        if (!isOurs.includes(e.sessionId)) return false;
        return e.params && e.params.type === 'error';
      });
      const details = [
        ...exceptions.map((e) => e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text),
        ...errors.map((e) => (e.params.args || []).map((a) => a.value || a.description).join(' ')),
      ];
      assert.deepEqual(details, []);
    });
  } finally {
    for (const r of results) {
      if (!r.ok) {
        console.log(`\nFailure detail [${r.name}]:\n${r.error && r.error.stack ? r.error.stack : r.error}`);
      }
    }
    try {
      cdp && cdp.close();
    } catch (_) {}
    try {
      chrome.kill();
    } catch (_) {}
    try {
      server.close();
    } catch (_) {}
    await sleep(400);
    stderrLog.end();
    try {
      fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    } catch (_) {
      // 测试配置目录清理失败不影响验证结果。
    }
  }

  console.log(`\nE2E summary: ${passed}/${results.length} checks passed`);
  if (passed !== results.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
