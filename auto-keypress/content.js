/**
 * content.js — 运行在每个页面（含子框架）中的 Esc 暂停/继续哨兵。
 *
 * 只监听真实的（isTrusted）keydown 事件并通过消息通知 Service Worker：
 *  - 运行中按 Esc：暂停循环（已按下的键会补发 keyUp）；暂停中再按 Esc：继续循环；
 *    启动阶段按 Esc：取消启动。
 *  - 目标按键不允许设为 Esc，因此不会把扩展派发的模拟按键误判为暂停信号；
 *  - 页面脚本自己 dispatchEvent 的合成 Esc 不会触发暂停，避免误操作。
 *
 * 该脚本既由 manifest 声明注入，也会在每次启动时通过 chrome.scripting 补注入，
 * 以覆盖“扩展安装前就已经打开”的标签页；重复注入由 FLAG 去重。
 */
(() => {
  try {
    const FLAG = '__autoKeypressEscBridgeInstalled__';
    if (window[FLAG]) return;
    window[FLAG] = true;

    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || event.repeat) return;
        if (!event.isTrusted) return;
        try {
          chrome.runtime.sendMessage({ type: 'ESC_TOGGLE' }, () => {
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
