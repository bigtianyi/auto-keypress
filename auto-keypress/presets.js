/**
 * presets.js — 已保存预设（按键序列 + 循环次数）的纯逻辑：命名、保存 / 同名更新 /
 * 删除、存储清洗、应用克隆与“当前配置是否等于某预设”的签名比较。
 * 同时供弹窗与单元测试使用，不依赖 DOM 或 chrome.* API。
 *
 * 预设结构：
 *   {
 *     id: 'p_xxx',                 // 唯一 ID
 *     name: 'AB 循环',             // 展示名称（1–16 个字符，忽略大小写去重）
 *     steps: [{ key, holdMs, gapMs }, ...],
 *     repeatCount: 0,              // 0 表示无限循环
 *     createdAt: 1730000000000,
 *     updatedAt: 1730000000000,
 *   }
 */

import { formatSequenceRate, validateConfig } from './config.js';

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

  return {
    id,
    name: nameCheck.name,
    steps: config.steps,
    repeatCount: config.repeatCount,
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

/**
 * 保存预设：同名（忽略大小写）则更新该预设并保留原 id / createdAt；否则追加到末尾。
 * @returns {{ok: boolean, list: object[], preset?: object, replaced?: boolean, error?: string}}
 */
export function savePreset(list, rawName, config, { now = Date.now(), idFactory = defaultIdFactory } = {}) {
  const nameCheck = validatePresetName(rawName);
  if (!nameCheck.ok) {
    return { ok: false, list: Array.isArray(list) ? list : [], error: nameCheck.error };
  }

  const normalized = normalizePresetConfig(config);
  if (!normalized) {
    return {
      ok: false,
      list: Array.isArray(list) ? list : [],
      error: '当前按键序列或时间设置无效，请先修正后再保存预设。',
    };
  }

  const current = sanitizePresetList(list);
  const existing = findPresetByName(current, nameCheck.name);

  if (existing) {
    const updated = {
      ...existing,
      name: nameCheck.name,
      steps: normalized.steps,
      repeatCount: normalized.repeatCount,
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
