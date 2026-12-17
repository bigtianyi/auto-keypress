/**
 * content.js — 运行在每个页面（含子框架）中的快捷键哨兵。
 *
 * 只监听真实的（isTrusted）keydown 事件并通过消息通知 Service Worker：
 *  - 暂停 / 继续键（默认 Esc，可在弹窗底部自定义，如 F8、Ctrl+Shift+K）：
 *    运行中按暂停（已按下的键会补发 keyUp）；暂停中再按继续；启动阶段按取消启动。
 *    键位保存在 chrome.storage.local 的 config.toggleKey 中，本脚本读取并通过
 *    storage.onChanged 实时同步，无需刷新页面。
 *  - 预设快捷键（每个预设可单独设置，如 K、J）：
 *    按下后发送 PRESET_HOTKEY（携带 presetId），由后台决定启动该预设 / 暂停 / 继续 / 切换。
 *    预设列表保存在 chrome.storage.local 的 presets 中，通过 storage.onChanged 实时同步。
 *    命中时调用 preventDefault + stopImmediatePropagation，快捷键不会输入到网页或触发页面自身行为；
 *    若后台返回错误（例如预设配置已与暂停键冲突），会在页面右下角显示一条短暂提示。
 *  - 只响应 isTrusted 事件，页面脚本自己 dispatchEvent 的合成按键不会触发；
 *    修饰键需与设置完全一致（Shift+F8 不会触发 F8，Shift+K 不会触发 K）。
 *
 * 该脚本既由 manifest 声明注入，也会在每次启动时通过 chrome.scripting 补注入，
 * 以覆盖“扩展安装前就已经打开”的标签页；重复注入由 FLAG 去重。
 * 注意：FLAG 使用带版本后缀的新名字，避免与旧版脚本冲突，确保扩展更新后已打开的页面
 * 也能装上新的快捷键监听。
 */
(() => {
  try {
    const FLAG = '__autoKeypressToggleBridgeV3Installed__';
    if (window[FLAG]) return;
    window[FLAG] = true;

    const DEFAULT_TOGGLE = Object.freeze({
      code: 'Escape',
      key: 'Escape',
      modifiers: Object.freeze({ alt: false, ctrl: false, shift: false, meta: false }),
    });

    let toggleKey = DEFAULT_TOGGLE;
    /** @type {{ presetId: string, key: object }[]} */
    let presetHotkeys = [];

    function normalizeKey(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const key = typeof raw.key === 'string' ? raw.key : '';
      const code = typeof raw.code === 'string' ? raw.code : '';
      if (!key && !code) return null;
      const mods = raw.modifiers && typeof raw.modifiers === 'object' ? raw.modifiers : {};
      return {
        key,
        code,
        modifiers: {
          alt: Boolean(mods.alt),
          ctrl: Boolean(mods.ctrl),
          shift: Boolean(mods.shift),
          meta: Boolean(mods.meta),
        },
      };
    }

    function applyStoredConfig(stored) {
      const raw = stored && stored.config ? stored.config.toggleKey : null;
      toggleKey = normalizeKey(raw) || DEFAULT_TOGGLE;
    }

    function applyStoredPresets(raw) {
      const list = Array.isArray(raw) ? raw : [];
      const next = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const presetId = typeof item.id === 'string' ? item.id : '';
        const key = normalizeKey(item.hotkey);
        if (!presetId || !key) continue;
        next.push({ presetId, key });
      }
      presetHotkeys = next;
    }

    function matches(binding, event) {
      if (!binding) return false;
      const mods = binding.modifiers;
      if (Boolean(event.ctrlKey) !== mods.ctrl) return false;
      if (Boolean(event.altKey) !== mods.alt) return false;
      if (Boolean(event.shiftKey) !== mods.shift) return false;
      if (Boolean(event.metaKey) !== mods.meta) return false;
      if (binding.code) return event.code === binding.code;
      return event.key === binding.key;
    }

    function findPresetHotkey(event) {
      for (const item of presetHotkeys) {
        if (matches(item.key, event)) return item;
      }
      return null;
    }

    function sendMessage(message, onResponse) {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          // 读取 lastError，避免扩展重载后出现未处理的连接错误。
          const lastError = chrome.runtime.lastError;
          if (lastError) return;
          if (typeof onResponse === 'function') onResponse(response);
        });
      } catch (_) {
        // 扩展上下文已失效（例如开发时重新加载扩展），静默忽略。
      }
    }

    /* ----------------------------- 错误提示条 ----------------------------- */

    let toastEl = null;
    let toastTimer = null;

    function showToast(text) {
      if (!text || typeof document === 'undefined') return;
      try {
        const host = document.body || document.documentElement;
        if (!host) return;
        if (!toastEl) {
          toastEl = document.createElement('div');
          toastEl.setAttribute('data-akp-toast', '');
          toastEl.setAttribute('role', 'status');
          toastEl.style.cssText = [
            'position:fixed',
            'right:16px',
            'bottom:16px',
            'z-index:2147483647',
            'max-width:320px',
            'padding:8px 12px',
            'border-radius:8px',
            'background:rgba(17,24,39,0.94)',
            'color:#ffffff',
            'font:500 12px/1.5 "Segoe UI","Microsoft YaHei",system-ui,sans-serif',
            'box-shadow:0 8px 24px rgba(0,0,0,0.24)',
            'pointer-events:none',
            'opacity:0',
            'transition:opacity 0.18s ease',
          ].join(';');
          host.appendChild(toastEl);
        }
        toastEl.textContent = text;
        toastEl.style.opacity = '1';
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
          toastTimer = null;
          if (toastEl) toastEl.style.opacity = '0';
        }, 3200);
      } catch (_) {
        // 页面环境异常时忽略提示失败。
      }
    }

    // 读取当前设置的暂停 / 继续键与预设快捷键（读取失败时保持默认 Esc、无预设快捷键）。
    try {
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(['config', 'presets'], (stored) => {
          void chrome.runtime.lastError;
          applyStoredConfig(stored);
          applyStoredPresets(stored && stored.presets);
        });
      }
    } catch (_) {
      // 扩展上下文已失效时保持默认 Esc。
    }

    // 弹窗修改暂停 / 继续键或预设快捷键后实时生效，无需刷新页面。
    try {
      if (chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (areaName && areaName !== 'local') return;
          if (!changes) return;
          if (changes.config) applyStoredConfig({ config: changes.config.newValue });
          if (changes.presets) applyStoredPresets(changes.presets.newValue);
        });
      }
    } catch (_) {
      // 无法监听存储变化时保持当前键位。
    }

    window.addEventListener(
      'keydown',
      (event) => {
        if (event.repeat) return;
        if (!event.isTrusted) return;

        // 暂停 / 继续键优先：运行中暂停、暂停中继续。
        if (matches(toggleKey, event)) {
          sendMessage({ type: 'TOGGLE_PAUSE' });
          return;
        }

        const hotkey = findPresetHotkey(event);
        if (!hotkey) return;

        // 预设快捷键：拦截按键，避免输入到网页或触发页面自身逻辑。
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
        else if (typeof event.stopPropagation === 'function') event.stopPropagation();

        sendMessage({ type: 'PRESET_HOTKEY', presetId: hotkey.presetId }, (response) => {
          if (response && response.ok === false && response.error) showToast(response.error);
        });
      },
      true
    );
  } catch (_) {
    // 页面环境异常时不影响浏览。
  }
})();
