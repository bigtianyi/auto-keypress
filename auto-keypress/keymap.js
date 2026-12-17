/**
 * keymap.js — 目标按键的规范化、展示，以及转换为 Chrome DevTools Protocol
 * (Input.dispatchKeyEvent) 所需的按下 / 抬起事件。
 *
 * 该模块同时被 Service Worker 与弹窗以 ES Module 方式引入，不依赖 DOM 或 chrome.* API。
 */

export const MODIFIER_BITS = Object.freeze({ alt: 1, ctrl: 2, meta: 4, shift: 8 });

/** 纯修饰键 / 锁定键：不能单独作为连发目标。 */
const NON_TARGET_KEYS = new Set([
  'Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'OS', 'Fn',
  'CapsLock', 'NumLock', 'ScrollLock', 'Unidentified', 'Dead', 'Process',
]);

/** 常见 e.code → Windows 虚拟键码，用于少数拿不到 event.keyCode 的场景。 */
const CODE_TO_VK = (() => {
  const map = {
    Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13,
    ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
    AltLeft: 18, AltRight: 18, Pause: 19, CapsLock: 20, Escape: 27,
    Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    PrintScreen: 44, Insert: 45, Delete: 46,
    MetaLeft: 91, MetaRight: 92, ContextMenu: 93,
    NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109,
    NumpadDecimal: 110, NumpadDivide: 111,
    NumLock: 144, ScrollLock: 145,
    Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190,
    Slash: 191, Backquote: 192, BracketLeft: 219, Backslash: 220,
    BracketRight: 221, Quote: 222,
    MediaPlayPause: 179, MediaStop: 178, MediaTrackNext: 176, MediaTrackPrevious: 177,
    AudioVolumeMute: 173, AudioVolumeDown: 174, AudioVolumeUp: 175,
  };
  for (let i = 0; i <= 9; i += 1) {
    map[`Digit${i}`] = 48 + i;
    map[`Numpad${i}`] = 96 + i;
  }
  for (let i = 0; i < 26; i += 1) {
    map[`Key${String.fromCharCode(65 + i)}`] = 65 + i;
  }
  for (let i = 1; i <= 24; i += 1) {
    map[`F${i}`] = 111 + i;
  }
  return map;
})();

const KEY_DISPLAY_NAMES = Object.freeze({
  ' ': 'Space',
  Spacebar: 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Escape: 'Esc',
  Control: 'Ctrl',
  Meta: 'Win',
  OS: 'Win',
  AltGraph: 'AltGr',
  PrintScreen: 'PrtSc',
  ContextMenu: 'Menu',
  NumpadMultiply: 'Num*',
  NumpadAdd: 'Num+',
  NumpadSubtract: 'Num-',
  NumpadDecimal: 'Num.',
  NumpadDivide: 'Num/',
  NumpadEnter: 'NumEnter',
});

const MODIFIER_ORDER = [
  ['ctrl', 'Ctrl'],
  ['alt', 'Alt'],
  ['shift', 'Shift'],
  ['meta', 'Win'],
];

export function emptyModifiers() {
  return { alt: false, ctrl: false, meta: false, shift: false };
}

export function isModifierOnlyKey(key) {
  return NON_TARGET_KEYS.has(key);
}

export function toModifierMask(modifiers = {}) {
  return (
    (modifiers.alt ? MODIFIER_BITS.alt : 0) |
    (modifiers.ctrl ? MODIFIER_BITS.ctrl : 0) |
    (modifiers.meta ? MODIFIER_BITS.meta : 0) |
    (modifiers.shift ? MODIFIER_BITS.shift : 0)
  );
}

function displayKeyName(key) {
  if (Object.prototype.hasOwnProperty.call(KEY_DISPLAY_NAMES, key)) {
    return KEY_DISPLAY_NAMES[key];
  }
  // 单字符按键统一显示为大写字母（a → A、; → ;、1 → 1）
  const chars = Array.from(key);
  if (chars.length === 1) return key.toUpperCase();
  return key;
}

export function formatKeyLabel(key, modifiers = {}) {
  const parts = [];
  for (const [flag, name] of MODIFIER_ORDER) {
    if (modifiers[flag]) parts.push(name);
  }
  parts.push(displayKeyName(key));
  return parts.join(' + ');
}

/** 默认的暂停 / 继续键（Esc）。 */
const DEFAULT_TOGGLE_KEY_RAW = Object.freeze({
  code: 'Escape',
  key: 'Escape',
  keyCode: 27,
  location: 0,
  modifiers: Object.freeze({ alt: false, ctrl: false, meta: false, shift: false }),
});

/**
 * 把任意来源的按键对象清洗为可安全持久化、可派发的结构。
 * @param {object} raw 原始按键对象。
 * @param {{ allowEscape?: boolean }} options allowEscape=true 时允许 Esc（用于暂停 / 继续键）。
 * 无效（缺少 key/code/keyCode、纯修饰键等）时返回 null。
 */
function sanitizeKeyInternal(raw, { allowEscape = false } = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const key = typeof raw.key === 'string' ? raw.key : '';
  const code = typeof raw.code === 'string' ? raw.code.trim() : '';
  if (!key || !code || key.length > 32 || code.length > 40) return null;
  if (!allowEscape && (key === 'Escape' || code === 'Escape')) return null;
  if (NON_TARGET_KEYS.has(key)) return null;

  const modsRaw = raw.modifiers && typeof raw.modifiers === 'object' ? raw.modifiers : {};
  const modifiers = {
    alt: Boolean(modsRaw.alt),
    ctrl: Boolean(modsRaw.ctrl),
    meta: Boolean(modsRaw.meta),
    shift: Boolean(modsRaw.shift),
  };

  const keyCode = Number.isInteger(raw.keyCode) && raw.keyCode > 0 && raw.keyCode <= 255
    ? raw.keyCode
    : (CODE_TO_VK[code] || 0);
  if (!keyCode) return null;

  const location = Number.isInteger(raw.location) && raw.location >= 0 && raw.location <= 3
    ? raw.location
    : 0;

  // 只有不带 Ctrl / Alt / Win 时才产生可打印文本；Enter 对应回车字符。
  let text = '';
  if (!modifiers.ctrl && !modifiers.alt && !modifiers.meta) {
    if (key === 'Enter') {
      text = '\r';
    } else {
      const chars = Array.from(key);
      if (chars.length === 1) text = key;
    }
  }

  return {
    label: formatKeyLabel(key, modifiers),
    code,
    key,
    keyCode,
    location,
    modifiers,
    text,
  };
}

/**
 * 目标按键清洗：Esc 被保留为默认的暂停 / 继续键，不能作为序列中的目标按键。
 * 需要允许 Esc 时使用 sanitizeToggleKey。
 */
export function sanitizeKey(raw) {
  return sanitizeKeyInternal(raw, { allowEscape: false });
}

/** 暂停 / 继续键清洗：允许 Esc，同样拒绝纯修饰键与锁定键。 */
export function sanitizeToggleKey(raw) {
  return sanitizeKeyInternal(raw, { allowEscape: true });
}

/** 返回默认暂停 / 继续键（Esc）的独立副本。 */
export function getDefaultToggleKey() {
  return sanitizeToggleKey(DEFAULT_TOGGLE_KEY_RAW);
}

/**
 * 判断真实键盘事件是否与某个按键配置匹配（用于暂停 / 继续键与录制）。
 * 修饰键必须完全一致（例如 Shift+F8 不会触发 F8）；主键优先按 code 比较，
 * 这样不受键盘布局与 Shift 改变字符的影响。
 */
export function keyMatchesEvent(key, event) {
  if (!key || typeof key !== 'object' || !event || typeof event !== 'object') return false;
  const mods = key.modifiers || {};
  if (Boolean(event.ctrlKey) !== Boolean(mods.ctrl)) return false;
  if (Boolean(event.altKey) !== Boolean(mods.alt)) return false;
  if (Boolean(event.shiftKey) !== Boolean(mods.shift)) return false;
  if (Boolean(event.metaKey) !== Boolean(mods.meta)) return false;
  if (key.code) return event.code === key.code;
  return event.key === key.key;
}

/** 从弹窗录制到的真实键盘事件构造按键配置；不支持 / Esc 时返回 null。 */
export function keyFromKeyboardEvent(event) {
  if (!event || typeof event.key !== 'string') return null;

  const modifiers = {
    alt: Boolean(event.altKey),
    ctrl: Boolean(event.ctrlKey),
    meta: Boolean(event.metaKey),
    shift: Boolean(event.shiftKey),
  };

  let code = typeof event.code === 'string' && event.code ? event.code : '';
  if (!code) {
    const chars = Array.from(event.key);
    if (chars.length === 1 && /[a-z]/i.test(event.key)) code = `Key${event.key.toUpperCase()}`;
    else if (chars.length === 1 && /[0-9]/.test(event.key)) code = `Digit${event.key}`;
    else if (event.key === ' ') code = 'Space';
    else code = event.key;
  }

  const keyCode = event.keyCode || CODE_TO_VK[code] || 0;
  return sanitizeKey({
    code,
    key: event.key,
    keyCode,
    location: event.location || 0,
    modifiers,
  });
}

/* ------------------------------ 快捷按键 ------------------------------ */

function preset(label, code, key, keyCode, text = '') {
  const raw = {
    code,
    key,
    keyCode,
    location: 0,
    modifiers: emptyModifiers(),
  };
  const clean = sanitizeKey(raw);
  if (!clean) throw new Error(`Invalid preset: ${code}`);
  return clean;
}

const PRESET_DEFS = [
  { id: 'Space', chip: '空格', key: preset('Space', 'Space', ' ', 32) },
  { id: 'Enter', chip: '回车', key: preset('Enter', 'Enter', 'Enter', 13) },
  { id: 'KeyX', chip: 'X', key: preset('X', 'KeyX', 'x', 88) },
  { id: 'Digit1', chip: '1', key: preset('1', 'Digit1', '1', 49) },
  { id: 'KeyA', chip: 'A', key: preset('A', 'KeyA', 'a', 65) },
  { id: 'ArrowDown', chip: '↓', key: preset('↓', 'ArrowDown', 'ArrowDown', 40) },
];

export const PRESET_LIST = Object.freeze(
  PRESET_DEFS.map(({ id, chip, key }) => Object.freeze({ id, chip, key: Object.freeze(key) }))
);

export function getPresetKey(id) {
  const def = PRESET_DEFS.find((item) => item.id === id);
  return def ? sanitizeKey(def.key) : null;
}

/** 判断两个按键在派发层面是否等价（忽略显示名）。 */
export function keysEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.code === b.code &&
    a.key === b.key &&
    a.keyCode === b.keyCode &&
    a.location === b.location &&
    toModifierMask(a.modifiers) === toModifierMask(b.modifiers) &&
    a.text === b.text
  );
}

/**
 * 判断两个按键在“作为快捷键 / 触发键”层面是否等价：
 * 只比较修饰键与主键（优先 code，其次 key），忽略 text、label 等展示字段。
 * 用于预设快捷键查重、与暂停 / 继续键和序列目标按键的冲突判断。
 */
export function keyBindingsEqual(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (toModifierMask(a.modifiers) !== toModifierMask(b.modifiers)) return false;
  const aCode = typeof a.code === 'string' ? a.code : '';
  const bCode = typeof b.code === 'string' ? b.code : '';
  if (aCode && bCode) return aCode === bCode;
  return (typeof a.key === 'string' ? a.key : '') === (typeof b.key === 'string' ? b.key : '');
}

/**
 * 识别浏览器级“刷新页面”快捷键：F5 / Shift+F5 / Ctrl+F5 / Ctrl+R / Ctrl+Shift+R / Meta+R。
 *
 * 为什么需要单独识别：CDP 的 Input.dispatchKeyEvent 只能把按键事件送到网页渲染进程，
 * F5、Ctrl+R 这类刷新属于浏览器 UI 层的加速键，不经过网页的默认行为，普通按键派发
 * 只会让页面收到 keydown/keyup，并不会稳定触发刷新。因此这些快捷键在后台改由
 * Page.reload 执行，保证每一次都真正重载页面。
 *
 * @returns {{type: 'reload', ignoreCache: boolean} | null}
 */
export function getReloadShortcut(rawKey) {
  const key = sanitizeKey(rawKey);
  if (!key) return null;
  const { ctrl, alt, meta, shift } = key.modifiers;
  if (alt) return null;

  const isF5 = key.code === 'F5' || key.key === 'F5';
  if (isF5) {
    if (meta) return null;
    // 与 Chrome 一致：F5 普通刷新；Shift+F5、Ctrl+F5 忽略缓存强制刷新。
    return { type: 'reload', ignoreCache: Boolean(shift || ctrl) };
  }

  const isR = key.code === 'KeyR' || String(key.key).toLowerCase() === 'r';
  if (isR && (ctrl || meta)) {
    return { type: 'reload', ignoreCache: Boolean(shift) };
  }
  return null;
}

/**
 * 生成 CDP Input.dispatchKeyEvent 的按下 / 抬起参数。
 * 可打印字符使用 keyDown + text（浏览器会进一步生成 char 事件）；
 * 其余按键（方向键、Tab、F 键等）使用 rawKeyDown。
 */
export function buildDispatchEvents(rawKey) {
  const key = sanitizeKey(rawKey);
  if (!key) throw new Error('无效的目标按键');

  const modifiers = toModifierMask(key.modifiers);
  const common = {
    modifiers,
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    nativeVirtualKeyCode: key.keyCode,
    location: key.location,
    isKeypad: key.location === 3,
  };

  const keyDown = {
    type: key.text ? 'keyDown' : 'rawKeyDown',
    ...common,
    autoRepeat: false,
  };
  if (key.text) {
    keyDown.text = key.text;
    keyDown.unmodifiedText = key.text;
  }

  const keyUp = {
    type: 'keyUp',
    ...common,
  };

  return { keyDown, keyUp };
}
