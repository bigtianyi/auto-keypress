/**
 * popup.js — 弹窗交互：按键序列编辑（录制 / 添加 / 删除）、每键时间设置、
 * 循环次数、预设的保存 / 套用 / 更新 / 删除、启动 / 暂停 / 继续 / 停止与运行状态展示。
 */

import {
  PRESET_LIST,
  getPresetKey,
  keyFromKeyboardEvent,
  isModifierOnlyKey,
  getReloadShortcut,
  sanitizeToggleKey,
  getDefaultToggleKey,
  keysEqual,
  keyMatchesEvent,
} from './keymap.js';
import {
  LIMITS,
  DEFAULT_TIMING,
  createDefaultConfig,
  validateConfig,
  sanitizeConfig,
  formatSequenceRate,
  sequenceLabel,
  firstValidationError,
  findToggleConflict,
} from './config.js';
import {
  PRESET_LIMITS,
  validatePresetName,
  sanitizePresetList,
  findPresetById,
  findPresetByName,
  findPresetByHotkey,
  findMatchingPreset,
  findHotkeyConflict,
  describeHotkeyConflict,
  savePreset,
  setPresetHotkey,
  removePreset,
  presetConfig,
  describePreset,
} from './presets.js';

const byId = (id) => document.getElementById(id);

const els = {
  controls: byId('controls'),
  statusPill: byId('statusPill'),
  statusText: byId('statusText'),
  stepList: byId('stepList'),
  addStepBtn: byId('addStepBtn'),
  addStepLabel: byId('addStepLabel'),
  seqHint: byId('seqHint'),
  presets: byId('presets'),
  rateBadge: byId('rateBadge'),
  repeatInfinite: byId('repeatInfinite'),
  repeatFixed: byId('repeatFixed'),
  countWrap: byId('countWrap'),
  repeatInput: byId('repeatInput'),
  livePanel: byId('livePanel'),
  liveTitle: byId('liveTitle'),
  liveKey: byId('liveKey'),
  liveTime: byId('liveTime'),
  liveSeq: byId('liveSeq'),
  liveCount: byId('liveCount'),
  liveRate: byId('liveRate'),
  livePhase: byId('livePhase'),
  banner: byId('banner'),
  bannerIcon: byId('bannerIcon'),
  bannerText: byId('bannerText'),
  bannerClose: byId('bannerClose'),
  actionBtn: byId('actionBtn'),
  actionLabel: byId('actionLabel'),
  altBtn: byId('altBtn'),
  altLabel: byId('altLabel'),
  presetBar: byId('presetBar'),
  presetListRow: byId('presetListRow'),
  presetChips: byId('presetChips'),
  savePresetBtn: byId('savePresetBtn'),
  presetForm: byId('presetForm'),
  presetNameInput: byId('presetNameInput'),
  presetHotkeyBtn: byId('presetHotkeyBtn'),
  presetHotkeyContent: byId('presetHotkeyContent'),
  presetSaveBtn: byId('presetSaveBtn'),
  presetCancelBtn: byId('presetCancelBtn'),
  presetConfirm: byId('presetConfirm'),
  presetConfirmText: byId('presetConfirmText'),
  presetConfirmBtn: byId('presetConfirmBtn'),
  presetCancelDeleteBtn: byId('presetCancelDeleteBtn'),
  footer: byId('footer'),
  toggleKeyBtn: byId('toggleKeyBtn'),
  toggleKeyContent: byId('toggleKeyContent'),
  toggleResetBtn: byId('toggleResetBtn'),
  footerDot: byId('footerDot'),
  footerNote: byId('footerNote'),
};

const BANNER_ICONS = Object.freeze({
  error: '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.7v3.9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="11.3" r=".95" fill="currentColor"/></svg>',
  success: '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5"/><path d="M5 8.2l2.05 2.05L11 6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  info: '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5"/><path d="M8 7.3v4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="4.9" r=".95" fill="currentColor"/></svg>',
});

const REMOVE_ICON = '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true"><path d="M3.4 3.4l7.2 7.2M10.6 3.4l-7.2 7.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';

const EDIT_ICON = '<svg class="toggle-edit" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M8.35 1.9l1.75 1.75L4.3 9.45l-2.3.55.55-2.3 5.8-5.8Z" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>';

const HOTKEY_ICON = '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true"><rect x="1.4" y="3.4" width="11.2" height="7.2" rx="1.8" stroke="currentColor" stroke-width="1.2"/><path d="M4 6.1h.01M6.2 6.1h.01M8.4 6.1h.01M10.6 6.1h.01M4.4 8.3h5.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';

function emptyRuntimeState() {
  return {
    active: false,
    starting: false,
    paused: false,
    count: 0,
    cycles: 0,
    startedAt: null,
    phase: 'idle',
    keyLabel: null,
    stepLabels: null,
    stepCount: null,
    stepIndex: 0,
    stepKeyLabel: null,
    holdMs: null,
    gapMs: null,
    repeatCount: null,
    presetId: null,
    presetName: null,
    lastResult: null,
  };
}

/* ------------------------------- 状态 ------------------------------- */

let config = createDefaultConfig();
let recording = null; // null | { type: 'add' } | { type: 'edit', index } | { type: 'toggle' }
let repeatMode = 'infinite';
let lastFixedCount = 10;
let runtime = emptyRuntimeState();
let busyMode = null; // null | 'starting' | 'stopping'
let initializing = true;

let savedPresets = []; // 已保存的预设列表
let presetBarMode = 'list'; // 'list' | 'save' | 'confirmDelete'
let pendingDeleteId = null; // 待确认删除的预设 id
let activePresetId = null; // 当前配置与某个预设完全一致时，该预设的 id
let presetFormHotkey = null; // 保存表单中已录制的预设快捷键（点击“保存”后生效）
let presetFormHotkeyCleared = false; // 保存表单中是否主动清除了原有快捷键

const FIXED_REPEAT_ERROR = '指定次数需为 1–1000000 之间的整数（不限次数请选择“无限循环”）。';

let lastRenderedCount = -1;
let lastLiveSeqKey = '';
let shownResultKey = null;
let bannerTimer = null;
let pollTimer = null;
let refreshSeq = 0;

/* ----------------------------- 工具函数 ----------------------------- */

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message || '扩展后台无响应'));
        else resolve(response);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function parseInputNumber(value) {
  const text = String(value ?? '').trim();
  if (text === '') return NaN;
  return Number(text);
}

function isIntegerInRange(value, range) {
  return Number.isInteger(value) && value >= range.min && value <= range.max;
}

function blurActiveElement() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

function saveConfig() {
  try {
    const payload = {
      steps: config.steps.map((step) => ({
        key: step.key,
        holdMs: step.holdMs,
        gapMs: step.gapMs,
      })),
      repeatCount: config.repeatCount,
      toggleKey: config.toggleKey,
    };
    chrome.storage.local.set({ config: payload }, () => {
      void chrome.runtime.lastError;
    });
    syncActivePreset();
  } catch (_) {
    // 存储失败不影响当前会话使用。
  }
}

async function loadConfig() {
  try {
    const stored = await chrome.storage.local.get('config');
    config = sanitizeConfig(stored && stored.config);
  } catch (_) {
    config = createDefaultConfig();
  }
  if (config.repeatCount > 0) {
    repeatMode = 'fixed';
    lastFixedCount = config.repeatCount;
  } else {
    repeatMode = 'infinite';
    lastFixedCount = 10;
  }
}

async function loadPresets() {
  try {
    const stored = await chrome.storage.local.get('presets');
    savedPresets = sanitizePresetList(stored && stored.presets);
  } catch (_) {
    savedPresets = [];
  }
}

/** 把预设列表写入本地存储；失败时抛出带中文说明的错误。 */
function persistPresets() {
  return new Promise((resolve, reject) => {
    try {
      chrome.storage.local.set({ presets: savedPresets }, () => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message || '写入本地存储失败'));
        else resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

function formatElapsed(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

/* ----------------------------- 提示条 ----------------------------- */

function hideBanner() {
  if (bannerTimer) {
    clearTimeout(bannerTimer);
    bannerTimer = null;
  }
  els.banner.hidden = true;
}

function showBanner(kind, text, { autoHide = 0 } = {}) {
  if (bannerTimer) {
    clearTimeout(bannerTimer);
    bannerTimer = null;
  }
  els.banner.hidden = false;
  els.banner.dataset.kind = kind;
  els.bannerIcon.innerHTML = BANNER_ICONS[kind] || BANNER_ICONS.info;
  els.bannerText.textContent = text;
  if (autoHide > 0) {
    bannerTimer = window.setTimeout(() => {
      bannerTimer = null;
      els.banner.hidden = true;
    }, autoHide);
  }
}

/* ----------------------------- 预设管理 ----------------------------- */

function computeActivePresetId() {
  const match = findMatchingPreset(savedPresets, config);
  return match ? match.id : null;
}

/** 配置变化后（saveConfig 内调用）轻量同步当前预设的高亮状态。 */
function syncActivePreset() {
  if (presetBarMode !== 'list' || !els.presetChips) return;
  const next = computeActivePresetId();
  if (next === activePresetId) return;
  activePresetId = next;
  els.presetChips.querySelectorAll('.preset-chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.id === activePresetId);
  });
}

function renderPresetChips() {
  const fragment = document.createDocumentFragment();

  savedPresets.forEach((preset) => {
    const chip = document.createElement('div');
    chip.className = 'preset-chip';
    chip.dataset.id = preset.id;
    chip.setAttribute('role', 'listitem');
    if (preset.id === activePresetId) chip.classList.add('active');
    const hotkeyText = preset.hotkey ? ` · 快捷键 ${preset.hotkey.label}` : '';
    chip.title = `${preset.name}：${sequenceLabel(preset.steps)} · ${describePreset(preset)}${hotkeyText}`;

    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'preset-chip-apply';
    apply.dataset.action = 'apply';
    apply.textContent = preset.name;
    apply.title = `点击套用预设「${preset.name}」`;
    apply.setAttribute(
      'aria-label',
      `套用预设 ${preset.name}（${sequenceLabel(preset.steps)}，${describePreset(preset)}）`
    );

    const hotkeyRecording = Boolean(
      recording &&
      recording.type === 'presetHotkey' &&
      recording.scope === 'chip' &&
      recording.presetId === preset.id
    );
    const hotkeyBtn = document.createElement('button');
    hotkeyBtn.type = 'button';
    hotkeyBtn.className = 'preset-chip-hotkey';
    hotkeyBtn.dataset.action = 'hotkey';
    hotkeyBtn.dataset.recording = String(hotkeyRecording);
    if (hotkeyRecording) {
      const hint = document.createElement('span');
      hint.className = 'edit-hint';
      const dot = document.createElement('span');
      dot.className = 'rec-dot';
      dot.setAttribute('aria-hidden', 'true');
      hint.append(dot, document.createTextNode('按键…'));
      hotkeyBtn.append(hint);
      hotkeyBtn.title = `正在录制预设「${preset.name}」的快捷键（Esc 取消，Backspace 清除）`;
      hotkeyBtn.setAttribute('aria-label', `正在录制预设 ${preset.name} 的快捷键，按 Esc 取消`);
    } else if (preset.hotkey) {
      const kbd = document.createElement('kbd');
      kbd.textContent = preset.hotkey.label;
      hotkeyBtn.append(kbd);
      hotkeyBtn.title = `快捷键 ${preset.hotkey.label}：按一次启动 / 暂停，点击重新录制（Backspace 清除）`;
      hotkeyBtn.setAttribute('aria-label', `预设 ${preset.name} 快捷键 ${preset.hotkey.label}，点击重新录制`);
    } else {
      hotkeyBtn.innerHTML = HOTKEY_ICON;
      hotkeyBtn.title = `为预设「${preset.name}」设置快捷键`;
      hotkeyBtn.setAttribute('aria-label', `为预设 ${preset.name} 设置快捷键`);
    }

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'preset-chip-del';
    del.dataset.action = 'delete';
    del.title = `删除预设「${preset.name}」`;
    del.setAttribute('aria-label', `删除预设 ${preset.name}`);
    del.innerHTML = REMOVE_ICON;

    chip.append(apply, hotkeyBtn, del);
    fragment.append(chip);
  });

  if (savedPresets.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'preset-empty';
    empty.id = 'presetEmpty';
    empty.textContent = '还没有预设，存一组常用按键吧';
    empty.title = '设置好按键序列与循环次数后，点击右侧“存为预设”即可保存';
    fragment.append(empty);
  }

  els.presetChips.replaceChildren(fragment);
}

/** 预设栏三种状态：列表 / 保存表单 / 删除确认，高度一致，避免弹窗跳动。 */
function renderPresetBar() {
  if (presetBarMode === 'confirmDelete' && !findPresetById(savedPresets, pendingDeleteId)) {
    presetBarMode = 'list';
    pendingDeleteId = null;
  }
  const mode = presetBarMode;

  els.presetListRow.hidden = mode !== 'list';
  els.presetForm.hidden = mode !== 'save';
  els.presetConfirm.hidden = mode !== 'confirmDelete';

  if (mode === 'list') {
    activePresetId = computeActivePresetId();
    renderPresetChips();
  } else if (mode === 'confirmDelete') {
    const target = findPresetById(savedPresets, pendingDeleteId);
    els.presetConfirmText.textContent = `删除预设「${target.name}」？`;
  }
}

/**
 * 保存表单当前名称若匹配已有预设，且用户尚未改动快捷键（未重新录制、未清除），
 * 则返回该预设现有的快捷键，用于在表单里“沿用”展示；否则返回 null。
 */
function formInheritedHotkey() {
  if (presetFormHotkey || presetFormHotkeyCleared) return null;
  const existing = findPresetByName(savedPresets, els.presetNameInput.value);
  return existing && existing.hotkey ? existing.hotkey : null;
}

/** 保存表单里的预设快捷键按钮：未设置 / 已设置（或沿用已有预设）/ 录制中三种展示。 */
function renderPresetFormHotkey() {
  if (!els.presetHotkeyBtn || !els.presetHotkeyContent) return;
  const recordingFormHotkey = Boolean(
    recording && recording.type === 'presetHotkey' && recording.scope === 'form'
  );
  const inherited = formInheritedHotkey();
  const shownHotkey = presetFormHotkey || inherited;
  els.presetHotkeyBtn.dataset.recording = String(recordingFormHotkey);
  els.presetHotkeyBtn.classList.toggle('has-key', Boolean(shownHotkey));
  els.presetHotkeyContent.replaceChildren();

  if (recordingFormHotkey) {
    const hint = document.createElement('span');
    hint.className = 'edit-hint';
    const dot = document.createElement('span');
    dot.className = 'rec-dot';
    dot.setAttribute('aria-hidden', 'true');
    hint.append(dot, document.createTextNode('请按键…'));
    els.presetHotkeyContent.append(hint);
    els.presetHotkeyBtn.title = '按下预设快捷键（Esc 取消，Backspace 清除）';
    els.presetHotkeyBtn.setAttribute('aria-label', '正在录制预设快捷键，按 Esc 取消');
  } else if (presetFormHotkey) {
    els.presetHotkeyContent.append(buildKeycaps(presetFormHotkey.label));
    els.presetHotkeyBtn.title = `预设快捷键：${presetFormHotkey.label}（点击重新录制，Backspace 清除）`;
    els.presetHotkeyBtn.setAttribute('aria-label', `预设快捷键 ${presetFormHotkey.label}，点击重新录制`);
  } else if (inherited) {
    els.presetHotkeyContent.append(buildKeycaps(inherited.label));
    els.presetHotkeyBtn.title = `沿用该预设的快捷键：${inherited.label}（点击重新录制，Backspace 清除）`;
    els.presetHotkeyBtn.setAttribute('aria-label', `沿用预设快捷键 ${inherited.label}，点击重新录制`);
  } else {
    const placeholder = document.createElement('span');
    placeholder.className = 'hotkey-placeholder';
    placeholder.textContent = '快捷键';
    els.presetHotkeyContent.append(placeholder);
    els.presetHotkeyBtn.title = '为这个预设设置快捷键（可选，例如 K；按下即可启动 / 暂停该预设）';
    els.presetHotkeyBtn.setAttribute('aria-label', '设置预设快捷键（可选）');
  }
}

/** 在序列中查找与任意预设快捷键相同的目标按键；没有冲突返回 null。 */
function findStepHotkeyConflict(steps) {
  if (!Array.isArray(steps)) return null;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!step || !step.key) continue;
    const preset = findPresetByHotkey(savedPresets, step.key);
    if (preset) return { index, key: step.key, preset };
  }
  return null;
}

function startFormHotkeyRecording() {
  if (presetBarMode !== 'save' || initializing || els.controls.disabled) return;
  if (recording && recording.type === 'presetHotkey' && recording.scope === 'form') {
    recording = null;
    renderPresetFormHotkey();
    return;
  }
  blurActiveElement();
  hideBanner();
  clearInvalidFields();
  if (recording) {
    recording = null;
    renderSteps();
    renderToggleKey();
  }
  recording = { type: 'presetHotkey', scope: 'form' };
  renderPresetFormHotkey();
}

function toggleChipHotkeyRecording(id) {
  const preset = findPresetById(savedPresets, id);
  if (!preset) return;
  if (recording && recording.type === 'presetHotkey' && recording.scope === 'chip' && recording.presetId === id) {
    cancelRecording();
    return;
  }
  blurActiveElement();
  hideBanner();
  clearInvalidFields();
  recording = { type: 'presetHotkey', scope: 'chip', presetId: id };
  renderSteps();
  renderToggleKey();
  renderPresetBar();
}

async function clearPresetHotkeyForChip(id) {
  const preset = findPresetById(savedPresets, id);
  if (!preset) {
    cancelRecording();
    return;
  }
  const result = setPresetHotkey(savedPresets, id, null, { now: Date.now(), toggleKey: config.toggleKey });
  if (!result.ok) {
    showBanner('error', result.error || '清除快捷键失败，请重试。');
    cancelRecording();
    return;
  }
  savedPresets = result.list;
  recording = null;
  hideBanner();
  renderPresetBar();
  try {
    await persistPresets();
  } catch (err) {
    showBanner('error', `预设写入本地存储失败：${err && err.message ? err.message : '请重试'}`);
    return;
  }
  showBanner('info', `已清除预设「${preset.name}」的快捷键`, { autoHide: 3500 });
}

function suggestPresetName() {
  const active = findMatchingPreset(savedPresets, config);
  if (active) return active.name;
  return sequenceLabel(config.steps) || '我的预设';
}

/** 退出保存 / 删除确认状态，回到预设列表（不主动处理焦点）。 */
function resetPresetBarMode() {
  if (presetBarMode === 'list') return;
  if (presetBarMode === 'save') {
    presetFormHotkey = null;
    presetFormHotkeyCleared = false;
    if (recording && recording.type === 'presetHotkey' && recording.scope === 'form') recording = null;
    renderPresetFormHotkey();
  }
  presetBarMode = 'list';
  pendingDeleteId = null;
  renderPresetBar();
}

function openPresetSaveForm() {
  if (initializing || els.controls.disabled) return;
  if (presetBarMode === 'save') {
    els.presetNameInput.focus();
    els.presetNameInput.select();
    return;
  }

  blurActiveElement();
  if (recording) {
    recording = null;
    renderSteps();
    renderToggleKey();
  }
  hideBanner();
  clearInvalidFields();
  presetBarMode = 'save';
  pendingDeleteId = null;
  presetFormHotkey = null;
  presetFormHotkeyCleared = false;
  els.presetForm.classList.remove('invalid');
  els.presetNameInput.removeAttribute('aria-invalid');
  els.presetHotkeyBtn.classList.remove('invalid');
  els.presetHotkeyBtn.removeAttribute('aria-invalid');
  els.presetNameInput.value = suggestPresetName();
  renderPresetFormHotkey();
  renderPresetBar();
  els.presetNameInput.focus();
  els.presetNameInput.select();
}

function closePresetForm({ focusSave = false } = {}) {
  if (presetBarMode !== 'save') return;
  presetBarMode = 'list';
  presetFormHotkey = null;
  presetFormHotkeyCleared = false;
  if (recording && recording.type === 'presetHotkey' && recording.scope === 'form') recording = null;
  els.presetForm.classList.remove('invalid');
  els.presetNameInput.removeAttribute('aria-invalid');
  els.presetHotkeyBtn.classList.remove('invalid');
  els.presetHotkeyBtn.removeAttribute('aria-invalid');
  renderPresetFormHotkey();
  renderPresetBar();
  if (focusSave) els.savePresetBtn.focus();
}

/** 校验当前界面上的按键序列 / 时间 / 循环次数（开始循环与保存预设共用）。 */
function validateCurrentInputs() {
  const validation = validateConfig(buildCandidateConfig());
  if (repeatMode === 'fixed') {
    if (validation.errors.repeatCount) {
      validation.errors.repeatCount = FIXED_REPEAT_ERROR;
    } else if (validation.ok && validation.config.repeatCount < 1) {
      // 0 在配置层表示“无限”，但在“指定次数”模式下必须至少为 1。
      validation.ok = false;
      validation.config = null;
      validation.errors.repeatCount = FIXED_REPEAT_ERROR;
    }
  }
  return validation;
}

async function onPresetFormSubmit(event) {
  event.preventDefault();
  if (presetBarMode !== 'save' || initializing || els.controls.disabled) return;

  const nameCheck = validatePresetName(els.presetNameInput.value);
  if (!nameCheck.ok) {
    els.presetForm.classList.add('invalid');
    els.presetNameInput.setAttribute('aria-invalid', 'true');
    showBanner('error', nameCheck.error);
    els.presetNameInput.focus();
    els.presetNameInput.select();
    return;
  }

  const validation = validateCurrentInputs();
  if (!validation.ok) {
    showValidationErrors(validation.errors);
    return;
  }

  const hotkeyOption = presetFormHotkey || (presetFormHotkeyCleared ? null : undefined);
  const result = savePreset(savedPresets, nameCheck.name, validation.config, {
    now: Date.now(),
    hotkey: hotkeyOption,
    toggleKey: validation.config.toggleKey,
  });
  if (!result.ok) {
    if (result.field === 'hotkey') {
      els.presetHotkeyBtn.classList.add('invalid');
      els.presetHotkeyBtn.setAttribute('aria-invalid', 'true');
      showBanner('error', result.error || '快捷键不可用，请重新录制。');
      return;
    }
    els.presetForm.classList.add('invalid');
    els.presetNameInput.setAttribute('aria-invalid', 'true');
    showBanner('error', result.error || '保存预设失败，请重试。');
    els.presetNameInput.focus();
    return;
  }

  savedPresets = result.list;
  presetBarMode = 'list';
  presetFormHotkey = null;
  presetFormHotkeyCleared = false;
  els.presetForm.classList.remove('invalid');
  els.presetNameInput.removeAttribute('aria-invalid');
  els.presetHotkeyBtn.classList.remove('invalid');
  els.presetHotkeyBtn.removeAttribute('aria-invalid');
  renderPresetFormHotkey();
  renderPresetBar();

  try {
    await persistPresets();
  } catch (err) {
    showBanner('error', `预设写入本地存储失败：${err && err.message ? err.message : '请重试'}`);
    return;
  }

  const preset = result.preset;
  const hotkeySuffix = preset.hotkey ? `（快捷键 ${preset.hotkey.label}）` : '';
  showBanner(
    'success',
    result.replaced ? `已更新预设「${preset.name}」${hotkeySuffix}` : `已保存预设「${preset.name}」${hotkeySuffix}`,
    { autoHide: 4000 }
  );
}

function applySavedPreset(id) {
  if (initializing || els.controls.disabled) return;
  const preset = findPresetById(savedPresets, id);
  if (!preset) return;

  const nextConfig = presetConfig(preset);
  if (!nextConfig) {
    showBanner('error', `预设「${preset.name}」的设置无效，无法套用。`);
    return;
  }

  // 预设只保存按键序列与循环次数；套用时保留当前暂停 / 继续键，并检查是否与预设中的按键冲突。
  const validation = validateConfig({ ...nextConfig, toggleKey: config.toggleKey });
  if (!validation.ok) {
    showBanner(
      'error',
      `预设「${preset.name}」无法套用：${firstValidationError(validation.errors) || '配置无效'}`
    );
    return;
  }

  const hotkeyConflict = findStepHotkeyConflict(validation.config.steps);
  if (hotkeyConflict) {
    showBanner(
      'error',
      `预设「${preset.name}」中的「${hotkeyConflict.key.label}」已是预设「${hotkeyConflict.preset.name}」的快捷键，无法套用；请先修改该预设的快捷键。`
    );
    return;
  }

  blurActiveElement();
  const hadRecording = Boolean(recording);
  recording = null;
  config = validation.config;
  if (config.repeatCount > 0) {
    repeatMode = 'fixed';
    lastFixedCount = config.repeatCount;
  } else {
    repeatMode = 'infinite';
  }

  clearInvalidFields();
  renderSteps();
  if (hadRecording) renderToggleKey();
  renderRepeat();
  saveConfig();
  renderPresetBar();
  showBanner('success', `已套用预设「${preset.name}」`, { autoHide: 3500 });
}

function askDeletePreset(id) {
  if (initializing || els.controls.disabled) return;
  const preset = findPresetById(savedPresets, id);
  if (!preset) return;

  if (recording) {
    recording = null;
    renderSteps();
    renderToggleKey();
  }
  blurActiveElement();
  hideBanner();
  clearInvalidFields();
  presetBarMode = 'confirmDelete';
  pendingDeleteId = preset.id;
  renderPresetBar();
  els.presetCancelDeleteBtn.focus();
}

async function confirmDeletePreset() {
  if (presetBarMode !== 'confirmDelete' || initializing || els.controls.disabled) return;
  const { list, removed } = removePreset(savedPresets, pendingDeleteId);
  presetBarMode = 'list';
  pendingDeleteId = null;
  if (!removed) {
    renderPresetBar();
    return;
  }

  savedPresets = list;
  renderPresetBar();
  try {
    await persistPresets();
  } catch (err) {
    showBanner('error', `预设写入本地存储失败：${err && err.message ? err.message : '请重试'}`);
    return;
  }
  showBanner('info', `已删除预设「${removed.name}」`, { autoHide: 3500 });
}

function cancelPresetInputs({ focusSave = false } = {}) {
  if (presetBarMode === 'save') {
    closePresetForm({ focusSave });
  } else if (presetBarMode === 'confirmDelete') {
    presetBarMode = 'list';
    pendingDeleteId = null;
    renderPresetBar();
    if (focusSave) els.savePresetBtn.focus();
  }
}

function onPresetNameInput() {
  els.presetForm.classList.remove('invalid');
  els.presetNameInput.removeAttribute('aria-invalid');
  hideBanner();
  // 名称变化可能匹配到另一个已有预设：同步刷新表单里“沿用”的快捷键展示。
  if (presetBarMode === 'save' && !(recording && recording.type === 'presetHotkey')) {
    renderPresetFormHotkey();
  }
}

function onPresetChipsClick(event) {
  const target = event.target instanceof Element ? event.target : null;
  const button = target ? target.closest('button[data-action]') : null;
  if (!button || initializing || els.controls.disabled) return;
  const chip = button.closest('.preset-chip');
  const id = chip ? chip.dataset.id : null;
  if (!id) return;

  if (button.dataset.action === 'apply') applySavedPreset(id);
  else if (button.dataset.action === 'hotkey') toggleChipHotkeyRecording(id);
  else if (button.dataset.action === 'delete') askDeletePreset(id);
}

/* ----------------------------- 序列编辑 ----------------------------- */

function buildPresets() {
  const fragment = document.createDocumentFragment();
  for (const item of PRESET_LIST) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'preset';
    button.dataset.preset = item.id;
    button.textContent = item.chip;
    button.title = `把 ${item.key.label} 添加到序列末尾`;
    button.setAttribute('aria-label', `把 ${item.key.label} 添加到序列末尾`);
    fragment.append(button);
  }
  els.presets.replaceChildren(fragment);
}

function isUiLocked() {
  return Boolean(runtime.active || runtime.starting || busyMode !== null || initializing);
}

/** 底部暂停 / 继续键：展示当前键帽、录制态与“恢复默认”，并随锁定状态禁用。 */
function renderToggleKey() {
  const key = config.toggleKey || getDefaultToggleKey();
  const recordingToggle = Boolean(recording && recording.type === 'toggle');
  const isDefault = keysEqual(key, getDefaultToggleKey());
  const locked = isUiLocked();

  els.toggleKeyBtn.dataset.recording = String(recordingToggle);
  els.toggleKeyBtn.classList.remove('invalid');
  els.toggleKeyBtn.removeAttribute('aria-invalid');
  els.toggleKeyBtn.disabled = locked;
  els.toggleResetBtn.disabled = locked;
  els.toggleResetBtn.hidden = recordingToggle || isDefault;

  els.toggleKeyContent.replaceChildren();
  if (recordingToggle) {
    const hint = document.createElement('span');
    hint.className = 'edit-hint';
    const dot = document.createElement('span');
    dot.className = 'rec-dot';
    dot.setAttribute('aria-hidden', 'true');
    hint.append(dot, document.createTextNode('请按下新按键…'));
    els.toggleKeyContent.append(hint);
    els.toggleKeyBtn.title = '请按下新的暂停 / 继续键（Esc 取消）';
    els.toggleKeyBtn.setAttribute('aria-label', '正在录制暂停 / 继续键，按 Esc 取消');
  } else {
    els.toggleKeyContent.append(buildKeycaps(key.label));
    const holder = document.createElement('span');
    holder.innerHTML = EDIT_ICON;
    if (holder.firstElementChild) els.toggleKeyContent.append(holder.firstElementChild);
    els.toggleKeyBtn.title = `点击修改暂停 / 继续键（当前：${key.label}）`;
    els.toggleKeyBtn.setAttribute('aria-label', `暂停 / 继续键 ${key.label}，点击修改`);
  }

  if (recordingToggle) {
    els.footerNote.textContent = 'Esc 取消';
    els.footer.classList.remove('footer-compact');
  } else {
    els.footerNote.textContent = '关闭弹窗后仍继续运行';
    // 组合键或较长的键名会占满底部宽度，此时收起右侧说明避免溢出。
    els.footer.classList.toggle('footer-compact', Array.from(key.label).length > 4);
  }
}

function buildKeycaps(label) {
  const wrap = document.createElement('span');
  const parts = String(label).split(' + ');
  wrap.className = parts.length > 2 ? 'keycaps many' : 'keycaps';
  parts.forEach((part, index) => {
    if (index > 0) {
      const plus = document.createElement('span');
      plus.className = 'plus';
      plus.setAttribute('aria-hidden', 'true');
      plus.textContent = '+';
      wrap.append(plus);
    }
    const kbd = document.createElement('kbd');
    kbd.textContent = part;
    wrap.append(kbd);
  });
  return wrap;
}

function buildStepField(kind, index, labelText, value, range, step) {
  const wrap = document.createElement('label');
  wrap.className = 'step-field';
  wrap.dataset.field = kind;

  const label = document.createElement('span');
  label.className = 'f-label';
  label.textContent = labelText;

  const inputWrap = document.createElement('span');
  inputWrap.className = 'f-input';

  const input = document.createElement('input');
  input.type = 'number';
  input.inputMode = 'numeric';
  input.min = String(range.min);
  input.max = String(range.max);
  input.step = String(step);
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = String(value);
  input.dataset.field = kind === 'hold' ? 'holdMs' : 'gapMs';
  input.dataset.index = String(index);
  input.setAttribute(
    'aria-label',
    `第 ${index + 1} 个按键的${kind === 'hold' ? '按住时长' : '间隔时间'}（毫秒）`
  );

  const unit = document.createElement('span');
  unit.className = 'unit';
  unit.textContent = 'ms';

  inputWrap.append(input, unit);
  wrap.append(label, inputWrap);
  return wrap;
}

function collectStepsFromDom() {
  return config.steps.map((step, index) => {
    const holdEl = els.stepList.querySelector(`input[data-index="${index}"][data-field="holdMs"]`);
    const gapEl = els.stepList.querySelector(`input[data-index="${index}"][data-field="gapMs"]`);
    return {
      holdMs: holdEl ? parseInputNumber(holdEl.value) : step.holdMs,
      gapMs: gapEl ? parseInputNumber(gapEl.value) : step.gapMs,
    };
  });
}

function updateRate() {
  const timing = collectStepsFromDom();
  els.rateBadge.textContent = formatSequenceRate(
    config.steps.map((step, index) => ({
      key: step.key,
      holdMs: timing[index].holdMs,
      gapMs: timing[index].gapMs,
    }))
  );
}

function renderSteps() {
  const editingIndex = recording && recording.type === 'edit' ? recording.index : -1;
  const adding = Boolean(recording && recording.type === 'add');
  const fragment = document.createDocumentFragment();

  config.steps.forEach((step, index) => {
    const reload = getReloadShortcut(step.key);
    const row = document.createElement('div');
    row.className = reload ? 'step step-reload' : 'step';
    row.dataset.index = String(index);
    row.setAttribute('role', 'listitem');

    const head = document.createElement('div');
    head.className = 'step-head';

    const no = document.createElement('span');
    no.className = 'step-no';
    no.textContent = String(index + 1);

    const keyBtn = document.createElement('button');
    keyBtn.type = 'button';
    keyBtn.className = 'step-key';
    keyBtn.dataset.action = 'record';
    const editing = index === editingIndex;
    if (editing) {
      keyBtn.dataset.recording = 'true';
      keyBtn.title = '请按下新按键（Esc 取消）';
      keyBtn.setAttribute('aria-label', `正在为第 ${index + 1} 个按键录制新按键，按 Esc 取消`);
      const hint = document.createElement('span');
      hint.className = 'edit-hint';
      const dot = document.createElement('span');
      dot.className = 'rec-dot';
      dot.setAttribute('aria-hidden', 'true');
      hint.append(dot, document.createTextNode('请按下按键…'));
      keyBtn.append(hint);
    } else {
      keyBtn.dataset.recording = 'false';
      const reloadText = reload ? (reload.ignoreCache ? '强制刷新页面' : '刷新页面') : '';
      if (reload) keyBtn.dataset.reload = reload.ignoreCache ? 'hard' : 'normal';
      keyBtn.title = reload
        ? `点击重新录制（当前：${step.key.label}，${reloadText}）`
        : `点击重新录制（当前：${step.key.label}）`;
      keyBtn.setAttribute(
        'aria-label',
        reload
          ? `第 ${index + 1} 个按键 ${step.key.label}（${reloadText}），点击重新录制`
          : `第 ${index + 1} 个按键 ${step.key.label}，点击重新录制`
      );
      keyBtn.append(buildKeycaps(step.key.label));
      if (reload) {
        const tag = document.createElement('span');
        tag.className = 'step-tag';
        tag.textContent = reload.ignoreCache ? '强制刷新' : '刷新';
        keyBtn.append(tag);
      }
    }

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'step-remove';
    removeBtn.dataset.action = 'remove';
    removeBtn.disabled = config.steps.length <= LIMITS.stepCount.min;
    removeBtn.title = removeBtn.disabled ? '至少保留一个按键' : `删除第 ${index + 1} 个按键`;
    removeBtn.setAttribute('aria-label', `删除第 ${index + 1} 个按键`);
    removeBtn.innerHTML = REMOVE_ICON;

    head.append(no, keyBtn, removeBtn);

    const timing = document.createElement('div');
    timing.className = 'step-timing';
    if (reload) {
      // 刷新快捷键不执行“按住 / 抬起”，用静态动作说明替代按住输入框，保留间隔时间可调。
      const action = document.createElement('div');
      action.className = 'step-field step-action';
      action.dataset.field = 'hold';
      action.title = reload.ignoreCache
        ? '忽略缓存重新加载当前页面（无需按住时长）'
        : '重新加载当前页面（无需按住时长）';
      const actionLabel = document.createElement('span');
      actionLabel.className = 'f-label';
      actionLabel.textContent = '动作';
      const actionValue = document.createElement('span');
      actionValue.className = 'f-value';
      actionValue.textContent = reload.ignoreCache ? '强制刷新' : '刷新页面';
      action.append(actionLabel, actionValue);
      timing.append(action, buildStepField('gap', index, '间隔', step.gapMs, LIMITS.gapMs, 10));
    } else {
      timing.append(
        buildStepField('hold', index, '按住', step.holdMs, LIMITS.holdMs, 10),
        buildStepField('gap', index, '间隔', step.gapMs, LIMITS.gapMs, 10)
      );
    }

    row.append(head, timing);
    fragment.append(row);
  });

  if (adding) {
    const ghost = document.createElement('div');
    ghost.className = 'step step-ghost';
    ghost.setAttribute('role', 'listitem');
    const ghostNo = document.createElement('span');
    ghostNo.className = 'step-no';
    ghostNo.textContent = '+';
    const hint = document.createElement('span');
    hint.className = 'ghost-hint';
    const dot = document.createElement('span');
    dot.className = 'rec-dot';
    dot.setAttribute('aria-hidden', 'true');
    hint.append(dot, document.createTextNode('按下要添加的按键…'));
    const timingHint = document.createElement('span');
    timingHint.className = 'ghost-timing';
    timingHint.textContent = 'Esc 取消';
    ghost.append(ghostNo, hint, timingHint);
    fragment.append(ghost);
  }

  els.stepList.replaceChildren(fragment);

  const atLimit = config.steps.length >= LIMITS.stepCount.max;
  els.addStepBtn.dataset.recording = String(adding);
  els.addStepBtn.setAttribute('aria-pressed', String(adding));
  els.addStepBtn.disabled = !adding && atLimit;
  els.addStepLabel.textContent = adding
    ? '按下按键中…'
    : (atLimit ? '已达上限' : '添加按键');

  if (adding) {
    els.seqHint.textContent = '按下新按键即可加入序列 · Esc 取消';
  } else if (editingIndex >= 0) {
    els.seqHint.textContent = `按下新按键替换第 ${editingIndex + 1} 个 · Esc 取消`;
  } else {
    els.seqHint.textContent = '按序号顺序循环执行';
  }

  updateRate();

  if (adding) {
    const ghost = els.stepList.querySelector('.step-ghost');
    if (ghost && typeof ghost.scrollIntoView === 'function') {
      ghost.scrollIntoView({ block: 'nearest' });
    }
  }
}

function renderRepeat() {
  const infinite = repeatMode === 'infinite';
  els.repeatInfinite.classList.toggle('active', infinite);
  els.repeatFixed.classList.toggle('active', !infinite);
  els.repeatInfinite.setAttribute('aria-pressed', String(infinite));
  els.repeatFixed.setAttribute('aria-pressed', String(!infinite));
  els.countWrap.hidden = infinite;
  if (!infinite) els.repeatInput.value = String(lastFixedCount);
}

function clearInvalidFields() {
  els.stepList.querySelectorAll('.invalid').forEach((el) => el.classList.remove('invalid'));
  els.stepList.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  els.countWrap.classList.remove('invalid');
  els.repeatInput.removeAttribute('aria-invalid');
  els.toggleKeyBtn.classList.remove('invalid');
  els.toggleKeyBtn.removeAttribute('aria-invalid');
  els.presetHotkeyBtn.classList.remove('invalid');
  els.presetHotkeyBtn.removeAttribute('aria-invalid');
}

function cancelRecording() {
  if (!recording) return;
  const wasPresetHotkey = recording.type === 'presetHotkey';
  recording = null;
  renderSteps();
  renderToggleKey();
  if (wasPresetHotkey) {
    renderPresetFormHotkey();
    renderPresetBar();
  }
}

function removeStep(index) {
  if (!Number.isInteger(index) || !config.steps[index]) return;
  if (config.steps.length <= LIMITS.stepCount.min) return;
  config.steps.splice(index, 1);
  if (recording && recording.type === 'edit') {
    if (recording.index === index) recording = null;
    else if (recording.index > index) recording.index -= 1;
  }
  hideBanner();
  clearInvalidFields();
  renderSteps();
  saveConfig();
}

function applyRecordedKey(key) {
  const rec = recording;
  if (!rec) return;

  // 目标按键不能与当前暂停 / 继续键相同，否则模拟按键会反过来触发暂停。
  if (keysEqual(key, config.toggleKey)) {
    showBanner(
      'error',
      `「${key.label}」已是暂停 / 继续键，请换一个按键，或先点击底部暂停 / 继续键修改。`
    );
    return;
  }

  // 目标按键也不能与任何预设快捷键相同，否则模拟按键会误触发预设启动 / 暂停 / 切换。
  const hotkeyPreset = findPresetByHotkey(savedPresets, key);
  if (hotkeyPreset) {
    showBanner(
      'error',
      `「${key.label}」已是预设「${hotkeyPreset.name}」的快捷键，请换一个按键，或先修改该预设的快捷键。`
    );
    return;
  }

  recording = null;

  if (rec.type === 'edit') {
    if (config.steps[rec.index]) config.steps[rec.index].key = key;
  } else if (config.steps.length < LIMITS.stepCount.max) {
    const last = config.steps[config.steps.length - 1];
    config.steps.push({
      key,
      holdMs: last ? last.holdMs : DEFAULT_TIMING.holdMs,
      gapMs: last ? last.gapMs : DEFAULT_TIMING.gapMs,
    });
  }

  hideBanner();
  clearInvalidFields();
  renderSteps();
  renderToggleKey();
  saveConfig();
}

/** 应用录制到的暂停 / 继续键；若与序列中的某个按键冲突则拒绝并提示。 */
function applyRecordedToggleKey(nextKey) {
  const toggleKey = sanitizeToggleKey(nextKey);
  if (!toggleKey) {
    renderToggleKey();
    showBanner('error', '这个按键不能作为暂停 / 继续键，请换一个。');
    return;
  }

  recording = null;
  const conflictIndex = findToggleConflict(config.steps, toggleKey);
  if (conflictIndex >= 0) {
    renderSteps();
    renderToggleKey();
    showBanner(
      'error',
      `无法将「${toggleKey.label}」设为暂停 / 继续键：它已是第 ${conflictIndex + 1} 个按键，请先修改或删除该按键。`
    );
    return;
  }

  const hotkeyPreset = findPresetByHotkey(savedPresets, toggleKey);
  if (hotkeyPreset) {
    renderSteps();
    renderToggleKey();
    showBanner(
      'error',
      `无法将「${toggleKey.label}」设为暂停 / 继续键：它已是预设「${hotkeyPreset.name}」的快捷键，请先修改该预设的快捷键。`
    );
    return;
  }

  config.toggleKey = toggleKey;
  hideBanner();
  clearInvalidFields();
  renderSteps();
  renderToggleKey();
  renderAction();
  saveConfig();
  showBanner('success', `暂停 / 继续键已设为「${toggleKey.label}」`, { autoHide: 3000 });
}

function onToggleKeyClick() {
  if (isUiLocked()) return;
  resetPresetBarMode();
  if (recording && recording.type === 'toggle') {
    cancelRecording();
    return;
  }
  blurActiveElement();
  hideBanner();
  clearInvalidFields();
  recording = { type: 'toggle' };
  renderSteps();
  renderToggleKey();
}

function resetToggleKey() {
  if (isUiLocked()) return;
  const def = getDefaultToggleKey();
  if (keysEqual(config.toggleKey, def)) return;
  if (recording) recording = null;
  applyRecordedToggleKey(def);
}

/* ----------------------------- 渲染逻辑 ----------------------------- */

function applyLock() {
  const locked = isUiLocked();
  els.controls.disabled = locked;
  if (locked && recording) {
    recording = null;
    renderSteps();
    renderToggleKey();
    renderPresetFormHotkey();
    if (presetBarMode === 'list') renderPresetBar();
  }
  renderToggleKey();
  if (locked && presetBarMode !== 'list') {
    resetPresetBarMode();
  }
}

function renderStatus() {
  let state = 'idle';
  let text = '待机中';
  if (runtime.active) {
    if (runtime.paused) {
      state = 'paused';
      text = '已暂停';
    } else {
      state = 'running';
      text = '运行中';
    }
  } else if (busyMode === 'stopping') {
    state = 'starting';
    text = '停止中';
  } else if (runtime.starting || busyMode === 'starting') {
    state = 'starting';
    text = '启动中';
  }
  els.statusPill.dataset.state = state;
  els.statusText.textContent = text;
}

function renderAction() {
  let mode = 'start';
  let label = '开始循环';
  let disabled = false;
  let altMode = null;
  let altLabel = '';

  if (busyMode === 'starting' || (runtime.starting && busyMode === null)) {
    mode = 'busy';
    label = '正在启动…';
    disabled = true;
  } else if (busyMode === 'stopping') {
    mode = 'busy';
    label = '正在停止…';
    disabled = true;
  } else if (runtime.active && runtime.paused) {
    mode = 'resume';
    label = '继续循环';
    altMode = 'stop';
    altLabel = '停止';
  } else if (runtime.active) {
    mode = 'stop';
    label = '停止循环';
    altMode = 'pause';
    altLabel = '暂停';
  }

  if (initializing) disabled = true;

  els.actionBtn.dataset.mode = mode;
  els.actionBtn.disabled = disabled;
  els.actionLabel.textContent = label;

  if (altMode) {
    els.altBtn.hidden = false;
    els.altBtn.dataset.mode = altMode;
    els.altLabel.textContent = altLabel;
    els.altBtn.setAttribute(
      'aria-label',
      altMode === 'pause' ? `暂停循环（等同于按 ${config.toggleKey.label}）` : '停止循环'
    );
  } else {
    els.altBtn.hidden = true;
  }
}

function renderLiveSeq(labels, currentIndex, paused) {
  const key = `${labels.join('|')}#${currentIndex}#${paused}`;
  if (key === lastLiveSeqKey) return;
  lastLiveSeqKey = key;

  const fragment = document.createDocumentFragment();
  labels.forEach((label, index) => {
    if (index > 0) {
      const arrow = document.createElement('span');
      arrow.className = 'live-arrow';
      arrow.textContent = '→';
      fragment.append(arrow);
    }
    const chip = document.createElement('kbd');
    chip.className = 'live-chip';
    if (index === currentIndex) chip.classList.add('current');
    else if (index < currentIndex) chip.classList.add('done');
    chip.textContent = label;
    fragment.append(chip);
  });
  els.liveSeq.replaceChildren(fragment);
}

function cycleText() {
  const cycles = Number(runtime.cycles) || 0;
  const repeat = Number(runtime.repeatCount) || 0;
  const current = cycles + 1;
  if (runtime.paused) return `已暂停 · 第 ${current} 轮`;
  if (repeat > 0) return `第 ${Math.min(current, repeat)} / ${repeat} 轮`;
  return `第 ${current} 轮`;
}

function renderLive() {
  const show = Boolean(runtime.active);
  els.livePanel.hidden = !show;

  if (!show) {
    lastRenderedCount = -1;
    lastLiveSeqKey = '';
    els.liveSeq.replaceChildren();
    return;
  }

  const paused = Boolean(runtime.paused);
  els.livePanel.dataset.paused = String(paused);
  const presetTag = runtime.presetName ? ` · 预设「${runtime.presetName}」` : '';
  els.liveTitle.textContent = (paused ? '已暂停' : '正在循环') + presetTag;
  els.liveTitle.title = runtime.presetName ? `预设快捷键启动：${runtime.presetName}` : '';
  if (runtime.keyLabel) els.liveKey.textContent = runtime.keyLabel;

  const startedAt = Number(runtime.startedAt) || Date.now();
  els.liveTime.textContent = formatElapsed(Date.now() - startedAt);

  renderLiveSeq(
    Array.isArray(runtime.stepLabels) ? runtime.stepLabels : [],
    Number(runtime.stepIndex) || 0,
    paused
  );

  const count = Number(runtime.count) || 0;
  if (count !== lastRenderedCount) {
    if (lastRenderedCount !== -1) {
      els.liveCount.classList.remove('pop');
      void els.liveCount.offsetWidth;
      els.liveCount.classList.add('pop');
    }
    els.liveCount.textContent = String(count);
    lastRenderedCount = count;
  }

  els.liveRate.textContent = formatSequenceRate(config.steps);
  els.livePhase.textContent = cycleText();
}

function presentResult(result) {
  const count = Number(result.count) || 0;
  switch (result.reason) {
    case 'completed':
      showBanner('success', `循环完成 · 共发送 ${count} 次`, { autoHide: 5000 });
      break;
    case 'tab_closed':
      showBanner('info', `目标标签页已关闭 · 循环已停止，共发送 ${count} 次`, { autoHide: 5000 });
      break;
    case 'error':
    case 'detached':
      showBanner('error', result.error || '循环意外中断，请重试。');
      break;
    case 'switch':
      // 通过预设快捷键切换到另一个预设时静默切换，不显示“已停止”提示。
      break;
    case 'user':
    default:
      showBanner('info', `已停止 · 共发送 ${count} 次`, { autoHide: 4000 });
      break;
  }
}

function handleResultOnIdle(prev) {
  if (runtime.active || runtime.starting) return;
  const result = runtime.lastResult;
  if (!result) return;

  const resultKey = `${result.endedAt}:${result.reason}:${result.count}`;
  if (shownResultKey === resultKey) return;

  const wasRunning = Boolean(prev && (prev.active || prev.starting));
  const age = Math.max(0, Date.now() - Number(result.endedAt || 0));
  const isError = result.reason === 'error' || result.reason === 'detached';
  const freshWindow = isError ? 5 * 60 * 1000 : 6000;

  if (!wasRunning && age > freshWindow) {
    shownResultKey = resultKey;
    return;
  }

  shownResultKey = resultKey;
  presentResult(result);
}

function applyRuntime(nextState) {
  const prev = runtime;
  runtime = nextState || emptyRuntimeState();

  if ((runtime.active || runtime.starting) && recording) {
    recording = null;
  }

  applyLock();
  renderStatus();
  renderLive();
  renderAction();
  handleResultOnIdle(prev);
}

function setBusy(mode) {
  busyMode = mode;
  if (mode !== null) refreshSeq += 1; // 使进行中的状态轮询结果失效
  applyLock();
  renderStatus();
  renderAction();
}

/* ----------------------------- 状态同步 ----------------------------- */

async function refreshState() {
  const seq = ++refreshSeq;
  try {
    const res = await sendMessage({ type: 'GET_STATE' });
    if (seq !== refreshSeq) return;
    if (busyMode !== null) return;
    if (res && res.ok && res.state) applyRuntime(res.state);
  } catch (_) {
    // 后台短暂唤醒或弹窗正在关闭：忽略，下一轮重试。
  }
}

function onVisibilityOrFocus() {
  if (busyMode === null) refreshState();
}

/* ----------------------------- 按键录制 ----------------------------- */

function onStepListClick(event) {
  if (initializing || els.controls.disabled) return;
  const target = event.target instanceof Element ? event.target : null;
  const button = target ? target.closest('button[data-action]') : null;
  if (!button) return;

  resetPresetBarMode();

  const action = button.dataset.action;
  const row = button.closest('.step[data-index]');
  const index = row ? Number(row.dataset.index) : -1;

  if (action === 'remove') {
    removeStep(index);
    return;
  }

  if (action === 'record') {
    if (!Number.isInteger(index) || !config.steps[index]) return;
    if (recording && recording.type === 'edit' && recording.index === index) {
      cancelRecording();
      return;
    }
    blurActiveElement();
    hideBanner();
    clearInvalidFields();
    recording = { type: 'edit', index };
    renderSteps();
    renderToggleKey();
  }
}

function onAddStepClick() {
  if (initializing || els.controls.disabled) return;
  resetPresetBarMode();
  if (recording && recording.type === 'add') {
    cancelRecording();
    return;
  }
  if (config.steps.length >= LIMITS.stepCount.max) {
    showBanner('error', `最多支持 ${LIMITS.stepCount.max} 个按键，请先删除一个再添加。`);
    return;
  }
  blurActiveElement();
  hideBanner();
  clearInvalidFields();
  recording = { type: 'add' };
  renderSteps();
  renderToggleKey();
}

function onPresetClick(event) {
  const button = event.target instanceof Element ? event.target.closest('button[data-preset]') : null;
  if (!button || initializing || els.controls.disabled) return;

  const key = getPresetKey(button.dataset.preset);
  if (!key) return;
  if (keysEqual(key, config.toggleKey)) {
    showBanner('error', `「${key.label}」已是暂停 / 继续键，请先更换暂停 / 继续键再添加。`);
    return;
  }
  const hotkeyPreset = findPresetByHotkey(savedPresets, key);
  if (hotkeyPreset) {
    showBanner(
      'error',
      `「${key.label}」已是预设「${hotkeyPreset.name}」的快捷键，请先修改该预设的快捷键再添加。`
    );
    return;
  }
  resetPresetBarMode();
  if (config.steps.length >= LIMITS.stepCount.max) {
    showBanner('error', `最多支持 ${LIMITS.stepCount.max} 个按键，请先删除一个再添加。`);
    return;
  }

  const last = config.steps[config.steps.length - 1];
  config.steps.push({
    key,
    holdMs: last ? last.holdMs : DEFAULT_TIMING.holdMs,
    gapMs: last ? last.gapMs : DEFAULT_TIMING.gapMs,
  });
  blurActiveElement();
  recording = null;
  hideBanner();
  clearInvalidFields();
  renderSteps();
  renderToggleKey();
  saveConfig();
}

/** 录制预设快捷键时的键盘处理：Esc 取消，Backspace / Delete 清除，其余按键设置快捷键。 */
function handlePresetHotkeyRecording(event) {
  const rec = recording;
  if (!rec) return;

  if (event.key === 'Escape') {
    cancelRecording();
    return;
  }

  if (event.key === 'Backspace' || event.key === 'Delete') {
    if (rec.scope === 'form') {
      recording = null;
      presetFormHotkey = null;
      presetFormHotkeyCleared = true;
      hideBanner();
      renderPresetFormHotkey();
    } else {
      clearPresetHotkeyForChip(rec.presetId);
    }
    return;
  }

  if (isModifierOnlyKey(event.key)) return;

  const key = keyFromKeyboardEvent(event);
  if (!key) {
    showBanner('error', '这个按键不能作为预设快捷键，请换一个（Esc 取消）。');
    return;
  }

  if (rec.scope === 'form') {
    const existing = findPresetByName(savedPresets, els.presetNameInput.value);
    const conflict = findHotkeyConflict(savedPresets, key, {
      excludePresetId: existing ? existing.id : null,
      steps: config.steps,
      toggleKey: config.toggleKey,
    });
    const message = describeHotkeyConflict(conflict, key, { ownStepsLabel: '当前序列' });
    if (message) {
      showBanner('error', message);
      return;
    }
    recording = null;
    presetFormHotkey = key;
    presetFormHotkeyCleared = false;
    hideBanner();
    els.presetHotkeyBtn.classList.remove('invalid');
    els.presetHotkeyBtn.removeAttribute('aria-invalid');
    renderPresetFormHotkey();
    return;
  }

  const preset = findPresetById(savedPresets, rec.presetId);
  if (!preset) {
    cancelRecording();
    return;
  }
  const result = setPresetHotkey(savedPresets, preset.id, key, { now: Date.now(), toggleKey: config.toggleKey });
  if (!result.ok) {
    showBanner('error', result.error || '这个按键不能作为预设快捷键，请换一个。');
    return;
  }
  savedPresets = result.list;
  recording = null;
  hideBanner();
  renderPresetBar();
  persistPresets()
    .then(() => {
      showBanner('success', `预设「${preset.name}」快捷键已设为「${key.label}」`, { autoHide: 3500 });
    })
    .catch((err) => {
      showBanner('error', `预设写入本地存储失败：${err && err.message ? err.message : '请重试'}`);
    });
}

function isEditableTarget(target) {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

async function triggerPresetHotkeyFromPopup(presetId) {
  if (initializing || busyMode !== null) return;
  hideBanner();
  try {
    // 弹窗内触发时由弹窗明确告诉后台目标标签页，避免后台在弹窗 / 其他窗口间猜错。
    const tab = await getActiveTab();
    if (!tab || !Number.isInteger(tab.id)) {
      showBanner('error', '找不到当前标签页，请切换到普通网页后重试。');
      return;
    }
    const res = await sendMessage({ type: 'PRESET_HOTKEY', presetId, tabId: tab.id });
    if (!res || !res.ok) {
      showBanner('error', (res && res.error) || '启动失败，请重试。');
      return;
    }
    if (res.state) applyRuntime(res.state);
  } catch (err) {
    showBanner('error', err && err.message ? err.message : '启动失败，请重试。');
  }
}

function onWindowKeyDown(event) {
  if (recording) {
    // 录制期间独占键盘输入，避免空格 / 回车 / Tab 等触发弹窗控件行为。
    event.preventDefault();
    event.stopImmediatePropagation();

    if (event.repeat) return;

    if (recording.type === 'presetHotkey') {
      handlePresetHotkeyRecording(event);
      return;
    }

    if (event.key === 'Escape') {
      cancelRecording();
      return;
    }

    if (isModifierOnlyKey(event.key)) {
      const hintText = '继续按下主键（可搭配 Ctrl / Shift / Alt）';
      if (recording.type === 'toggle') els.footerNote.textContent = hintText;
      else els.seqHint.textContent = hintText;
      return;
    }

    const key = keyFromKeyboardEvent(event);
    if (!key) {
      const errorText = '这个按键暂不支持，请换一个';
      if (recording.type === 'toggle') els.footerNote.textContent = errorText;
      else els.seqHint.textContent = errorText;
      return;
    }

    if (recording.type === 'toggle') {
      applyRecordedToggleKey(key);
      return;
    }

    applyRecordedKey(key);
    return;
  }

  // 预设保存 / 删除确认状态下按 Esc：退出该状态，不关闭弹窗、不影响运行。
  if (event.key === 'Escape' && (presetBarMode === 'save' || presetBarMode === 'confirmDelete')) {
    event.preventDefault();
    event.stopPropagation();
    cancelPresetInputs({ focusSave: true });
    return;
  }

  const isToggleEvent = keyMatchesEvent(config.toggleKey, event);

  // 运行中（或已暂停）在弹窗内按当前暂停 / 继续键：与页面内一致，切换暂停 / 继续，弹窗保持打开。
  if (isToggleEvent && runtime.active) {
    event.preventDefault();
    togglePauseFromPopup();
    return;
  }

  // 启动阶段在弹窗内按暂停 / 继续键或 Esc：取消启动并关闭弹窗。
  if ((isToggleEvent || event.key === 'Escape') && (runtime.starting || busyMode === 'starting')) {
    event.preventDefault();
    try {
      chrome.runtime.sendMessage({ type: 'STOP' }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {
      // 忽略关闭瞬间的连接异常。
    }
    window.close();
    return;
  }

  // 预设快捷键：弹窗处于列表态且焦点不在输入框时，按下即可启动 / 暂停 / 切换对应预设。
  if (presetBarMode === 'list' && busyMode === null && !isEditableTarget(event.target)) {
    const preset = savedPresets.find((item) => item.hotkey && keyMatchesEvent(item.hotkey, event));
    if (preset) {
      event.preventDefault();
      event.stopPropagation();
      triggerPresetHotkeyFromPopup(preset.id);
      return;
    }
  }
}

/* ----------------------------- 表单交互 ----------------------------- */

function onStepListInput(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  const index = Number(input.dataset.index);
  const field = input.dataset.field;
  if (!Number.isInteger(index) || !config.steps[index]) return;
  if (field !== 'holdMs' && field !== 'gapMs') return;

  hideBanner();
  const value = parseInputNumber(input.value);
  const range = field === 'holdMs' ? LIMITS.holdMs : LIMITS.gapMs;
  const wrap = input.closest('.step-field');
  if (isIntegerInRange(value, range)) {
    config.steps[index][field] = value;
    if (wrap) wrap.classList.remove('invalid');
    input.removeAttribute('aria-invalid');
    saveConfig();
  }
  updateRate();
}

function onStepListFocusIn(event) {
  const input = event.target;
  if (input instanceof HTMLInputElement && input.type === 'number') input.select();
}

function onStepListFocusOut(event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  const index = Number(input.dataset.index);
  const field = input.dataset.field;
  if (!Number.isInteger(index) || !config.steps[index]) return;
  if (field !== 'holdMs' && field !== 'gapMs') return;

  const value = parseInputNumber(input.value);
  const range = field === 'holdMs' ? LIMITS.holdMs : LIMITS.gapMs;
  const wrap = input.closest('.step-field');
  if (isIntegerInRange(value, range)) {
    input.value = String(value);
    config.steps[index][field] = value;
    if (wrap) wrap.classList.remove('invalid');
    input.removeAttribute('aria-invalid');
    saveConfig();
  } else if (wrap) {
    wrap.classList.add('invalid');
    input.setAttribute('aria-invalid', 'true');
  }
  updateRate();
}

function setRepeatMode(mode) {
  if (initializing || els.controls.disabled || repeatMode === mode) return;

  if (repeatMode === 'fixed') {
    const current = parseInputNumber(els.repeatInput.value);
    if (isIntegerInRange(current, { min: 1, max: LIMITS.repeatCount.max })) {
      lastFixedCount = current;
    }
  }

  repeatMode = mode;
  if (mode === 'infinite') config.repeatCount = 0;
  else config.repeatCount = lastFixedCount;

  els.countWrap.classList.remove('invalid');
  els.repeatInput.removeAttribute('aria-invalid');
  hideBanner();
  renderRepeat();
  saveConfig();
}

function onRepeatInput() {
  hideBanner();
  const value = parseInputNumber(els.repeatInput.value);
  if (isIntegerInRange(value, { min: 1, max: LIMITS.repeatCount.max })) {
    lastFixedCount = value;
    config.repeatCount = value;
    els.countWrap.classList.remove('invalid');
    els.repeatInput.removeAttribute('aria-invalid');
    saveConfig();
  }
}

function onRepeatBlur() {
  // 切换到“无限循环”会隐藏输入框，隐藏聚焦元素时触发的 blur 不应重新标红。
  if (repeatMode !== 'fixed') return;
  const value = parseInputNumber(els.repeatInput.value);
  if (isIntegerInRange(value, { min: 1, max: LIMITS.repeatCount.max })) {
    els.repeatInput.value = String(value);
    lastFixedCount = value;
    config.repeatCount = value;
    els.countWrap.classList.remove('invalid');
    els.repeatInput.removeAttribute('aria-invalid');
    saveConfig();
  } else {
    els.countWrap.classList.add('invalid');
    els.repeatInput.setAttribute('aria-invalid', 'true');
  }
}

function buildCandidateConfig() {
  const timing = collectStepsFromDom();
  return {
    steps: config.steps.map((step, index) => ({
      key: step.key,
      holdMs: timing[index].holdMs,
      gapMs: timing[index].gapMs,
    })),
    repeatCount: repeatMode === 'fixed' ? parseInputNumber(els.repeatInput.value) : 0,
    toggleKey: config.toggleKey,
  };
}

function showValidationErrors(errors) {
  clearInvalidFields();

  let focusTarget = null;
  const stepErrors = Array.isArray(errors.steps) ? errors.steps : [];
  stepErrors.forEach((stepErr, index) => {
    if (!stepErr || Object.keys(stepErr).length === 0) return;
    const row = els.stepList.querySelector(`.step[data-index="${index}"]`);
    if (!row) return;

    if (stepErr.key) {
      const keyBtn = row.querySelector('.step-key');
      if (keyBtn) {
        keyBtn.classList.add('invalid');
        keyBtn.setAttribute('aria-invalid', 'true');
        if (!focusTarget) focusTarget = keyBtn;
      }
    }
    for (const [fieldName, kind] of [['holdMs', 'hold'], ['gapMs', 'gap']]) {
      if (!stepErr[fieldName]) continue;
      const wrap = row.querySelector(`.step-field[data-field="${kind}"]`);
      const input = wrap ? wrap.querySelector('input') : null;
      if (wrap) wrap.classList.add('invalid');
      if (input) {
        input.setAttribute('aria-invalid', 'true');
        if (!focusTarget) focusTarget = input;
      }
    }
  });

  if (errors.toggleKey || stepErrors.some((err) => err && err.key && /暂停 \/ 继续键/.test(err.key))) {
    els.toggleKeyBtn.classList.add('invalid');
    els.toggleKeyBtn.setAttribute('aria-invalid', 'true');
  }

  if (errors.repeatCount) {
    els.countWrap.classList.add('invalid');
    els.repeatInput.setAttribute('aria-invalid', 'true');
    if (!focusTarget) focusTarget = els.repeatInput;
  }

  showBanner('error', firstValidationError(errors) || '请检查循环设置。');

  if (focusTarget) {
    focusTarget.focus();
    if (focusTarget instanceof HTMLInputElement) focusTarget.select();
  }
}

/* ----------------------------- 启动 / 停止 / 暂停 ----------------------------- */

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

async function handleStart() {
  if (initializing || busyMode !== null || runtime.active || runtime.starting) return;

  hideBanner();
  resetPresetBarMode();
  const hadRecording = Boolean(recording);
  recording = null;

  const validation = validateCurrentInputs();
  if (!validation.ok) {
    // 保留用户输入的错误值（只标红并提示），仅在结束录制状态时重绘步骤列表。
    if (hadRecording) renderSteps();
    showValidationErrors(validation.errors);
    return;
  }

  config = validation.config;
  if (repeatMode === 'fixed') lastFixedCount = config.repeatCount;
  clearInvalidFields();
  renderSteps();
  renderRepeat();
  saveConfig();

  setBusy('starting');
  try {
    const tab = await getActiveTab();
    if (!tab || !Number.isInteger(tab.id)) {
      throw new Error('找不到当前标签页，请切换到普通网页后重试。');
    }

    // 手动点击“开始循环”按普通任务处理；只有按下预设快捷键启动时才附带预设信息。
    const res = await sendMessage({ type: 'START', tabId: tab.id, config });
    if (!res || !res.ok) {
      busyMode = null;
      applyLock();
      renderStatus();
      renderAction();
      showBanner('error', (res && res.error) || '启动失败，请重试。');
      return;
    }

    busyMode = null;
    applyRuntime(res.state);
  } catch (err) {
    busyMode = null;
    applyLock();
    renderStatus();
    renderAction();
    showBanner('error', err && err.message ? err.message : '启动失败，请重试。');
  }
}

async function handleStop() {
  if (initializing || busyMode !== null) return;
  if (!runtime.active && !runtime.starting) return;

  setBusy('stopping');
  try {
    const res = await sendMessage({ type: 'STOP' });
    busyMode = null;
    if (res && res.state) {
      applyRuntime(res.state);
    } else {
      applyLock();
      renderStatus();
      renderAction();
      await refreshState();
    }
  } catch (err) {
    busyMode = null;
    applyLock();
    renderStatus();
    renderAction();
    showBanner('error', `停止失败：${err && err.message ? err.message : '请重试'}。`);
  }
}

async function handleResume() {
  if (initializing || busyMode !== null || !runtime.active || !runtime.paused) return;
  try {
    const res = await sendMessage({ type: 'RESUME' });
    if (res && res.state) applyRuntime(res.state);
  } catch (err) {
    showBanner('error', `继续失败：${err && err.message ? err.message : '请重试'}。`);
  }
}

async function togglePauseFromPopup() {
  if (busyMode !== null || !runtime.active) return;
  try {
    const res = await sendMessage({ type: 'TOGGLE_PAUSE' });
    if (res && res.state) applyRuntime(res.state);
  } catch (_) {
    // 忽略瞬时通信失败，下一轮轮询会同步状态。
  }
}

async function onAltClick() {
  if (initializing || busyMode !== null || !runtime.active) return;
  if (runtime.paused) {
    handleStop();
    return;
  }
  try {
    const res = await sendMessage({ type: 'PAUSE' });
    if (res && res.state) applyRuntime(res.state);
  } catch (err) {
    showBanner('error', `暂停失败：${err && err.message ? err.message : '请重试'}。`);
  }
}

function onActionClick() {
  if (initializing || busyMode !== null) return;
  if (runtime.active) {
    if (runtime.paused) handleResume();
    else handleStop();
  } else {
    handleStart();
  }
}

/* ------------------------------- 初始化 ------------------------------- */

function bindEvents() {
  els.stepList.addEventListener('click', onStepListClick);
  els.stepList.addEventListener('input', onStepListInput);
  els.stepList.addEventListener('focusin', onStepListFocusIn);
  els.stepList.addEventListener('focusout', onStepListFocusOut);
  els.addStepBtn.addEventListener('click', onAddStepClick);
  els.presets.addEventListener('click', onPresetClick);

  els.savePresetBtn.addEventListener('click', openPresetSaveForm);
  els.presetChips.addEventListener('click', onPresetChipsClick);
  els.presetForm.addEventListener('submit', onPresetFormSubmit);
  els.presetHotkeyBtn.addEventListener('click', startFormHotkeyRecording);
  els.presetCancelBtn.addEventListener('click', () => closePresetForm({ focusSave: true }));
  els.presetConfirmBtn.addEventListener('click', confirmDeletePreset);
  els.presetCancelDeleteBtn.addEventListener('click', () => cancelPresetInputs({ focusSave: true }));
  els.presetNameInput.addEventListener('input', onPresetNameInput);

  els.repeatInfinite.addEventListener('click', () => setRepeatMode('infinite'));
  els.repeatFixed.addEventListener('click', () => setRepeatMode('fixed'));
  els.repeatInput.addEventListener('input', onRepeatInput);
  els.repeatInput.addEventListener('blur', onRepeatBlur);
  els.repeatInput.addEventListener('focus', (event) => event.target.select());

  els.actionBtn.addEventListener('click', onActionClick);
  els.altBtn.addEventListener('click', onAltClick);
  els.toggleKeyBtn.addEventListener('click', onToggleKeyClick);
  els.toggleResetBtn.addEventListener('click', resetToggleKey);
  els.bannerClose.addEventListener('click', hideBanner);

  window.addEventListener('keydown', onWindowKeyDown, true);
  window.addEventListener('focus', onVisibilityOrFocus);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onVisibilityOrFocus();
  });
  window.addEventListener('pagehide', () => {
    if (pollTimer) clearInterval(pollTimer);
    if (bannerTimer) clearTimeout(bannerTimer);
  });
}

async function init() {
  buildPresets();
  bindEvents();

  await loadConfig();
  await loadPresets();
  renderSteps();
  renderRepeat();
  renderPresetFormHotkey();
  renderPresetBar();
  applyLock();
  renderStatus();
  renderAction();

  await refreshState();
  initializing = false;
  applyLock();
  renderAction();

  pollTimer = window.setInterval(refreshState, 200);
}

init();
