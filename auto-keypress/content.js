/**
 * content.js — 运行在每个页面（含子框架）中的暂停 / 继续键哨兵。
 *
 * 只监听真实的（isTrusted）keydown 事件并通过消息通知 Service Worker：
 *  - 运行中按暂停 / 继续键：暂停循环（已按下的键会补发 keyUp）；暂停中再按：继续循环；
 *    启动阶段按：取消启动。
 *  - 暂停 / 继续键默认是 Esc，可在弹窗底部点击键帽自定义（例如 F8、Ctrl+Shift+K）；
 *    键位保存在 chrome.storage.local 的 config.toggleKey 中，本脚本读取并通过
 *    storage.onChanged 实时同步，无需刷新页面。
 *  - 只响应 isTrusted 事件，页面脚本自己 dispatchEvent 的合成按键不会触发暂停；
 *    修饰键需与设置完全一致（Shift+F8 不会触发 F8）。
 *
 * 该脚本既由 manifest 声明注入，也会在每次启动时通过 chrome.scripting 补注入，
 * 以覆盖“扩展安装前就已经打开”的标签页；重复注入由 FLAG 去重。
 * 注意：FLAG 使用带版本后缀的新名字，避免与旧版（v1.3 及之前只监听 Esc 的脚本）
 * 冲突，确保扩展更新后已打开的页面也能装上新的自定义键监听。
 */
(() => {
  try {
    const FLAG = '__autoKeypressToggleBridgeV2Installed__';
    if (window[FLAG]) return;
    window[FLAG] = true;

    const DEFAULT_TOGGLE = Object.freeze({
      code: 'Escape',
      key: 'Escape',
      modifiers: Object.freeze({ alt: false, ctrl: false, shift: false, meta: false }),
    });

    let toggleKey = DEFAULT_TOGGLE;

    function normalizeToggle(raw) {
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
      toggleKey = normalizeToggle(raw) || DEFAULT_TOGGLE;
    }

    function matches(event) {
      const mods = toggleKey.modifiers;
      if (Boolean(event.ctrlKey) !== mods.ctrl) return false;
      if (Boolean(event.altKey) !== mods.alt) return false;
      if (Boolean(event.shiftKey) !== mods.shift) return false;
      if (Boolean(event.metaKey) !== mods.meta) return false;
      if (toggleKey.code) return event.code === toggleKey.code;
      return event.key === toggleKey.key;
    }

    // 读取当前设置的暂停 / 继续键（读取失败时保持默认 Esc）。
    try {
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.get('config', (stored) => {
          void chrome.runtime.lastError;
          applyStoredConfig(stored);
        });
      }
    } catch (_) {
      // 扩展上下文已失效时保持默认 Esc。
    }

    // 弹窗修改暂停 / 继续键后实时生效，无需刷新页面。
    try {
      if (chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (areaName && areaName !== 'local') return;
          if (!changes || !changes.config) return;
          applyStoredConfig({ config: changes.config.newValue });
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
        if (!matches(event)) return;
        try {
          chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE' }, () => {
            // 读取 lastError，避免扩展重载后出现未处理的连接错误。
            void chrome.runtime.lastError;
          });
        } catch (_) {
          // 扩展上下文已失效（例如开发时重新加载扩展），静默忽略。
        }
      },
      true
    );
  } catch (_) {
    // 页面环境异常时不影响浏览。
  }
})();
