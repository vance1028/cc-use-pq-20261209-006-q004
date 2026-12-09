import { need } from '../lib/proof.js';

export const MEMORY_SAMPLE_LIMIT = 16 * 1024;
const budgetKeys = new Set(['memoryBytes']);

export function normalizeBudgets(value) {
  if (value === undefined) return { memoryBytes: MEMORY_SAMPLE_LIMIT };
  need(value !== null && typeof value === 'object' && !Array.isArray(value),
    'SCENARIO_BUDGET', '预算必须是对象');
  for (const key of Object.keys(value)) {
    need(budgetKeys.has(key), 'SCENARIO_BUDGET', '不识别的预算字段', 'budgets.' + key);
  }
  need(Number.isInteger(value.memoryBytes) && value.memoryBytes >= 0
    && value.memoryBytes <= MEMORY_SAMPLE_LIMIT,
  'SCENARIO_BUDGET', '内存样本预算须为 0 至 16 KiB 的整数', 'budgets.memoryBytes');
  return { memoryBytes: value.memoryBytes };
}

function sampleKey(offset, length, sha256) {
  return offset + ':' + length + ':' + sha256;
}

/**
 * 保存窗口和显式标记的字节留样。预算只统计每个不同样本首次保存的字节；
 * 同一偏移、长度和内容再次观察到时引用原留样，不重复占用。
 */
export class SampleStore {
  #entries = new Map();

  constructor(limit) {
    this.limit = limit;
    this.used = 0;
    this.storageBytes = 0;
    this.stored = 0;
    this.reused = 0;
    this.refused = 0;
    this.exhaustedAt = null;
  }

  retain(snapshot, tick) {
    const { offset, length, sha256 } = snapshot;
    const key = sampleKey(offset, length, sha256);
    const prior = this.#entries.get(key);
    if (prior) {
      this.reused += 1;
      return {
        offset, length, sha256, bytes: prior.bytes, retained: true,
        state: 'deduped', since: prior.firstTick,
      };
    }
    if (this.used + length > this.limit) {
      this.refused += 1;
      if (this.exhaustedAt === null) this.exhaustedAt = tick;
      return { offset, length, sha256, retained: false, state: 'budget', since: null };
    }
    const hex = Buffer.from(snapshot.bytes).toString('hex');
    this.#entries.set(key, { offset, length, sha256, bytes: hex, firstTick: tick });
    this.used += length;
    this.storageBytes += length;
    this.stored += 1;
    return { offset, length, sha256, bytes: hex, retained: true, state: 'stored', since: tick };
  }

  summary() {
    return {
      limitBytes: this.limit,
      usedBytes: this.used,
      storageBytes: this.storageBytes,
      stored: this.stored,
      reused: this.reused,
      refused: this.refused,
      exhaustedAt: this.exhaustedAt,
    };
  }
}
