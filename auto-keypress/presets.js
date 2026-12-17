/**
 * presets.js — 已保存预设（按键序列 + 循环次数 + 可选快捷键）的纯逻辑：命名、保存 /
 * 同名更新 / 删除、存储清洗、应用克隆、“当前配置是否等于某预设”的签名比较，
 * 以及预设快捷键的冲突检查与增删。
 * 同时供弹窗与单元测试使用，不依赖 DOM 或 chrome.* API。
 *
 * 预设结构：
 *   {
 *     id: 'p_xxx',                 // 唯一 ID
 *     name: 'AB 循环',             // 展示名称（1–16 个字符，忽略大小写去重）
 *     steps: [{ key, holdMs, gapMs }, ...],
 *     repeatCount: 0,              // 0 表示无限循环
 *     hotkey: key | null,          // 启动 / 暂停该预设的快捷键（可选，不能是 Esc）
 *     createdAt: 1730000000000,
 *     updatedAt: 1730000000000,
 *   }
 *
 * 快捷键约束（保证模拟派发的按键不会误触发快捷键）：
 *  - 不能与全局暂停 / 继续键相同；
 *  - 不同预设之间不能重复；
 *  - 不能与当前序列或任意预设中的目标按键相同。
 */

import { formatSequenceRate, validateConfig } from './config.js';
import { sanitizeKey, sanitizeToggleKey, keyBindingsEqual } from './keymap.js';

export const PRESET_LIMITS = Object.freeze({
  nameMax: 16,
  countMax: 30,
});

const MAX_STORED_ID_LENGTH = 64;

/** 清理名称：去掉控制字符、合并连续空白并去掉首尾空白。 */
export function cleanPresetName(raw) {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 校验预设名称。
 * @returns {{ok: boolean, name: string, error: string|null}}
 */
export function validatePresetName(raw) {
  const name = cleanPresetName(raw);
  if (!name) {
    return { ok: false, name: '', error: '请先给预设起个名字。' };
  }
  if (Array.from(name).length > PRESET_LIMITS.nameMax) {
    return { ok: false, name, error: `预设名称最多 ${PRESET_LIMITS.nameMax} 个字符。` };
  }
  return { ok: true, name, error: null };
}

function defaultIdFactory() {
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function nameKey(name) {
  return cleanPresetName(name).toLowerCase();
}

/**
 * 把任意输入严格校验并克隆为一份全新的配置对象；无效时返回 null。
 * 预设只保存“按键序列 + 循环次数”，不包含全局的暂停 / 继续键。
 */
export function normalizePresetConfig(config) {
  if (!config || typeof config !== 'object') return null;
  const validation = validateConfig(config);
  if (!validation.ok) return null;
  return {
    steps: validation.config.steps,
    repeatCount: validation.config.repeatCount,
  };
}

/**
 * 宽松清洗单条预设（用于读取本地存储）：名称无效、按键无效（如 Esc）或时间越界的
 * 条目会被丢弃。id 可以缺失或无效（返回 null），由 sanitizePresetList 统一分配。
 * 快捷键无效（如 Esc、纯修饰键）时忽略该快捷键，不影响预设本身。
 */
export function sanitizePreset(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const nameCheck = validatePresetName(raw.name);
  if (!nameCheck.ok) return null;

  const config = normalizePresetConfig({ steps: raw.steps, repeatCount: raw.repeatCount });
  if (!config) return null;

  const id = typeof raw.id === 'string' && raw.id.trim() && raw.id.length <= MAX_STORED_ID_LENGTH
    ? raw.id.trim()
    : null;
  const createdAt = Number.isFinite(raw.createdAt) && raw.createdAt >= 0 ? raw.createdAt : 0;
  const updatedAt = Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0 ? raw.updatedAt : createdAt;
  const hotkey = raw.hotkey ? sanitizeKey(raw.hotkey) : null;

  return {
    id,
    name: nameCheck.name,
    steps: config.steps,
    repeatCount: config.repeatCount,
    hotkey,
    createdAt,
    updatedAt,
  };
}

/**
 * 清洗整个预设列表：丢弃无效条目、补齐 / 去重 id、忽略大小写去重同名（保留第一个），
 * 并限制最大数量。
 */
export function sanitizePresetList(raw) {
  if (!Array.isArray(raw)) return [];

  const out = [];
  const ids = new Set();
  const names = new Set();
  let autoIndex = 0;

  for (const item of raw) {
    const preset = sanitizePreset(item);
    if (!preset) continue;

    const nk = nameKey(preset.name);
    if (names.has(nk)) continue;

    let id = preset.id;
    while (!id || ids.has(id)) {
      autoIndex += 1;
      id = `p_auto_${autoIndex}`;
    }

    ids.add(id);
    names.add(nk);
    out.push(id === preset.id ? preset : { ...preset, id });
    if (out.length >= PRESET_LIMITS.countMax) break;
  }

  // 快捷键兜底清洗：与任意目标按键相同、或与其他预设快捷键重复时丢弃（保留先出现的）。
  const allStepKeys = [];
  for (const preset of out) {
    for (const step of preset.steps) {
      if (step && step.key) allStepKeys.push(step.key);
    }
  }
  const claimedHotkeys = [];
  for (let i = 0; i < out.length; i += 1) {
    const preset = out[i];
    if (!preset.hotkey) continue;
    const clashesStep = allStepKeys.some((key) => keyBindingsEqual(key, preset.hotkey));
    const clashesHotkey = claimedHotkeys.some((key) => keyBindingsEqual(key, preset.hotkey));
    if (clashesStep || clashesHotkey) {
      out[i] = { ...preset, hotkey: null };
    } else {
      claimedHotkeys.push(preset.hotkey);
    }
  }

  return out;
}

/** 按名称查找预设（忽略首尾空白与大小写）。 */
export function findPresetByName(list, name) {
  const target = nameKey(name);
  if (!target || !Array.isArray(list)) return null;
  return list.find((preset) => preset && typeof preset.name === 'string' && nameKey(preset.name) === target) || null;
}

/** 按 id 查找预设。 */
export function findPresetById(list, id) {
  if (!Array.isArray(list) || typeof id !== 'string' || !id) return null;
  return list.find((preset) => preset && preset.id === id) || null;
}

/** 按快捷键查找预设（按键绑定等价即可，忽略 label / text 差异）。 */
export function findPresetByHotkey(list, key) {
  if (!Array.isArray(list) || !key) return null;
  return list.find((preset) => preset && preset.hotkey && keyBindingsEqual(preset.hotkey, key)) || null;
}

/**
 * 检查某个快捷键是否与暂停 / 继续键、其他预设快捷键或目标按键冲突。
 * @returns {null | {type: 'toggle'} | {type: 'preset-hotkey', presetId: string, presetName: string}
 *   | {type: 'step', source: 'steps', index: number}
 *   | {type: 'step', source: 'preset', presetId: string, presetName: string, index: number}}
 */
export function findHotkeyConflict(list, hotkey, { excludePresetId = null, steps = [], toggleKey = null } = {}) {
  if (!hotkey || typeof hotkey !== 'object') return null;

  if (toggleKey) {
    const toggle = sanitizeToggleKey(toggleKey);
    if (toggle && keyBindingsEqual(hotkey, toggle)) return { type: 'toggle' };
  }

  const presets = Array.isArray(list) ? list : [];
  const duplicate = presets.find(
    (preset) => preset && preset.id !== excludePresetId && preset.hotkey && keyBindingsEqual(preset.hotkey, hotkey)
  );
  if (duplicate) {
    return { type: 'preset-hotkey', presetId: duplicate.id, presetName: duplicate.name };
  }

  const stepList = Array.isArray(steps) ? steps : [];
  const ownIndex = stepList.findIndex((step) => step && step.key && keyBindingsEqual(step.key, hotkey));
  if (ownIndex >= 0) return { type: 'step', source: 'steps', index: ownIndex };

  for (const preset of presets) {
    if (!preset || preset.id === excludePresetId) continue;
    const index = (preset.steps || []).findIndex((step) => step && step.key && keyBindingsEqual(step.key, hotkey));
    if (index >= 0) {
      return { type: 'step', source: 'preset', presetId: preset.id, presetName: preset.name, index };
    }
  }

  return null;
}

/** 把快捷键冲突结果格式化为面向用户的中文提示；无冲突返回 null。 */
export function describeHotkeyConflict(conflict, hotkey, { ownStepsLabel = '当前序列' } = {}) {
  if (!conflict) return null;
  const label = hotkey && hotkey.label ? hotkey.label : '该按键';
  if (conflict.type === 'toggle') {
    return `「${label}」已是暂停 / 继续键，不能同时作为预设快捷键，请换一个按键。`;
  }
  if (conflict.type === 'preset-hotkey') {
    return `「${label}」已是预设「${conflict.presetName}」的快捷键，请换一个按键。`;
  }
  if (conflict.source === 'steps') {
    return `「${label}」已是${ownStepsLabel}中的第 ${conflict.index + 1} 个按键，不能同时作为快捷键。`;
  }
  return `「${label}」已是预设「${conflict.presetName}」中的第 ${conflict.index + 1} 个按键，不能同时作为快捷键。`;
}

/**
 * 为已有预设设置或清除快捷键（rawHotkey 传 null 表示清除）。
 * 校验与暂停 / 继续键、其他预设快捷键、自身及任意预设中的目标按键是否冲突。
 * @returns {{ok: boolean, list: object[], preset?: object, error?: string}}
 */
export function setPresetHotkey(list, id, rawHotkey, { now = Date.now(), toggleKey = null } = {}) {
  const current = sanitizePresetList(list);
  const existing = findPresetById(current, id);
  if (!existing) {
    return { ok: false, list: current, error: '预设不存在，可能已被删除。' };
  }

  let hotkey = null;
  if (rawHotkey !== null && rawHotkey !== undefined) {
    hotkey = sanitizeKey(rawHotkey);
    if (!hotkey) {
      return { ok: false, list: current, error: '这个按键不能作为预设快捷键，请换一个。' };
    }
  }

  const conflict = findHotkeyConflict(current, hotkey, {
    excludePresetId: id,
    steps: existing.steps,
    toggleKey,
  });
  const error = describeHotkeyConflict(conflict, hotkey, { ownStepsLabel: `预设「${existing.name}」` });
  if (error) return { ok: false, list: current, error };

  const updated = { ...existing, hotkey, updatedAt: now };
  return {
    ok: true,
    preset: updated,
    list: current.map((preset) => (preset.id === id ? updated : preset)),
  };
}

/**
 * 保存预设：同名（忽略大小写）则更新该预设并保留原 id / createdAt；否则追加到末尾。
 * hotkey 选项：undefined 表示更新时沿用原快捷键（新预设为无）；null 表示清除；
 * 按键对象表示设置该快捷键（会校验与暂停键、其他预设快捷键及目标按键的冲突）。
 * @returns {{ok: boolean, list: object[], preset?: object, replaced?: boolean, error?: string, field?: string}}
 */
export function savePreset(
  list,
  rawName,
  config,
  { now = Date.now(), idFactory = defaultIdFactory, hotkey, toggleKey = null } = {}
) {
  const nameCheck = validatePresetName(rawName);
  if (!nameCheck.ok) {
    return { ok: false, list: Array.isArray(list) ? list : [], error: nameCheck.error, field: 'name' };
  }

  const normalized = normalizePresetConfig(config);
  if (!normalized) {
    return {
      ok: false,
      list: Array.isArray(list) ? list : [],
      error: '当前按键序列或时间设置无效，请先修正后再保存预设。',
      field: 'config',
    };
  }

  const current = sanitizePresetList(list);
  const existing = findPresetByName(current, nameCheck.name);

  let nextHotkey;
  if (hotkey === undefined) {
    nextHotkey = existing ? existing.hotkey : null;
  } else if (hotkey === null) {
    nextHotkey = null;
  } else {
    nextHotkey = sanitizeKey(hotkey);
    if (!nextHotkey) {
      return { ok: false, list: current, error: '这个按键不能作为预设快捷键，请换一个。', field: 'hotkey' };
    }
  }

  if (nextHotkey) {
    const conflict = findHotkeyConflict(current, nextHotkey, {
      excludePresetId: existing ? existing.id : null,
      steps: normalized.steps,
      toggleKey,
    });
    const conflictError = describeHotkeyConflict(conflict, nextHotkey, { ownStepsLabel: '当前序列' });
    if (conflictError) {
      return { ok: false, list: current, error: conflictError, field: 'hotkey' };
    }
  }

  if (existing) {
    const updated = {
      ...existing,
      name: nameCheck.name,
      steps: normalized.steps,
      repeatCount: normalized.repeatCount,
      hotkey: nextHotkey,
      updatedAt: now,
    };
    return {
      ok: true,
      replaced: true,
      preset: updated,
      list: current.map((preset) => (preset.id === existing.id ? updated : preset)),
    };
  }

  if (current.length >= PRESET_LIMITS.countMax) {
    return {
      ok: false,
      list: current,
      error: `最多保存 ${PRESET_LIMITS.countMax} 个预设，请先删除一个再保存。`,
    };
  }

  let id = idFactory();
  while (!id || current.some((preset) => preset.id === id)) id = idFactory();

  const preset = {
    id,
    name: nameCheck.name,
    steps: normalized.steps,
    repeatCount: normalized.repeatCount,
    hotkey: nextHotkey,
    createdAt: now,
    updatedAt: now,
  };

  return { ok: true, replaced: false, preset, list: [...current, preset] };
}

/** 删除指定 id 的预设。 */
export function removePreset(list, id) {
  const current = Array.isArray(list) ? list : [];
  const removed = findPresetById(current, id);
  if (!removed) return { list: current, removed: null };
  return { list: current.filter((preset) => preset && preset.id !== id), removed };
}

/** 从预设生成一份独立的配置对象（用于套用，修改后不会影响预设本身）。 */
export function presetConfig(preset) {
  if (!preset || typeof preset !== 'object') return null;
  return normalizePresetConfig({ steps: preset.steps, repeatCount: preset.repeatCount });
}

/** 配置签名：按键派发字段、每键时长与循环次数完全一致时签名相同。 */
export function configSignature(config) {
  const steps = Array.isArray(config && config.steps) ? config.steps : [];
  const repeat = Number.isInteger(config && config.repeatCount) ? config.repeatCount : 0;
  const stepSignatures = steps.map((step) => {
    const key = step && step.key ? step.key : {};
    const mods = key.modifiers || {};
    const keySig = [
      key.code || '',
      key.key || '',
      key.keyCode || 0,
      key.location || 0,
      mods.alt ? 1 : 0,
      mods.ctrl ? 1 : 0,
      mods.meta ? 1 : 0,
      mods.shift ? 1 : 0,
      key.text || '',
    ].join('\u0001');
    return `${keySig}\u0002${step && step.holdMs}\u0002${step && step.gapMs}`;
  });
  return `${stepSignatures.join('\u0003')}\u0004${repeat}`;
}

/** 当前配置是否与某预设完全一致；一致时返回该预设，否则返回 null。 */
export function findMatchingPreset(list, config) {
  if (!Array.isArray(list)) return null;
  const signature = configSignature(config);
  for (const preset of list) {
    const cfg = presetConfig(preset);
    if (cfg && configSignature(cfg) === signature) return preset;
  }
  return null;
}

/** 预设摘要文案：循环方式 + 估算频率，例如「无限循环 · 约 4.0 次/秒」。 */
export function describePreset(preset) {
  if (!preset || typeof preset !== 'object') return '';
  const repeat = Number(preset.repeatCount) > 0 ? `${preset.repeatCount} 轮` : '无限循环';
  return `${repeat} · ${formatSequenceRate(preset.steps)}`;
}
