import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LIMITS,
  DEFAULT_TIMING,
  createDefaultConfig,
  validateConfig,
  sanitizeConfig,
  firstValidationError,
  sequenceLabel,
  formatRate,
  estimateRate,
  formatSequenceRate,
  estimateSequenceRate,
  estimateCycleMs,
  findToggleConflict,
} from '../auto-keypress/config.js';
import { getPresetKey, sanitizeKey, getDefaultToggleKey, sanitizeToggleKey } from '../auto-keypress/keymap.js';

const X = () => getPresetKey('KeyX');
const ONE = () => getPresetKey('Digit1');

function step(key, holdMs, gapMs) {
  return { key, holdMs, gapMs };
}

test('默认配置合法且每次返回新对象', () => {
  const a = createDefaultConfig();
  const b = createDefaultConfig();
  assert.notEqual(a, b);
  assert.notEqual(a.steps, b.steps);
  assert.equal(a.steps.length, 1);
  assert.equal(a.steps[0].key.label, 'Space');
  assert.equal(a.steps[0].holdMs, DEFAULT_TIMING.holdMs);
  assert.equal(a.steps[0].gapMs, DEFAULT_TIMING.gapMs);
  assert.equal(a.repeatCount, 0);
  assert.equal(validateConfig(a).ok, true);
});

test('默认配置速率约为 4.0 次/秒', () => {
  assert.equal(formatRate(50, 200), '约 4.0 次/秒');
  assert.equal(formatRate(10, 10), '约 50 次/秒');
  assert.equal(formatRate(1000, 1000), '约 0.50 次/秒');
  assert.equal(formatRate(NaN, 200), '—');
  assert.equal(estimateRate(50, 200), 4);
});

test('序列速率：按“按键个数 × 1000 / 一轮总耗时”估算', () => {
  const def = createDefaultConfig().steps;
  assert.equal(estimateSequenceRate(def), 4);
  assert.equal(formatSequenceRate(def), '约 4.0 次/秒');

  // X(50+200) → 1(50+200)：一轮 500ms 发 2 次 → 4 次/秒
  const pair = [step(X(), 50, 200), step(ONE(), 50, 200)];
  assert.equal(estimateSequenceRate(pair), 4);
  assert.equal(formatSequenceRate(pair), '约 4.0 次/秒');
  assert.equal(estimateCycleMs(pair), 500);

  // X(30+60) → 1(30+60)：一轮 180ms 发 2 次 → 约 11 次/秒
  const fast = [step(X(), 30, 60), step(ONE(), 30, 60)];
  assert.ok(Math.abs(estimateSequenceRate(fast) - 11.1111) < 0.001);
  assert.equal(formatSequenceRate(fast), '约 11 次/秒');

  // 不同时间：X(10+10) → 1(100+900)：一轮 1020ms 发 2 次 → 约 2.0 次/秒
  const mixed = [step(X(), 10, 10), step(ONE(), 100, 900)];
  assert.equal(formatSequenceRate(mixed), '约 2.0 次/秒');

  assert.equal(formatSequenceRate([]), '—');
  assert.equal(formatSequenceRate(null), '—');
  assert.equal(formatSequenceRate([step(X(), NaN, 100)]), '—');
  assert.equal(formatSequenceRate([step(X(), 50, -1)]), '—');
  assert.equal(estimateCycleMs([]), null);
});

test('刷新快捷键步骤不计算按住时长：F5(hold 500/gap 2000) 约 0.50 次/秒，混合序列按实际耗时', () => {
  const F5 = () => sanitizeKey({ code: 'F5', key: 'F5', keyCode: 116 });
  const single = [step(F5(), 500, 2000)];
  assert.equal(estimateCycleMs(single), 2000, '刷新步骤一轮耗时只算间隔');
  assert.equal(estimateSequenceRate(single), 0.5);
  assert.equal(formatSequenceRate(single), '约 0.50 次/秒');

  const mixed = [step(X(), 50, 200), step(F5(), 999, 800)];
  assert.equal(estimateCycleMs(mixed), 1050);
  assert.ok(Math.abs(estimateSequenceRate(mixed) - 2000 / 1050) < 1e-9);
  assert.equal(formatSequenceRate(mixed), '约 1.9 次/秒');

  // 普通按键仍然要求按住时长为正数
  assert.equal(formatSequenceRate([step(X(), 0, 200)]), '—');
});

test('校验：刷新快捷键 F5 按键本身合法，按住时长仍保留合法校验', () => {
  const F5 = () => sanitizeKey({ code: 'F5', key: 'F5', keyCode: 116 });
  const result = validateConfig({ steps: [{ key: F5(), holdMs: 10, gapMs: 2000 }], repeatCount: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.config.steps[0].key.label, 'F5');
  assert.equal(result.config.steps[0].gapMs, 2000);
});

test('validateConfig 接受 X → 1 序列并把数字字符串转成整数', () => {
  const result = validateConfig({
    steps: [
      { key: X(), holdMs: '30', gapMs: '150' },
      { key: ONE(), holdMs: 50, gapMs: '100' },
    ],
    repeatCount: '12',
  });
  assert.equal(result.ok, true);
  assert.equal(result.config.steps.length, 2);
  assert.equal(result.config.steps[0].key.label, 'X');
  assert.equal(result.config.steps[0].holdMs, 30);
  assert.equal(result.config.steps[0].gapMs, 150);
  assert.equal(result.config.steps[1].key.label, '1');
  assert.equal(result.config.steps[1].holdMs, 50);
  assert.equal(result.config.steps[1].gapMs, 100);
  assert.equal(result.config.repeatCount, 12);
  assert.deepEqual(result.errors, {});
  assert.equal(firstValidationError(result.errors), null);
});

test('validateConfig 边界值：按键个数、按住时长、间隔、循环次数的最小与最大值通过', () => {
  for (const count of [LIMITS.stepCount.min, LIMITS.stepCount.max]) {
    const steps = Array.from({ length: count }, () => step(X(), 50, 200));
    const result = validateConfig({ steps, repeatCount: 0 });
    assert.equal(result.ok, true, `steps=${count}`);
    assert.equal(result.config.steps.length, count);
  }
  for (const value of [LIMITS.holdMs.min, LIMITS.holdMs.max]) {
    const result = validateConfig({ steps: [step(X(), value, 200)], repeatCount: 0 });
    assert.equal(result.ok, true, `holdMs=${value}`);
  }
  for (const value of [LIMITS.gapMs.min, LIMITS.gapMs.max]) {
    const result = validateConfig({ steps: [step(X(), 50, value)], repeatCount: 0 });
    assert.equal(result.ok, true, `gapMs=${value}`);
  }
  for (const value of [LIMITS.repeatCount.min, LIMITS.repeatCount.max]) {
    const result = validateConfig({ steps: [step(X(), 50, 200)], repeatCount: value });
    assert.equal(result.ok, true, `repeatCount=${value}`);
  }
});

test('validateConfig 拒绝越界、非整数与空值', () => {
  for (const holdMs of [9, 60001, 50.5, '', 'abc', true, NaN]) {
    const result = validateConfig({ steps: [step(X(), holdMs, 100)], repeatCount: 0 });
    assert.equal(result.ok, false, `holdMs=${String(holdMs)}`);
    assert.match(result.errors.steps[0].holdMs, /按住时长需为 10–60000/);
  }
  for (const gapMs of [9, 3600001, NaN, '', false]) {
    const result = validateConfig({ steps: [step(X(), 50, gapMs)], repeatCount: 0 });
    assert.equal(result.ok, false, `gapMs=${String(gapMs)}`);
    assert.match(result.errors.steps[0].gapMs, /间隔时间需为 10–3600000/);
  }
  for (const repeatCount of [-1, 1000001, 1.5, '']) {
    const result = validateConfig({ steps: [step(X(), 50, 200)], repeatCount });
    assert.equal(result.ok, false, `repeatCount=${String(repeatCount)}`);
    assert.match(result.errors.repeatCount, /循环次数需为 0–1000000/);
  }
});

test('validateConfig 一次返回全部步骤与次数字段的错误', () => {
  const result = validateConfig({
    steps: [
      { key: null, holdMs: 1, gapMs: 0 },
      { key: X(), holdMs: 50, gapMs: 200 },
      { key: ONE(), holdMs: 60001, gapMs: 3600001 },
    ],
    repeatCount: -5,
  });
  assert.equal(result.ok, false);
  assert.equal(result.config, null);
  assert.deepEqual(Object.keys(result.errors.steps[0]).sort(), ['gapMs', 'holdMs', 'key']);
  assert.deepEqual(result.errors.steps[1], {});
  assert.deepEqual(Object.keys(result.errors.steps[2]).sort(), ['gapMs', 'holdMs']);
  assert.ok(result.errors.repeatCount);
  const first = firstValidationError(result.errors);
  assert.match(first, /^第 1 个按键/);
  assert.match(result.errors.steps[2].holdMs, /^第 3 个按键的按住时长需为 10–60000/);
  assert.match(result.errors.steps[2].gapMs, /^第 3 个按键的间隔时间需为 10–3600000/);
});

test('Esc 不能出现在序列任意位置，并指出具体序号', () => {
  const escKey = { code: 'Escape', key: 'Escape', keyCode: 27, modifiers: {} };
  const result = validateConfig({
    steps: [step(X(), 50, 200), step(escKey, 50, 200), step(ONE(), 50, 200)],
    repeatCount: 0,
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.steps[1].key, /第 2 个按键不能是 Esc/);
  assert.deepEqual(result.errors.steps[0], {});
  assert.match(firstValidationError(result.errors), /第 2 个按键不能是 Esc/);
});

test('空序列与超过上限的序列会被拒绝', () => {
  const empty = validateConfig({ steps: [], repeatCount: 0 });
  assert.equal(empty.ok, false);
  assert.match(firstValidationError(empty.errors), /至少添加一个按键/);

  const missing = validateConfig({ repeatCount: 0 });
  assert.equal(missing.ok, false);

  const tooMany = Array.from({ length: LIMITS.stepCount.max + 1 }, () => step(X(), 50, 200));
  const over = validateConfig({ steps: tooMany, repeatCount: 0 });
  assert.equal(over.ok, false);
  assert.match(firstValidationError(over.errors), /最多支持 12 个按键/);
});

test('validateConfig 兼容旧版单键结构 { key, holdMs, gapMs }', () => {
  const result = validateConfig({
    key: getPresetKey('Enter'),
    holdMs: 30,
    gapMs: 150,
    repeatCount: 7,
  });
  assert.equal(result.ok, true);
  assert.equal(result.config.steps.length, 1);
  assert.equal(result.config.steps[0].key.label, 'Enter');
  assert.equal(result.config.steps[0].holdMs, 30);
  assert.equal(result.config.steps[0].gapMs, 150);
  assert.equal(result.config.repeatCount, 7);
});

test('sanitizeConfig 宽松清洗存储数据与旧版单键存档', () => {
  const fallback = sanitizeConfig(null);
  assert.equal(fallback.steps.length, 1);
  assert.equal(fallback.steps[0].key.label, 'Space');
  assert.equal(fallback.steps[0].holdMs, 50);

  const cleaned = sanitizeConfig({
    steps: [
      { key: { code: 'KeyW', key: 'w', keyCode: 87, modifiers: {} }, holdMs: '9999999', gapMs: 120 },
      { key: { code: 'Escape', key: 'Escape', keyCode: 27 }, holdMs: 20, gapMs: 20 },
      { key: null, holdMs: 30, gapMs: 40 },
    ],
    repeatCount: '8',
  });
  assert.equal(cleaned.steps.length, 3);
  assert.equal(cleaned.steps[0].key.label, 'W');
  assert.equal(cleaned.steps[0].holdMs, 50, '越界值回退默认');
  assert.equal(cleaned.steps[0].gapMs, 120);
  assert.equal(cleaned.steps[1].key.label, 'Space', 'Esc 存档回退为空格');
  assert.equal(cleaned.steps[1].holdMs, 20);
  assert.equal(cleaned.steps[2].key.label, 'Space', '无效按键回退为空格');
  assert.equal(cleaned.steps[2].gapMs, 40);
  assert.equal(cleaned.repeatCount, 8);

  const tooMany = sanitizeConfig({
    steps: Array.from({ length: 30 }, () => step(X(), 50, 200)),
    repeatCount: 0,
  });
  assert.equal(tooMany.steps.length, LIMITS.stepCount.max);

  // 旧版单键存档迁移为单步序列
  const legacy = sanitizeConfig({ key: { code: 'KeyW', key: 'w', keyCode: 87 }, holdMs: 30, gapMs: 150, repeatCount: 2 });
  assert.equal(legacy.steps.length, 1);
  assert.equal(legacy.steps[0].key.label, 'W');
  assert.equal(legacy.steps[0].holdMs, 30);
  assert.equal(legacy.steps[0].gapMs, 150);
  assert.equal(legacy.repeatCount, 2);
});

test('sequenceLabel 用箭头连接按键展示名', () => {
  assert.equal(sequenceLabel([step(X(), 50, 200)]), 'X');
  assert.equal(sequenceLabel([step(X(), 50, 200), step(ONE(), 50, 200)]), 'X → 1');
  assert.equal(
    sequenceLabel({ steps: [step(getPresetKey('Space'), 50, 200), step(getPresetKey('Enter'), 50, 200)] }),
    'Space → Enter'
  );
  assert.equal(sequenceLabel([]), '');
  assert.equal(sequenceLabel(null), '');
});

const F8 = () => sanitizeToggleKey({ code: 'F8', key: 'F8', keyCode: 119 });

test('默认配置的暂停 / 继续键为 Esc，且校验结果保留 toggleKey', () => {
  const def = createDefaultConfig();
  assert.equal(def.toggleKey.label, 'Esc');
  assert.equal(def.toggleKey.code, 'Escape');
  assert.notEqual(def.toggleKey, createDefaultConfig().toggleKey, '每次返回新对象');

  const result = validateConfig({ steps: [step(X(), 50, 200)], repeatCount: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.config.toggleKey.label, 'Esc', '缺少 toggleKey 时按默认 Esc 处理（兼容旧存档与预设）');

  const custom = validateConfig({ steps: [step(X(), 50, 200)], repeatCount: 0, toggleKey: F8() });
  assert.equal(custom.ok, true);
  assert.equal(custom.config.toggleKey.label, 'F8');
  assert.equal(custom.config.toggleKey.code, 'F8');
  assert.deepEqual(custom.errors, {});
});

test('目标按键不能与自定义暂停 / 继续键相同，并指出具体序号', () => {
  const result = validateConfig({
    steps: [step(X(), 50, 200), step(F8(), 50, 200), step(ONE(), 50, 200)],
    repeatCount: 0,
    toggleKey: F8(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.config, null);
  assert.deepEqual(result.errors.steps[0], {});
  assert.match(result.errors.steps[1].key, /第 2 个按键不能与暂停 \/ 继续键（F8）相同/);
  assert.deepEqual(result.errors.steps[2], {});
  assert.match(firstValidationError(result.errors), /第 2 个按键不能与暂停 \/ 继续键（F8）相同/);

  // 把 Esc 设为暂停键时，Esc 仍不能作为目标按键（由 sanitizeKey 拒绝）
  const escAsTarget = validateConfig({
    steps: [step({ code: 'Escape', key: 'Escape', keyCode: 27 }, 50, 200)],
    repeatCount: 0,
    toggleKey: getDefaultToggleKey(),
  });
  assert.equal(escAsTarget.ok, false);
  assert.match(escAsTarget.errors.steps[0].key, /第 1 个按键不能是 Esc/);
});

test('无效的暂停 / 继续键会被拒绝并给出提示', () => {
  for (const badToggle of [
    { code: 'ShiftLeft', key: 'Shift', keyCode: 16 },
    { code: 'F8', key: '', keyCode: 119 },
    { code: '', key: '' },
    'F8',
  ]) {
    const result = validateConfig({
      steps: [step(X(), 50, 200)],
      repeatCount: 0,
      toggleKey: badToggle,
    });
    assert.equal(result.ok, false, JSON.stringify(badToggle));
    assert.match(result.errors.toggleKey, /暂停 \/ 继续键无效/);
    assert.match(firstValidationError(result.errors), /暂停 \/ 继续键无效/);
  }
});

test('findToggleConflict 查找与暂停 / 继续键相同的步骤', () => {
  const steps = [step(X(), 50, 200), step(F8(), 50, 200)];
  assert.equal(findToggleConflict(steps, F8()), 1);
  assert.equal(findToggleConflict(steps, getDefaultToggleKey()), -1);
  assert.equal(findToggleConflict(steps, null), -1, '未传时按默认 Esc 比较');
  assert.equal(findToggleConflict(null, F8()), -1);

  const escStep = [{ key: getDefaultToggleKey(), holdMs: 50, gapMs: 200 }];
  assert.equal(findToggleConflict(escStep, getDefaultToggleKey()), 0);
});

test('sanitizeConfig 清洗并保留自定义暂停 / 继续键，无效时回退默认 Esc', () => {
  const legacy = sanitizeConfig({ steps: [step(X(), 50, 200)], repeatCount: 0 });
  assert.equal(legacy.toggleKey.label, 'Esc');

  const custom = sanitizeConfig({
    steps: [step(X(), 50, 200)],
    repeatCount: 0,
    toggleKey: { code: 'F8', key: 'F8', keyCode: 119, modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
  });
  assert.equal(custom.toggleKey.label, 'F8');
  assert.equal(custom.toggleKey.code, 'F8');

  const invalid = sanitizeConfig({
    steps: [step(X(), 50, 200)],
    repeatCount: 0,
    toggleKey: { code: 'ShiftLeft', key: 'Shift', keyCode: 16 },
  });
  assert.equal(invalid.toggleKey.label, 'Esc');

  const emptySteps = sanitizeConfig({ steps: [], toggleKey: F8() });
  assert.equal(emptySteps.steps.length, 1);
  assert.equal(emptySteps.toggleKey.label, 'F8', '空序列回退默认步骤时仍保留合法暂停键');

  const fallback = sanitizeConfig(null);
  assert.equal(fallback.toggleKey.label, 'Esc');
});
