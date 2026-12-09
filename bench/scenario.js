import { identity, need, readJson } from '../lib/proof.js';
import { normalizeBudgets } from './sampling.js';

export const SCENARIO_LIMIT = 512 * 1024;
export const MAX_STEPS = 800;
export const MAX_REVISION = 0x3ffffffe;
export const STATUS = Object.freeze({ unknown: 0, closed: 1, open: 2, night: 3 });
export const STATUS_NAME = Object.freeze(Object.fromEntries(Object.entries(STATUS).map(([key, value]) => [value, key])));
export const PORT = Object.freeze({
  network: 0, revision: 1, bulletin: 2, lease: 3, manual: 4, tick: 5, active: 6, ack: 7,
});
export const ACK = Object.freeze({ none: 0, current: 1, previous: 2, rejected: 3 });

const stationName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/u;
const frameKeys = new Set(['tick', 'radio', 'bulletin', 'manual', 'reboot', 'ack', 'flash', 'observe', 'sequential']);
const headKeys = new Set(['schema', 'station', 'name', 'frames', 'slots', 'budgets']);
const bulletinKeys = new Set(['revision', 'status', 'expires']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numeric(value, lower, upper) {
  return Number.isInteger(value) && lower <= value && value <= upper;
}

function keysAre(value, known, location) {
  need(isObject(value), 'SCENARIO_FIELD', '字段必须是对象', location);
  for (const key of Object.keys(value)) {
    need(known.has(key), 'SCENARIO_FIELD', '不识别的字段', location + '.' + key);
  }
}

function normalizeBulletin(value, at) {
  keysAre(value, bulletinKeys, at);
  need(numeric(value.revision, 1, MAX_REVISION), 'SCENARIO_BULLETIN', '通知版号不合规', at);
  need(['closed', 'open', 'night'].includes(value.status), 'SCENARIO_BULLETIN', '通知显示状态不合规', at);
  need(numeric(value.expires, 0, MAX_REVISION), 'SCENARIO_BULLETIN', '有效期不是合法工位时刻', at);
  return { revision: value.revision, status: STATUS[value.status], expires: value.expires };
}

function normalizeFrame(frame, index, previousTick) {
  const at = 'frames[' + index + ']';
  keysAre(frame, frameKeys, at);
  need(numeric(frame.tick, 0, MAX_REVISION) && frame.tick > previousTick, 'SCENARIO_TIME', '时刻必须严格递增', at);
  const result = { tick: frame.tick };
  if (Object.hasOwn(frame, 'radio')) {
    need(typeof frame.radio === 'boolean', 'SCENARIO_FIELD', '无线状态必须是布尔值', at);
    result.radio = frame.radio;
  }
  if (Object.hasOwn(frame, 'manual')) {
    need(typeof frame.manual === 'boolean', 'SCENARIO_FIELD', '手动闭场状态必须是布尔值', at);
    result.manual = frame.manual;
  }
  if (Object.hasOwn(frame, 'bulletin')) {
    result.bulletin = normalizeBulletin(frame.bulletin, at + '.bulletin');
  }
  if (Object.hasOwn(frame, 'reboot')) {
    need(typeof frame.reboot === 'boolean', 'SCENARIO_FIELD', '复电事件必须是布尔值', at);
    result.reboot = frame.reboot;
  }
  if (Object.hasOwn(frame, 'ack')) {
    need(Object.hasOwn(ACK, frame.ack) && typeof frame.ack === 'string', 'SCENARIO_ACK', '应答口径无效', at);
    result.ack = frame.ack;
  } else {
    result.ack = 'current';
  }
  if (Object.hasOwn(frame, 'flash')) {
    need(frame.flash === 'writable' || frame.flash === 'readonly', 'SCENARIO_FLASH', '槽位写入模式无效', at);
    result.flash = frame.flash;
  } else {
    result.flash = 'writable';
  }
  if (Object.hasOwn(frame, 'observe')) {
    need(typeof frame.observe === 'boolean', 'SCENARIO_FIELD', '观察开关必须是布尔值', at);
    result.observe = frame.observe;
  } else {
    result.observe = true;
  }
  if (Object.hasOwn(frame, 'sequential')) {
    need(numeric(frame.sequential, 1, MAX_STEPS), 'SCENARIO_FIELD', '连续轮询帧数须为 1 至 800 的整数', at);
    result.sequential = frame.sequential;
  }
  return result;
}

function normalizeSlots(slots) {
  if (slots === undefined) return [0, 0, 0, 0];
  need(Array.isArray(slots) && slots.length === 4, 'SCENARIO_SLOTS', '槽位快照须恰好四项');
  need(slots.every(value => numeric(value, -0x80000000, 0x7fffffff)), 'SCENARIO_SLOTS', '槽位快照值超出范围');
  return [...slots];
}

export function normalizeScenario(value) {
  keysAre(value, headKeys, 'scenario');
  need(value.schema === 1, 'SCENARIO_VERSION', '不支持此场景版本');
  need(
    typeof value.station === 'string' && stationName.test(value.station)
      && typeof value.name === 'string' && stationName.test(value.name),
    'SCENARIO_ID', '场站或场景标识无效',
  );
  need(Array.isArray(value.frames) && value.frames.length >= 1 && value.frames.length <= MAX_STEPS,
    'SCENARIO_LIMIT', '场景帧数超出限制');
  const budgets = normalizeBudgets(value.budgets);
  let last = -1;
  const frames = [];
  for (const [index, frame] of value.frames.entries()) {
    const normalized = normalizeFrame(frame, index, last);
    const repeat = normalized.sequential ?? 1;
    delete normalized.sequential;
    for (let step = 0; step < repeat; step += 1) {
      const tick = normalized.tick + step;
      need(tick <= MAX_REVISION, 'SCENARIO_TIME', '连续轮询越过时刻上限', 'frames[' + index + ']');
      need(tick > last, 'SCENARIO_TIME', '时刻必须严格递增', 'frames[' + index + ']');
      const row = { ...normalized, tick };
      if (step > 0) delete row.bulletin;
      need(frames.length < MAX_STEPS, 'SCENARIO_LIMIT', '展开连续轮询后帧数超出限制', 'frames[' + index + ']');
      frames.push(row);
      last = tick;
    }
  }
  const scenario = {
    schema: 1, name: value.name, station: value.station, slots: normalizeSlots(value.slots), budgets, frames,
  };
  return { ...scenario, digest: identity(scenario) };
}

export async function loadScenario(path) {
  return normalizeScenario(await readJson(path, SCENARIO_LIMIT));
}
