import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PRESET_LIMITS,
  cleanPresetName,
  validatePresetName,
  normalizePresetConfig,
  sanitizePreset,
  sanitizePresetList,
  findPresetByName,
  findPresetById,
  findPresetByHotkey,
  findHotkeyConflict,
  describeHotkeyConflict,
  savePreset,
  setPresetHotkey,
  removePreset,
  presetConfig,
  configSignature,
  findMatchingPreset,
  describePreset,
} from '../auto-keypress/presets.js';
import { getPresetKey, sanitizeKey, sanitizeToggleKey, getDefaultToggleKey } from '../auto-keypress/keymap.js';
import { validateConfig } from '../auto-keypress/config.js';

const A = () => getPresetKey('KeyA');
const X = () => getPresetKey('KeyX');
const ONE = () => getPresetKey('Digit1');
const K = () => sanitizeKey({ code: 'KeyK', key: 'k', keyCode: 75 });
const J = () => sanitizeKey({ code: 'KeyJ', key: 'j', keyCode: 74 });
const F8 = () => sanitizeKey({ code: 'F8', key: 'F8', keyCode: 119 });

function step(key, holdMs, gapMs) {
  return { key, holdMs, gapMs };
}

function abConfig(repeat = 0) {
  return {
    steps: [step(A(), 30, 60), step(X(), 40, 70)],
    repeatCount: repeat,
  };
}

function seqFactory(ids) {
  let i = 0;
  return () => ids[Math.min(i++, ids.length - 1)];
}

test('cleanPresetName：去掉首尾空白、合并连续空白并剔除控制字符', () => {
  assert.equal(cleanPresetName('  AB   循环  '), 'AB 循环');
  assert.equal(cleanPresetName('A\tB\nC'), 'A B C');
  assert.equal(cleanPresetName('a\u0000b\u001fc\u007fd'), 'a b c d');
  assert.equal(cleanPresetName('   '), '');
  assert.equal(cleanPresetName(null), '');
  assert.equal(cleanPresetName(123), '');
  assert.equal(cleanPresetName(['AB']), '');
});

test('validatePresetName：允许 1–16 个字符（按码点计数），拒绝空名与超长名', () => {
  assert.deepEqual(validatePresetName('  AB 循环 '), { ok: true, name: 'AB 循环', error: null });
  assert.equal(validatePresetName('一'.repeat(PRESET_LIMITS.nameMax)).ok, true);
  assert.equal(validatePresetName('😀'.repeat(PRESET_LIMITS.nameMax)).ok, true, 'emoji 按 1 个码点计数');

  const empty = validatePresetName('   \t ');
  assert.equal(empty.ok, false);
  assert.match(empty.error, /起个名字/);
  assert.equal(validatePresetName(undefined).ok, false);

  const tooLong = validatePresetName('一'.repeat(PRESET_LIMITS.nameMax + 1));
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /最多 16 个字符/);
  const emojiTooLong = validatePresetName('😀'.repeat(PRESET_LIMITS.nameMax + 1));
  assert.equal(emojiTooLong.ok, false);
});

test('savePreset：保存新预设，克隆并规范化配置，不修改入参', () => {
  const now = 1700000000000;
  const config = abConfig();
  const rawSteps = config.steps;
  const result = savePreset([], '  AB 循环  ', config, { now, idFactory: () => 'p_1' });

  assert.equal(result.ok, true);
  assert.equal(result.replaced, false);
  assert.equal(result.list.length, 1);
  assert.equal(result.preset.id, 'p_1');
  assert.equal(result.preset.name, 'AB 循环');
  assert.equal(result.preset.createdAt, now);
  assert.equal(result.preset.updatedAt, now);
  assert.equal(result.preset.repeatCount, 0);
  assert.equal(result.preset.steps.length, 2);
  assert.equal(result.preset.steps[0].key.label, 'A');
  assert.equal(result.preset.steps[0].holdMs, 30);
  assert.equal(result.preset.steps[1].key.label, 'X');
  assert.equal(result.preset.steps[1].gapMs, 70);
  assert.deepEqual(result.list, [result.preset]);

  // 预设中的按键 / 步骤与入参互不共享引用
  assert.notEqual(result.preset.steps, rawSteps);
  assert.notEqual(result.preset.steps[0], rawSteps[0]);
  assert.notEqual(result.preset.steps[0].key, rawSteps[0].key);
  assert.equal(result.list[0], result.preset);

  // 入参本身未被修改
  assert.deepEqual(prepareClean(config), { steps: [step(A(), 30, 60), step(X(), 40, 70)], repeatCount: 0 });
});

/** 生成一份不受入参改动影响的标准配置，便于断言。 */
function prepareClean(config) {
  return normalizePresetConfig(config);
}

test('savePreset：保留循环次数（指定轮数）并校验其合法性', () => {
  const result = savePreset(sanitizePresetList([]), 'X1 两轮', {
    steps: [step(X(), 30, 60), step(ONE(), 40, 70)],
    repeatCount: 2,
  }, { now: 5, idFactory: () => 'p_2' });
  assert.equal(result.ok, true);
  assert.equal(result.preset.repeatCount, 2);

  for (const badRepeat of [-1, 1000001, 1.5, null, true]) {
    const bad = savePreset([], '坏轮数', { steps: [step(X(), 30, 60)], repeatCount: badRepeat });
    assert.equal(bad.ok, false, `repeatCount=${JSON.stringify(badRepeat)} 应被拒绝`);
    assert.match(bad.error, /无效/);
  }
});

test('savePreset：同名（忽略大小写与多余空白）更新已有预设，保留 id 与 createdAt', () => {
  const first = savePreset([], 'AB 循环', abConfig(), { now: 100, idFactory: () => 'p_1' });
  const original = first.preset;

  const updatedConfig = {
    steps: [step(A(), 25, 55), step(X(), 45, 95)],
    repeatCount: 3,
  };
  const second = savePreset(first.list, '  ab   循环 ', updatedConfig, { now: 200, idFactory: () => 'p_other' });

  assert.equal(second.ok, true);
  assert.equal(second.replaced, true);
  assert.equal(second.list.length, 1);
  assert.equal(second.preset.id, 'p_1');
  assert.equal(second.preset.createdAt, 100);
  assert.equal(second.preset.updatedAt, 200);
  assert.equal(second.preset.name, 'ab 循环', '名称更新为本次输入（已清理空白）');
  assert.equal(second.preset.repeatCount, 3);
  assert.equal(second.preset.steps[0].holdMs, 25);
  assert.equal(second.preset.steps[1].gapMs, 95);
  assert.equal(second.list[0], second.preset);
  assert.equal(original.steps[0].holdMs, 30, '旧对象保持不变');
});

test('savePreset：最多保存 30 个预设，满额时仍可更新已有预设', () => {
  assert.equal(PRESET_LIMITS.countMax, 30);
  let list = [];
  for (let i = 1; i <= PRESET_LIMITS.countMax; i += 1) {
    const res = savePreset(list, `预设 ${i}`, { steps: [step(A(), 30, 60)], repeatCount: 0 }, {
      now: i,
      idFactory: () => `p_${i}`,
    });
    assert.equal(res.ok, true);
    list = res.list;
  }
  assert.equal(list.length, 30);

  const overflow = savePreset(list, '第 31 个', { steps: [step(A(), 30, 60)], repeatCount: 0 }, {
    now: 31,
    idFactory: () => 'p_31',
  });
  assert.equal(overflow.ok, false);
  assert.match(overflow.error, /最多保存 30 个预设/);
  assert.equal(overflow.list.length, 30);

  const updateWhenFull = savePreset(list, '预设 7', { steps: [step(X(), 10, 10)], repeatCount: 9 }, {
    now: 77,
    idFactory: () => 'p_never',
  });
  assert.equal(updateWhenFull.ok, true);
  assert.equal(updateWhenFull.replaced, true);
  assert.equal(updateWhenFull.list.length, 30);
  assert.equal(findPresetByName(updateWhenFull.list, '预设 7').repeatCount, 9);
});

test('savePreset：拒绝无效名称与无效配置（时间越界、Esc、缺少按键等）', () => {
  const base = abConfig();

  const emptyName = savePreset([], '   ', base);
  assert.equal(emptyName.ok, false);
  assert.match(emptyName.error, /起个名字/);

  const longName = savePreset([], '一'.repeat(17), base);
  assert.equal(longName.ok, false);
  assert.match(longName.error, /最多 16/);

  const invalidConfigs = [
    { steps: [step(A(), 5, 60)], repeatCount: 0 },
    { steps: [step(A(), 30, 9)], repeatCount: 0 },
    { steps: [], repeatCount: 0 },
    { steps: [step({ key: 'Escape', code: 'Escape' }, 30, 60)], repeatCount: 0 },
    { steps: [step(A(), 30, 60)], repeatCount: -1 },
  ];
  for (const cfg of invalidConfigs) {
    const res = savePreset([], '无效配置', cfg);
    assert.equal(res.ok, false, `配置 ${JSON.stringify(cfg)} 应被拒绝`);
    assert.match(res.error, /无效/);
  }

  assert.equal(savePreset([], null, base).ok, false);
  assert.equal(savePreset(undefined, 'AB', base, { idFactory: () => 'p_ok' }).ok, true, 'list 可宽松处理非数组');
});

test('savePreset：id 冲突时自动重新生成', () => {
  const first = savePreset([], '第一个', abConfig(), { idFactory: () => 'dup' });
  const factory = seqFactory(['dup', 'dup', 'fresh']);
  const second = savePreset(first.list, '第二个', abConfig(), { idFactory: factory });
  assert.equal(second.ok, true);
  assert.equal(second.preset.id, 'fresh');
  assert.deepEqual(second.list.map((p) => p.id), ['dup', 'fresh']);
});

test('removePreset：只删除匹配 id 的预设，不影响原数组', () => {
  const first = savePreset([], '第一个', abConfig(), { now: 1, idFactory: () => 'p_1' });
  const second = savePreset(first.list, '第二个', abConfig(2), { now: 2, idFactory: () => 'p_2' });
  const list = second.list;

  const res = removePreset(list, 'p_1');
  assert.equal(res.removed.id, 'p_1');
  assert.deepEqual(res.list.map((p) => p.id), ['p_2']);
  assert.equal(list.length, 2, '原数组不变');

  const missing = removePreset(list, 'nope');
  assert.equal(missing.removed, null);
  assert.equal(missing.list.length, 2);
  assert.equal(removePreset(null, 'p_1').list.length, 0);
});

test('sanitizePreset：逐字段校验，丢弃无效条目并允许 id 缺失', () => {
  const valid = {
    id: 'p_1',
    name: ' AB 循环 ',
    steps: [step(A(), 30, 60), step(X(), 40, 70)],
    repeatCount: 5,
    createdAt: 100,
    updatedAt: 200,
    extra: 'ignored',
  };
  const clean = sanitizePreset(valid);
  assert.deepEqual(Object.keys(clean).sort(), ['createdAt', 'hotkey', 'id', 'name', 'repeatCount', 'steps', 'updatedAt']);
  assert.equal(clean.hotkey, null, '旧存档没有快捷键时默认为 null');
  assert.equal(clean.name, 'AB 循环');
  assert.equal(clean.id, 'p_1');
  assert.equal(clean.createdAt, 100);
  assert.equal(clean.updatedAt, 200);
  assert.equal(clean.repeatCount, 5);
  assert.equal(clean.steps.length, 2);

  const noId = sanitizePreset({ name: '无 id', steps: [step(A(), 30, 60)], repeatCount: 0 });
  assert.equal(noId.id, null);
  assert.equal(noId.createdAt, 0);
  assert.equal(noId.updatedAt, 0);

  const badId = sanitizePreset({ id: 'x'.repeat(65), name: '坏 id', steps: [step(A(), 30, 60)], repeatCount: 0 });
  assert.equal(badId.id, null);

  const invalidEntries = [
    null,
    'AB',
    [],
    { name: '', steps: [step(A(), 30, 60)], repeatCount: 0 },
    { name: '一'.repeat(17), steps: [step(A(), 30, 60)], repeatCount: 0 },
    { name: '坏按键', steps: [], repeatCount: 0 },
    { name: '坏时间', steps: [step(A(), 5, 60)], repeatCount: 0 },
    { name: '坏轮数', steps: [step(A(), 30, 60)], repeatCount: 1000001 },
    { id: 'p_bad', name: 'Esc 目标', steps: [step({ key: 'Escape', code: 'Escape' }, 30, 60)], repeatCount: 0 },
  ];
  for (const entry of invalidEntries) {
    assert.equal(sanitizePreset(entry), null, `${JSON.stringify(entry)} 应被丢弃`);
  }
});

test('sanitizePresetList：过滤无效条目、补齐/去重 id、同名（忽略大小写）只留第一个、限制数量、深拷贝', () => {
  assert.deepEqual(sanitizePresetList(null), []);
  assert.deepEqual(sanitizePresetList({ length: 1 }), []);
  assert.deepEqual(sanitizePresetList('oops'), []);

  const raw = [
    { id: 'p_1', name: 'AB 循环', steps: [step(A(), 30, 60)], repeatCount: 0, createdAt: 1 },
    null,
    { name: '没有 id', steps: [step(X(), 30, 60)], repeatCount: 2 },
    { id: 'p_1', name: '重复 id', steps: [step(ONE(), 30, 60)], repeatCount: 0 },
    { id: 'p_2', name: 'ab 循环', steps: [step(X(), 30, 60)], repeatCount: 0 },
    { id: 'p_3', name: '坏时间', steps: [step(X(), 1, 60)], repeatCount: 0 },
    { id: 'p_4', name: ' Esc ', steps: [{ key: { key: 'Escape', code: 'Escape', keyCode: 27 } }], repeatCount: 0 },
  ];
  const clean = sanitizePresetList(raw);
  assert.deepEqual(clean.map((p) => p.name), ['AB 循环', '没有 id', '重复 id']);
  assert.equal(clean[0].id, 'p_1');
  assert.match(clean[1].id, /^p_auto_/);
  assert.notEqual(clean[2].id, 'p_1', '重复 id 应重新分配');
  assert.ok(!['p_1'].includes(clean[2].id));

  // 深拷贝：修改清洗结果不影响原始数据
  clean[0].steps[0].holdMs = 777;
  assert.equal(raw[0].steps[0].holdMs, 30);

  // 超过上限截断
  const many = Array.from({ length: PRESET_LIMITS.countMax + 5 }, (_, i) => ({
    id: `p_${i}`,
    name: `预设 ${i}`,
    steps: [step(A(), 30, 60)],
    repeatCount: 0,
  }));
  assert.equal(sanitizePresetList(many).length, PRESET_LIMITS.countMax);

  // 缺失 / 空 id 依次分配且不冲突
  const auto = sanitizePresetList([
    { name: '甲', steps: [step(A(), 30, 60)], repeatCount: 0 },
    { id: 'p_auto_1', name: '乙', steps: [step(A(), 30, 60)], repeatCount: 0 },
    { name: '丙', steps: [step(A(), 30, 60)], repeatCount: 0 },
  ]);
  assert.equal(new Set(auto.map((p) => p.id)).size, 3);
});

test('findPresetByName / findPresetById：忽略名称大小写与首尾空白，容忍异常输入', () => {
  const list = [
    { id: 'p_1', name: 'AB 循环' },
    { id: 'p_2', name: 'X1 连招' },
  ];
  assert.equal(findPresetByName(list, '  ab 循环 ').id, 'p_1');
  assert.equal(findPresetByName(list, 'x1 连招').id, 'p_2');
  assert.equal(findPresetByName(list, '不存在'), null);
  assert.equal(findPresetByName(list, '  '), null);
  assert.equal(findPresetByName(null, 'AB 循环'), null);
  assert.equal(findPresetByName([null, { name: 5 }], 'AB 循环'), null);

  assert.equal(findPresetById(list, 'p_2').name, 'X1 连招');
  assert.equal(findPresetById(list, 'p_9'), null);
  assert.equal(findPresetById(list, ''), null);
  assert.equal(findPresetById(list, null), null);
  assert.equal(findPresetById(null, 'p_1'), null);
});

test('presetConfig：返回独立配置副本，无效预设返回 null', () => {
  const saved = savePreset([], 'AB 循环', abConfig(4), { idFactory: () => 'p_1' }).preset;
  const cfg1 = presetConfig(saved);
  const cfg2 = presetConfig(saved);
  assert.notEqual(cfg1, cfg2);
  assert.notEqual(cfg1.steps, saved.steps);
  assert.notEqual(cfg1.steps[0].key, saved.steps[0].key);
  assert.equal(cfg1.repeatCount, 4);
  assert.equal(cfg1.steps[1].key.label, 'X');

  cfg1.steps[0].holdMs = 999;
  cfg1.steps[0].key.label = '被改了';
  assert.equal(saved.steps[0].holdMs, 30);
  assert.equal(saved.steps[0].key.label, 'A');
  assert.equal(presetConfig(saved).steps[0].holdMs, 30);

  assert.equal(presetConfig(null), null);
  assert.equal(presetConfig({ steps: [], repeatCount: 0 }), null);
  assert.equal(presetConfig({ steps: [step(A(), 5, 60)], repeatCount: 0 }), null);
});

test('configSignature / findMatchingPreset：完全一致才匹配，时长、轮数、修饰键任一不同都不匹配', () => {
  const saved = savePreset([], 'AB 循环', abConfig(2), { idFactory: () => 'p_ab' }).preset;
  const list = [saved];

  const same = abConfig(2);
  assert.equal(configSignature(presetConfig(saved)), configSignature(same));
  assert.equal(findMatchingPreset(list, same).id, 'p_ab');

  const diffs = [
    { ...abConfig(2), steps: [step(A(), 31, 60), step(X(), 40, 70)] },
    { ...abConfig(2), steps: [step(A(), 30, 61), step(X(), 40, 70)] },
    { ...abConfig(2), steps: [step(A(), 30, 60), step(X(), 40, 71)] },
    { ...abConfig(2), steps: [step(A(), 30, 60), step(ONE(), 40, 70)] },
    { ...abConfig(2), repeatCount: 0 },
    { ...abConfig(2), repeatCount: 3 },
  ];
  for (const cfg of diffs) {
    assert.notEqual(configSignature(cfg), configSignature(presetConfig(saved)));
    assert.equal(findMatchingPreset(list, cfg), null);
  }

  // 修饰键不同（Ctrl + A vs A）不能视为同一预设
  const ctrlA = { ...A(), label: 'Ctrl + A', modifiers: { alt: false, ctrl: true, meta: false, shift: false }, text: '' };
  const modified = { steps: [step(ctrlA, 30, 60), step(X(), 40, 70)], repeatCount: 2 };
  assert.equal(findMatchingPreset(list, modified), null);

  // 原始配置里的 key 字段顺序 / 额外字段不影响匹配
  const withExtra = {
    steps: [
      { gapMs: 60, holdMs: 30, key: { ...A(), note: 'extra' }, extra: true },
      { key: { ...X() }, holdMs: 40, gapMs: 70 },
    ],
    repeatCount: 2,
  };
  assert.equal(findMatchingPreset(list, withExtra).id, 'p_ab');

  assert.equal(findMatchingPreset(null, same), null);
  assert.equal(findMatchingPreset([], same), null);
  assert.equal(configSignature(null), configSignature({ steps: [], repeatCount: 0 }));
});

test('describePreset：显示循环方式与估算频率', () => {
  const infinite = savePreset([], 'AB 循环', abConfig(0), { idFactory: () => 'p_1' }).preset;
  // 一轮 = (30+60) + (40+70) = 200ms，2 个按键 → 10 次/秒
  assert.equal(describePreset(infinite), '无限循环 · 约 10 次/秒');

  const fixed = savePreset([], 'X1 两轮', {
    steps: [step(X(), 30, 60), step(ONE(), 30, 60)],
    repeatCount: 2,
  }, { idFactory: () => 'p_2' }).preset;
  // 一轮 = 180ms，2 个按键 → 约 11 次/秒
  assert.equal(describePreset(fixed), '2 轮 · 约 11 次/秒');

  assert.equal(describePreset(null), '');
  assert.equal(describePreset('x'), '');
});

test('预设只保存按键序列与循环次数，不保存全局暂停 / 继续键；套用时的冲突由配置校验拦截', () => {
  const F8 = { code: 'F8', key: 'F8', keyCode: 119, modifiers: { alt: false, ctrl: false, meta: false, shift: false } };
  const saved = savePreset([], 'F8 连按', {
    steps: [step(A(), 30, 60), step(F8, 40, 70)],
    repeatCount: 0,
    toggleKey: { code: 'Escape', key: 'Escape', keyCode: 27, modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
  }, { now: 1, idFactory: () => 'p_f8' });
  assert.equal(saved.ok, true);
  assert.deepEqual(Object.keys(saved.preset).sort(), ['createdAt', 'hotkey', 'id', 'name', 'repeatCount', 'steps', 'updatedAt']);
  assert.equal('toggleKey' in saved.preset, false);
  assert.equal('toggleKey' in saved.preset.steps[1], false);

  const normalized = normalizePresetConfig({
    steps: [step(A(), 30, 60), step(F8, 40, 70)],
    repeatCount: 0,
    toggleKey: { code: 'Escape', key: 'Escape', keyCode: 27 },
  });
  assert.deepEqual(Object.keys(normalized).sort(), ['repeatCount', 'steps']);

  const applied = presetConfig(saved.preset);
  assert.equal('toggleKey' in applied, false);
  assert.equal(applied.steps[1].key.label, 'F8');
  assert.equal(validateConfig({ ...applied, toggleKey: F8 }).ok, false, '当前暂停键为 F8 时套用包含 F8 的预设应被拒绝');
  assert.equal(validateConfig({ ...applied, toggleKey: { code: 'Escape', key: 'Escape', keyCode: 27 } }).ok, true);
});

test('完整流程：保存 A → B 循环为预设 → 改动当前配置 → 套用预设恢复 → 删除预设', () => {
  // 用 X → 1 组合模拟“保存一组组合、套用、删除”的完整流程
  let list = [];
  const combo = { steps: [step(X(), 30, 60), step(ONE(), 40, 70)], repeatCount: 0 };

  const saved = savePreset(list, 'X1 循环', combo, { now: 1000, idFactory: () => 'p_x1' });
  assert.equal(saved.ok, true);
  list = saved.list;

  // 用户修改了当前配置 → 不再匹配任何预设
  const changed = { steps: [step(X(), 80, 60), step(ONE(), 40, 70)], repeatCount: 0 };
  assert.equal(findMatchingPreset(list, changed), null);

  // 套用预设得到干净的原始配置
  const restored = presetConfig(findPresetByName(list, 'x1 循环'));
  assert.equal(configSignature(restored), configSignature(combo));
  assert.equal(findMatchingPreset(list, restored).name, 'X1 循环');

  // 删除后列表为空，旧匹配失效
  const removed = removePreset(list, 'p_x1');
  assert.equal(removed.removed.name, 'X1 循环');
  assert.deepEqual(removed.list, []);
  assert.equal(findMatchingPreset(removed.list, restored), null);
});

test('savePreset：保存 / 更新 / 清除预设快捷键；未指定时更新沿用原快捷键', () => {
  const noKey = savePreset([], '无快捷键', abConfig(), { now: 1, idFactory: () => 'p_0' });
  assert.equal(noKey.ok, true);
  assert.equal(noKey.preset.hotkey, null);

  const first = savePreset([], '预设 A', abConfig(), {
    now: 10,
    idFactory: () => 'p_a',
    hotkey: K(),
    toggleKey: getDefaultToggleKey(),
  });
  assert.equal(first.ok, true);
  assert.equal(first.preset.hotkey.code, 'KeyK');
  assert.equal(first.preset.hotkey.label, 'K');

  // 同名更新且不传 hotkey：沿用原快捷键
  const updated = savePreset(
    first.list,
    '预设 A',
    { steps: [step(ONE(), 30, 60)], repeatCount: 2 },
    { now: 20 }
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.replaced, true);
  assert.equal(updated.preset.hotkey.code, 'KeyK');

  // 显式传 null：清除快捷键
  const cleared = savePreset(
    updated.list,
    '预设 A',
    { steps: [step(ONE(), 30, 60)], repeatCount: 2 },
    { now: 30, hotkey: null }
  );
  assert.equal(cleared.ok, true);
  assert.equal(cleared.preset.hotkey, null);

  // 显式传新按键：替换快捷键
  const replaced = savePreset(
    cleared.list,
    '预设 A',
    { steps: [step(ONE(), 30, 60)], repeatCount: 2 },
    { now: 40, hotkey: J(), toggleKey: getDefaultToggleKey() }
  );
  assert.equal(replaced.ok, true);
  assert.equal(replaced.preset.hotkey.code, 'KeyJ');
});

test('savePreset：拒绝与暂停键、其他预设快捷键或目标按键冲突的快捷键', () => {
  const toggleF8 = sanitizeToggleKey({ code: 'F8', key: 'F8', keyCode: 119 });
  const presetA = savePreset([], '预设 A', abConfig(), { hotkey: K(), now: 1, idFactory: () => 'p_a' });
  const presetB = savePreset(presetA.list, '预设 B', { steps: [step(J(), 30, 60)], repeatCount: 0 }, {
    hotkey: null,
    now: 2,
    idFactory: () => 'p_b',
  });

  const conflictToggle = savePreset([], '用 F8', { steps: [step(X(), 30, 60)], repeatCount: 0 }, {
    hotkey: F8(),
    toggleKey: toggleF8,
  });
  assert.equal(conflictToggle.ok, false);
  assert.equal(conflictToggle.field, 'hotkey');
  assert.match(conflictToggle.error, /暂停 \/ 继续键/);

  const duplicate = savePreset(presetB.list, '预设 C', { steps: [step(ONE(), 30, 60)], repeatCount: 0 }, {
    hotkey: K(),
    toggleKey: getDefaultToggleKey(),
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.field, 'hotkey');
  assert.match(duplicate.error, /已是预设「预设 A」的快捷键/);

  const ownStep = savePreset([], '包含 K', { steps: [step(K(), 30, 60)], repeatCount: 0 }, {
    hotkey: K(),
    toggleKey: getDefaultToggleKey(),
  });
  assert.equal(ownStep.ok, false);
  assert.equal(ownStep.field, 'hotkey');
  assert.match(ownStep.error, /已是当前序列中的第 1 个按键/);

  const otherStep = savePreset(presetB.list, '用 J', { steps: [step(ONE(), 30, 60)], repeatCount: 0 }, {
    hotkey: J(),
    toggleKey: getDefaultToggleKey(),
  });
  assert.equal(otherStep.ok, false);
  assert.match(otherStep.error, /已是预设「预设 B」中的第 1 个按键/);

  // 更新自身时，原快捷键不算重复；但若新序列包含该快捷键则拒绝
  const selfUpdate = savePreset(presetA.list, '预设 A', abConfig(3), { now: 9, hotkey: K() });
  assert.equal(selfUpdate.ok, true);
  assert.equal(selfUpdate.preset.hotkey.code, 'KeyK');

  const stepAdded = savePreset(presetA.list, '预设 A', { steps: [step(K(), 30, 60)], repeatCount: 0 }, {
    now: 10,
    hotkey: undefined,
  });
  assert.equal(stepAdded.ok, false);
  assert.equal(stepAdded.field, 'hotkey');
  assert.match(stepAdded.error, /已是当前序列中的第 1 个按键/);

  // 无效快捷键（Esc）被拒绝
  const escHotkey = savePreset([], 'Esc 快捷键', abConfig(), { hotkey: { key: 'Escape', code: 'Escape', keyCode: 27 } });
  assert.equal(escHotkey.ok, false);
  assert.equal(escHotkey.field, 'hotkey');
});

test('sanitizePreset / sanitizePresetList：无效快捷键置空；与目标按键冲突或重复的快捷键被丢弃', () => {
  const cleanOne = sanitizePreset({
    id: 'p_1',
    name: 'A',
    steps: [step(X(), 30, 60)],
    repeatCount: 0,
    hotkey: K(),
  });
  assert.equal(cleanOne.hotkey.code, 'KeyK');
  assert.notEqual(cleanOne.hotkey, undefined);

  const list = sanitizePresetList([
    { id: 'p_1', name: 'A', steps: [step(X(), 30, 60)], repeatCount: 0, hotkey: K() },
    { id: 'p_2', name: 'B', steps: [step(A(), 30, 60)], repeatCount: 0, hotkey: { ...K(), key: 'K', text: 'K' } },
    { id: 'p_3', name: 'C', steps: [step(J(), 30, 60)], repeatCount: 0, hotkey: J() },
    { id: 'p_4', name: 'D', steps: [step(ONE(), 30, 60)], repeatCount: 0, hotkey: { key: 'Escape', code: 'Escape', keyCode: 27 } },
    { id: 'p_5', name: 'E', steps: [step(ONE(), 30, 60)], repeatCount: 0, hotkey: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } },
  ]);
  assert.equal(list[0].hotkey.code, 'KeyK', '第一个快捷键保留');
  assert.equal(list[1].hotkey, null, '重复快捷键只保留先出现的');
  assert.equal(list[2].hotkey, null, '与目标按键相同的快捷键被丢弃');
  assert.equal(list[3].hotkey, null, 'Esc 不能作为预设快捷键');
  assert.equal(list[4].hotkey, null, '纯修饰键不能作为预设快捷键');
});

test('setPresetHotkey：为已有预设设置 / 清除快捷键，冲突时拒绝且不修改原列表', () => {
  const base = sanitizePresetList([
    { id: 'p_a', name: '预设 A', steps: [step(X(), 30, 60)], repeatCount: 0, hotkey: null, createdAt: 1, updatedAt: 1 },
    { id: 'p_b', name: '预设 B', steps: [step(A(), 30, 60)], repeatCount: 0, hotkey: K(), createdAt: 1, updatedAt: 1 },
  ]);

  const set = setPresetHotkey(base, 'p_a', J(), { now: 100, toggleKey: getDefaultToggleKey() });
  assert.equal(set.ok, true);
  assert.equal(set.preset.hotkey.code, 'KeyJ');
  assert.equal(set.preset.updatedAt, 100);
  assert.equal(findPresetById(set.list, 'p_b').hotkey.code, 'KeyK', '其他预设不变');
  assert.equal(base[0].hotkey, null, '原列表不被修改');

  const duplicate = setPresetHotkey(set.list, 'p_a', K(), { toggleKey: getDefaultToggleKey() });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /已是预设「预设 B」的快捷键/);

  const ownStep = setPresetHotkey(set.list, 'p_a', X(), { toggleKey: getDefaultToggleKey() });
  assert.equal(ownStep.ok, false);
  assert.match(ownStep.error, /已是预设「预设 A」中的第 1 个按键/);

  const otherStep = setPresetHotkey(set.list, 'p_a', A(), { toggleKey: getDefaultToggleKey() });
  assert.equal(otherStep.ok, false);
  assert.match(otherStep.error, /已是预设「预设 B」中的第 1 个按键/);

  const toggleF8 = sanitizeToggleKey({ code: 'F8', key: 'F8', keyCode: 119 });
  const toggleConflict = setPresetHotkey(set.list, 'p_a', F8(), { toggleKey: toggleF8 });
  assert.equal(toggleConflict.ok, false);
  assert.match(toggleConflict.error, /暂停 \/ 继续键/);

  const invalid = setPresetHotkey(set.list, 'p_a', { key: 'Escape', code: 'Escape', keyCode: 27 });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /不能作为预设快捷键/);

  const cleared = setPresetHotkey(set.list, 'p_a', null, { now: 200 });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.preset.hotkey, null);

  const missing = setPresetHotkey(set.list, 'p_missing', J());
  assert.equal(missing.ok, false);
  assert.match(missing.error, /不存在/);
});

test('findPresetByHotkey / findHotkeyConflict / describeHotkeyConflict：快捷键查找与冲突描述', () => {
  const list = sanitizePresetList([
    { id: 'p_a', name: '预设 A', steps: [step(X(), 30, 60)], repeatCount: 0, hotkey: K() },
    { id: 'p_b', name: '预设 B', steps: [step(A(), 30, 60)], repeatCount: 0, hotkey: null },
  ]);

  assert.equal(findPresetByHotkey(list, K()).id, 'p_a');
  assert.equal(findPresetByHotkey(list, { ...K(), key: 'K', text: 'K' }).id, 'p_a', '大小写 / 文本不同仍匹配');
  assert.equal(findPresetByHotkey(list, J()), null);
  assert.equal(findPresetByHotkey(null, K()), null);
  assert.equal(findPresetByHotkey(list, null), null);

  assert.deepEqual(findHotkeyConflict(list, K(), { toggleKey: getDefaultToggleKey() }), {
    type: 'preset-hotkey',
    presetId: 'p_a',
    presetName: '预设 A',
  });
  assert.deepEqual(findHotkeyConflict(list, K(), { excludePresetId: 'p_a', steps: [] }), null);
  assert.deepEqual(findHotkeyConflict(list, A(), { steps: [step(A(), 30, 60)] }), {
    type: 'step',
    source: 'steps',
    index: 0,
  });
  assert.deepEqual(findHotkeyConflict(list, X(), { steps: [] }), {
    type: 'step',
    source: 'preset',
    presetId: 'p_a',
    presetName: '预设 A',
    index: 0,
  });
  const toggleF8 = sanitizeToggleKey({ code: 'F8', key: 'F8', keyCode: 119 });
  assert.deepEqual(findHotkeyConflict(list, F8(), { toggleKey: toggleF8 }), { type: 'toggle' });

  assert.match(
    describeHotkeyConflict({ type: 'toggle' }, K()),
    /^「K」已是暂停 \/ 继续键，不能同时作为预设快捷键/
  );
  assert.match(
    describeHotkeyConflict({ type: 'preset-hotkey', presetName: '预设 A' }, K()),
    /^「K」已是预设「预设 A」的快捷键/
  );
  assert.match(
    describeHotkeyConflict({ type: 'step', source: 'steps', index: 1 }, K(), { ownStepsLabel: '当前序列' }),
    /^「K」已是当前序列中的第 2 个按键/
  );
  assert.match(
    describeHotkeyConflict({ type: 'step', source: 'preset', presetName: '预设 B', index: 0 }, K()),
    /^「K」已是预设「预设 B」中的第 1 个按键/
  );
  assert.equal(describeHotkeyConflict(null, K()), null);
});

test('预设快捷键不影响配置匹配：相同序列与轮数但快捷键不同仍视为同一预设配置', () => {
  const saved = savePreset([], '预设 A', abConfig(2), { hotkey: K(), idFactory: () => 'p_a' });
  assert.equal(saved.ok, true);
  assert.equal(findMatchingPreset(saved.list, abConfig(2)).id, 'p_a');
  const cfg = presetConfig(saved.preset);
  assert.equal('hotkey' in cfg, false, '套用预设时不包含快捷键设置');
  assert.equal('hotkey' in saved.preset, true);
});
