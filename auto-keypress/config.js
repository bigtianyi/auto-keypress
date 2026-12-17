/**
 * config.js — 按键序列配置的默认值、校验与展示辅助。
 * 同时供 Service Worker 与弹窗使用，不依赖 DOM 或 chrome.* API。
 *
 * 配置结构：
 *   {
 *     steps: [{ key, holdMs, gapMs }, ...], // 按顺序执行，1–12 个按键
 *     repeatCount: 0,                        // 0 表示无限循环，否则为循环轮数
 *     toggleKey,                             // 暂停 / 继续键（默认 Esc，可自定义）
 *   }
 * 每个按键拥有独立的“按住时长”和“间隔时间”：按下 key，保持 holdMs 后抬起，
 * 再等待 gapMs，然后处理下一个按键；一轮的最后一个按键间隔结束后回到第 1 个按键。
 */

import {
  getPresetKey,
  sanitizeKey,
  sanitizeToggleKey,
  getDefaultToggleKey,
  keysEqual,
  getReloadShortcut,
} from './keymap.js';

export const LIMITS = Object.freeze({
  stepCount: Object.freeze({ min: 1, max: 12 }),
  holdMs: Object.freeze({ min: 10, max: 60000 }),
  gapMs: Object.freeze({ min: 10, max: 3600000 }),
  repeatCount: Object.freeze({ min: 0, max: 1000000 }),
});

export const DEFAULT_TIMING = Object.freeze({ holdMs: 50, gapMs: 200 });

export function createStep(key, holdMs = DEFAULT_TIMING.holdMs, gapMs = DEFAULT_TIMING.gapMs) {
  return { key, holdMs, gapMs };
}

/** 每次返回全新对象，避免调用方修改共享默认值。 */
export function createDefaultConfig() {
  return {
    steps: [createStep(getPresetKey('Space'))],
    repeatCount: 0,
    toggleKey: getDefaultToggleKey(),
  };
}

/**
 * 查找序列中与暂停 / 继续键相同的步骤下标；没有冲突时返回 -1。
 * 用于在录制目标按键、套用预设等场景提前拦截冲突。
 */
export function findToggleConflict(steps, toggleKey) {
  const toggle = toggleKey ? sanitizeToggleKey(toggleKey) : getDefaultToggleKey();
  if (!toggle || !Array.isArray(steps)) return -1;
  return steps.findIndex((step) => step && keysEqual(step.key, toggle));
}

function toIntegerInRange(value, { min, max }) {
  if (typeof value === 'boolean') return null;
  const number = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isInteger(number) || number < min || number > max) return null;
  return number;
}

function isEscKey(rawKey) {
  return Boolean(
    rawKey && typeof rawKey === 'object' && (rawKey.key === 'Escape' || rawKey.code === 'Escape')
  );
}

/**
 * 把任意输入整理为步骤原始数组。
 * 兼容旧版单键结构 { key, holdMs, gapMs } → [{ key, holdMs, gapMs }]。
 */
function toRawSteps(raw) {
  if (Array.isArray(raw.steps)) return raw.steps;
  if (raw.key !== undefined) {
    return [{ key: raw.key, holdMs: raw.holdMs, gapMs: raw.gapMs }];
  }
  return null;
}

const HOLD_RANGE_TEXT = `${LIMITS.holdMs.min}–${LIMITS.holdMs.max}`;
const GAP_RANGE_TEXT = `${LIMITS.gapMs.min}–${LIMITS.gapMs.max}`;

/**
 * 严格校验（用于点击“开始循环”与 Service Worker 入口）。
 * @returns {{ok: boolean, config: object|null, errors: {steps?: object[], repeatCount?: string}}}
 */
export function validateConfig(input) {
  const errors = {};
  const raw = input && typeof input === 'object' ? input : {};
  const rawSteps = toRawSteps(raw);

  // 暂停 / 继续键：缺省（旧存档、预设）按默认 Esc 处理；显式传入无效值则报错。
  const hasToggle = raw.toggleKey !== undefined && raw.toggleKey !== null;
  const toggleKey = hasToggle ? sanitizeToggleKey(raw.toggleKey) : getDefaultToggleKey();
  if (hasToggle && !toggleKey) {
    errors.toggleKey = '暂停 / 继续键无效，请重新录制。';
  }

  const stepErrors = [];
  const steps = [];

  if (!rawSteps || rawSteps.length === 0) {
    stepErrors.push({ key: '请至少添加一个按键。' });
    errors.steps = stepErrors;
  } else if (rawSteps.length > LIMITS.stepCount.max) {
    stepErrors.push({ key: `最多支持 ${LIMITS.stepCount.max} 个按键，请删除多余的按键。` });
    errors.steps = stepErrors;
  } else {
    rawSteps.forEach((rawStep, index) => {
      const stepErr = {};
      const stepNo = index + 1;
      const step = rawStep && typeof rawStep === 'object' ? rawStep : {};

      let key = null;
      if (isEscKey(step.key)) {
        stepErr.key = `第 ${stepNo} 个按键不能是 Esc（Esc 已保留为默认暂停 / 继续键，不能作为目标按键）。`;
      } else {
        key = sanitizeKey(step.key);
        if (!key) {
          stepErr.key = `第 ${stepNo} 个按键无效，请点击它重新录制。`;
        } else if (toggleKey && keysEqual(key, toggleKey)) {
          stepErr.key = `第 ${stepNo} 个按键不能与暂停 / 继续键（${toggleKey.label}）相同，请更换其中一个。`;
        }
      }

      const holdMs = toIntegerInRange(step.holdMs, LIMITS.holdMs);
      if (holdMs === null) {
        stepErr.holdMs = `第 ${stepNo} 个按键的按住时长需为 ${HOLD_RANGE_TEXT} 之间的整数（毫秒）。`;
      }

      const gapMs = toIntegerInRange(step.gapMs, LIMITS.gapMs);
      if (gapMs === null) {
        stepErr.gapMs = `第 ${stepNo} 个按键的间隔时间需为 ${GAP_RANGE_TEXT} 之间的整数（毫秒）。`;
      }

      stepErrors.push(stepErr);
      steps.push({ key, holdMs, gapMs });
    });
    if (stepErrors.some((err) => Object.keys(err).length > 0)) {
      errors.steps = stepErrors;
    }
  }

  const repeatCount = toIntegerInRange(raw.repeatCount, LIMITS.repeatCount);
  if (repeatCount === null) {
    errors.repeatCount = `循环次数需为 ${LIMITS.repeatCount.min}–${LIMITS.repeatCount.max} 之间的整数（0 表示无限）。`;
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, config: null, errors };
  }

  return {
    ok: true,
    config: { steps, repeatCount, toggleKey },
    errors: {},
  };
}

/** 取校验结果中的第一条错误文案，用于提示条与后台错误返回。 */
export function firstValidationError(errors) {
  if (!errors || typeof errors !== 'object') return null;
  if (Array.isArray(errors.steps)) {
    for (const stepErr of errors.steps) {
      if (!stepErr) continue;
      if (stepErr.key) return stepErr.key;
      if (stepErr.holdMs) return stepErr.holdMs;
      if (stepErr.gapMs) return stepErr.gapMs;
    }
  }
  if (errors.toggleKey) return errors.toggleKey;
  if (errors.repeatCount) return errors.repeatCount;
  return null;
}

/** 宽松清洗（用于读取本地存储）：任何异常字段都回退到默认值，并兼容旧版单键存档。 */
export function sanitizeConfig(raw) {
  const fallback = createDefaultConfig();
  if (!raw || typeof raw !== 'object') return fallback;

  const rawSteps = toRawSteps(raw);
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return {
      steps: fallback.steps,
      repeatCount: toIntegerInRange(raw.repeatCount, LIMITS.repeatCount) ?? 0,
      toggleKey: sanitizeToggleKey(raw.toggleKey) || getDefaultToggleKey(),
    };
  }

  const steps = rawSteps.slice(0, LIMITS.stepCount.max).map((rawStep) => {
    const step = rawStep && typeof rawStep === 'object' ? rawStep : {};
    return {
      key: isEscKey(step.key) ? getPresetKey('Space') : (sanitizeKey(step.key) || getPresetKey('Space')),
      holdMs: toIntegerInRange(step.holdMs, LIMITS.holdMs) ?? DEFAULT_TIMING.holdMs,
      gapMs: toIntegerInRange(step.gapMs, LIMITS.gapMs) ?? DEFAULT_TIMING.gapMs,
    };
  });

  return {
    steps,
    repeatCount: toIntegerInRange(raw.repeatCount, LIMITS.repeatCount) ?? 0,
    toggleKey: sanitizeToggleKey(raw.toggleKey) || getDefaultToggleKey(),
  };
}

/** 按键序列的展示文案，例如 "X → 1"。 */
export function sequenceLabel(steps) {
  const list = Array.isArray(steps) ? steps : (steps && Array.isArray(steps.steps) ? steps.steps : []);
  return list
    .map((step) => (step && step.key && step.key.label) || '?')
    .join(' → ');
}

function formatRateValue(rate) {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return null;
  if (rate >= 10) return `约 ${Math.round(rate)} 次/秒`;
  if (rate >= 1) return `约 ${rate.toFixed(1)} 次/秒`;
  return `约 ${rate.toFixed(2)} 次/秒`;
}

/** 单键速率（次/秒）：1000 / (holdMs + gapMs)。 */
export function estimateRate(holdMs, gapMs) {
  const hold = Number(holdMs);
  const gap = Number(gapMs);
  if (!Number.isFinite(hold) || !Number.isFinite(gap) || hold <= 0 || gap < 0) return null;
  const rate = 1000 / (hold + gap);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

export function formatRate(holdMs, gapMs) {
  return formatRateValue(estimateRate(holdMs, gapMs)) || '—';
}

/**
 * 单个步骤的耗时构成。F5 / Ctrl+R 等刷新快捷键由浏览器直接重载页面，
 * 没有“按住”过程，耗时只算间隔时间。
 */
function stepTiming(step) {
  const isReload = Boolean(step && getReloadShortcut(step.key));
  const gap = Number(step && step.gapMs);
  if (!Number.isFinite(gap) || gap < 0) return null;
  if (isReload) return { hold: 0, gap };
  const hold = Number(step && step.holdMs);
  if (!Number.isFinite(hold) || hold <= 0) return null;
  return { hold, gap };
}

/**
 * 整个按键序列的速率（次/秒，按键次数口径）：
 * 一轮耗时 = Σ(holdMs + gapMs)，每秒按键次数 = 按键个数 × 1000 / 一轮耗时。
 * 刷新快捷键步骤的按住时长不计入（实际不执行按住）。
 */
export function estimateSequenceRate(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  let totalMs = 0;
  for (const step of steps) {
    const timing = stepTiming(step);
    if (!timing) return null;
    totalMs += timing.hold + timing.gap;
  }
  if (totalMs <= 0) return null;
  const rate = (steps.length * 1000) / totalMs;
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

export function formatSequenceRate(steps) {
  return formatRateValue(estimateSequenceRate(steps)) || '—';
}

/** 一轮的总耗时（毫秒），用于界面提示与测试。 */
export function estimateCycleMs(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  let totalMs = 0;
  for (const step of steps) {
    const timing = stepTiming(step);
    if (!timing) return null;
    totalMs += timing.hold + timing.gap;
  }
  return totalMs > 0 ? totalMs : null;
}
