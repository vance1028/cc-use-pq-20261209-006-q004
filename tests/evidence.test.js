import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firmware, longShift, shortFault, night, scene } from '../fixtures/firmware.js';
import { parseImage } from '../image/wasm.js';
import { normalizeScenario, MAX_STEPS, MAX_REVISION } from '../bench/scenario.js';
import { MEMORY_SAMPLE_LIMIT, normalizeBudgets, SampleStore } from '../bench/sampling.js';
import { operate } from '../bench/run.js';
import { inspectRun } from '../inspection/observations.js';
import { contrastReports } from '../inspection/contrast.js';
import { locate, viewTimeline } from '../inspection/timeline.js';
import { handover } from '../inspection/handover.js';

const execute = async (mode, input, opt) => {
  const image = parseImage(firmware(mode));
  const scenario = normalizeScenario(input);
  return inspectRun(image, scenario, await operate(image, scenario, opt));
};

const totals = frames => frames.reduce((sum, frame) => sum + (frame.sequential ?? 1), 0);

test('连续轮询展开为独立的无通知时刻并保留帧数上限', () => {
  const scenario = normalizeScenario(scene('poll', [
    { tick: 2, bulletin: night(7, 40), sequential: 3 },
    { tick: 5, observe: false, sequential: 2 },
  ]));
  assert.equal(scenario.frames.length, 5);
  assert.deepEqual(scenario.frames.map(frame => frame.tick), [2, 3, 4, 5, 6]);
  assert.equal(scenario.frames[0].bulletin.revision, 7);
  assert.ok(scenario.frames.slice(1, 5).every(frame => frame.bulletin === undefined));
  assert.equal(scenario.frames[4].observe, false);
  assert.deepEqual(scenario.budgets, { memoryBytes: MEMORY_SAMPLE_LIMIT });
  assert.throws(
    () => normalizeScenario(scene('too-long', [{ tick: 0, sequential: MAX_STEPS + 1 }])),
    { code: 'SCENARIO_FIELD' },
  );
  assert.throws(
    () => normalizeScenario(scene('expanded', [{ tick: MAX_REVISION - 1, sequential: 3 }])),
    { code: 'SCENARIO_TIME' },
  );
  assert.throws(() => normalizeScenario(scene('zero', [{ tick: 0, sequential: 0 }])), { code: 'SCENARIO_FIELD' });
  const over = scene('over', [{ tick: 0, sequential: 500 }, { tick: 500, sequential: 500 }]);
  assert.equal(totals(over.frames), 1000);
  assert.throws(() => normalizeScenario(over), { code: 'SCENARIO_LIMIT' });
});

test('留样预算按不同样本首次保存的字节计量并可被场景收紧', () => {
  assert.deepEqual(normalizeBudgets(undefined), { memoryBytes: MEMORY_SAMPLE_LIMIT });
  assert.deepEqual(normalizeBudgets({ memoryBytes: 0 }), { memoryBytes: 0 });
  assert.throws(() => normalizeBudgets({ memoryBytes: MEMORY_SAMPLE_LIMIT + 1 }), { code: 'SCENARIO_BUDGET' });
  assert.throws(() => normalizeBudgets({ memoryBytes: -1 }), { code: 'SCENARIO_BUDGET' });
  assert.throws(() => normalizeBudgets({ diskBytes: 1 }), { code: 'SCENARIO_BUDGET' });
  const store = new SampleStore(16);
  const snapshot = bytes => ({
    offset: 0, length: bytes.length / 2, sha256: bytes, bytes: Buffer.from(bytes, 'hex'),
  });
  assert.equal(store.retain(snapshot('00'.repeat(16)), 1).state, 'stored');
  assert.equal(store.retain(snapshot('00'.repeat(16)), 2).state, 'deduped');
  assert.equal(store.retain(snapshot('11'.repeat(16)), 3).state, 'budget');
  assert.equal(store.used, 16);
  assert.equal(store.storageBytes, 16);
  assert.equal(store.summary().exhaustedAt, 3);
  const wide = new SampleStore(MEMORY_SAMPLE_LIMIT);
  wide.retain({ offset: 0, length: 256, sha256: 'x', bytes: Buffer.alloc(256) }, 1);
  assert.equal(wide.used, 256);
});

test('长场次在接近帧数上限时保留端口、画面与取证时序', async () => {
  const input = longShift();
  const report = await execute('retained', input);
  assert.equal(report.records.length, 780);
  assert.equal(report.scenario.frameCount, 780);
  assert.equal(report.stopped, null);
  const sampling = report.summary.sampling;
  assert.ok(sampling.budget.limitBytes <= MEMORY_SAMPLE_LIMIT);
  assert.ok(sampling.budget.usedBytes <= MEMORY_SAMPLE_LIMIT);
  assert.ok(sampling.budget.usedBytes + sampling.budget.storageBytes <= MEMORY_SAMPLE_LIMIT + 16);
  assert.equal(sampling.budget.refused, 0);
  assert.ok(sampling.budget.reused > 700);
  for (const row of report.records) {
    assert.equal(row.observation.bus.length, row.observation.bus.length);
    assert.ok(row.observation.acknowledgement);
    assert.ok(row.observation.requests);
  }
  const page = viewTimeline(report, { start: 460, limit: 3, details: true });
  assert.deepEqual(page.rows.map(row => row.tick), [460, 461, 462]);
  assert.equal(page.rows[0].observation.evidence.counts.confirmed, 16);
  assert.equal(report.summary.counts.unobserved, 0);
  const last = report.records.at(-1);
  assert.equal(last.observation.evidence.counts.confirmed, 16);
  const requestWindow = report.records.find(row => row.tick === 2);
  assert.ok(requestWindow.observation.requests.length > 0);
  assert.equal(requestWindow.observation.acknowledgement.kind, 'applied');
  assert.ok(report.summary.sampling.budget.stored <= 4);
});

test('长场次逐字节区分已确认、翻转和没有证据的窗口', async () => {
  const input = longShift();
  const report = await execute('retained', input);
  const edge = report.records.find(row => row.tick === 487);
  assert.equal(edge.observation.epoch, 1);
  assert.equal(edge.observation.memory.after, null);
  assert.equal(edge.observation.memory.delta.state, 'not-observed');
  assert.deepEqual(edge.observation.evidence.counts, {
    confirmed: 0, flipped: 0, 'before-only': 0, 'after-only': 0,
    marked: 0, unretained: 0, unsampled: 16,
  });
  assert.equal(edge.observation.evidence.observed, false);
  const recovery = report.records.find(row => row.tick === 488);
  assert.equal(recovery.observation.evidence.counts['after-only'], 0);
  assert.equal(recovery.observation.evidence.counts.confirmed, 16);
  const steady = report.records.find(row => row.tick === 489);
  assert.equal(steady.observation.evidence.counts.confirmed, 16);
  const blackout = report.records.find(row => row.tick === 123);
  assert.deepEqual(blackout.observation.evidence.counts, {
    confirmed: 0, flipped: 0, 'before-only': 0, 'after-only': 0,
    marked: 0, unretained: 0, unsampled: 16,
  });
  assert.equal(report.summary.evidence.framesWithGaps, 2);
  assert.equal(report.summary.evidence.unsupportedBytes, 32);
});

test('短故障场景核对翻转前后哪些字节有证据、哪些范围因预算没有证据', async () => {
  const report = await execute('retained', shortFault(64));
  const seed = report.records.find(row => row.tick === 1);
  assert.equal(seed.observation.evidence.counts.flipped, 4);
  assert.deepEqual(seed.observation.evidence.flips, [
    { from: 0, to: 1, values: ['00', '0b'] },
    { from: 4, to: 5, values: ['00', '03'] },
    { from: 8, to: 9, values: ['00', '28'] },
    { from: 12, to: 13, values: ['00', '03'] },
  ]);
  const blackout = report.records.find(row => row.tick === 5);
  assert.equal(blackout.observation.evidence.counts.unsampled, 16);
  assert.equal(blackout.observation.evidence.unretainedBytes, 16);
  const flip = report.records.find(row => row.tick === 6);
  assert.deepEqual(flip.observation.evidence.counts,
    { confirmed: 15, flipped: 1, 'before-only': 0, 'after-only': 0, marked: 0, unretained: 0, unsampled: 0 });
  assert.deepEqual(flip.observation.evidence.flips, [{ from: 12, to: 13, values: ['03', '01'] }]);
  const again = report.records.find(row => row.tick === 11);
  assert.equal(again.observation.evidence.counts.unsampled, 16);
  const after = report.records.find(row => row.tick === 13);
  assert.equal(after.observation.evidence.counts.confirmed, 16);
  assert.equal(report.summary.sampling.budget.refused, 0);
  assert.equal(report.summary.sampling.budget.usedBytes, 48);
  const located = locate(report, 6);
  assert.equal(located.byteEvidence.counts.flipped, 1);
  assert.equal(located.sampling.retained.before, true);
});

test('预算截断时上下文与窗口样本分别记为保留和缺失', async () => {
  const report = await execute('retained', shortFault(16));
  assert.equal(report.summary.sampling.budget.usedBytes, 16);
  assert.equal(report.summary.sampling.budget.refused, 29);
  assert.equal(report.summary.sampling.budget.exhaustedAt, 1);
  assert.equal(report.summary.sampling.budget.storageBytes, 16);
  const one = report.records.find(row => row.tick === 1);
  assert.equal(one.observation.memory.before.retained, true);
  assert.equal(one.observation.memory.after.retained, false);
  assert.equal(one.observation.memory.after.bytes, null);
  assert.equal(one.observation.evidence.counts['before-only'], 16);
  assert.equal(one.observation.evidence.counts['after-only'], 0);
  const two = report.records.find(row => row.tick === 2);
  assert.equal(two.observation.evidence.counts.unsampled, 16);
  assert.equal(report.summary.evidence.unsupportedBytes, 192);
  assert.equal(report.summary.evidence.framesWithGaps, 12);
  const context = viewTimeline(report, { limit: 3 });
  assert.deepEqual(context.rows.map(row => row.evidence.unretainedBytes), [0, 16, 16]);
  assert.equal(context.rows[0].evidence.counts['before-only'], 16);
});

test('两版同场景比较指出凭样本确认的分歧与仅有端口证据的分歧', async () => {
  const input = shortFault(64);
  const [fixed, old] = await Promise.all([
    execute('retained', input), execute('volatile', input),
  ]);
  const comparison = contrastReports(fixed, old);
  assert.equal(comparison.summary.firstEvidence.channel, 'retention');
  assert.equal(comparison.summary.firstPortOnly.channel, 'retention');
  assert.equal(comparison.summary.firstPortOnly.source, 'firmware');
  assert.equal(comparison.summary.sampleConfirmed, 0);
  assert.equal(comparison.summary.portOnly, comparison.changes.filter(row => row.evidence.kind === 'different').length);
  const first = comparison.changes[0];
  assert.equal(first.evidence.sampleConfirmed, false);
  assert.equal(first.evidence.portOnly, true);
  assert.equal(first.memoryEvidence.state, 'available');
  assert.equal(first.byteEvidence.baseline.evidence.counts.flipped, 4);
  assert.equal(first.byteEvidence.candidate.evidence.counts.flipped, 4);

  const forged = structuredClone(old);
  for (const row of forged.records) {
    if (row.tick === 2) {
      row.observation.memory.before.bytes = '01'.repeat(16);
      row.observation.memory.before.sha256 = 'f'.repeat(64);
      row.observation.memory.before.sample = { sha256: 'f'.repeat(64), since: 1 };
    }
  }
  const result = contrastReports(fixed, forged);
  assert.equal(result.summary.sampleConfirmed, 1);
  assert.equal(result.summary.firstSampleConfirmed.tick, 2);
  assert.equal(result.changes[1].evidence.source, 'sample');
  assert.equal(result.changes[1].evidence.channel, 'memory');
  assert.ok(result.summary.portOnly >= 1);
});

test('交接与复验保留样本证据与帧内回摆', async () => {
  const input = longShift();
  const report = await execute('retained', input);
  const shift = handover(report, { start: 360, end: 500 });
  assert.deepEqual(shift.counts, { matched: 3 });
  const gap = report.records.find(row => row.tick === 487);
  assert.ok(gap.observation.evidence.unretainedBytes > 0);
  assert.deepEqual(gap.observation.evidence.counts, {
    confirmed: 0, flipped: 0, 'before-only': 0, 'after-only': 0,
    marked: 0, unretained: 0, unsampled: 16,
  });

  const flip = report.records.find(row => row.tick === 1);
  assert.equal(flip.observation.evidence.counts.flipped, 5);
  assert.equal(flip.observation.evidence.counts.confirmed, 11);
  assert.equal(flip.observation.evidence.flips[0].from, 0);
  assert.equal(flip.observation.memory.before.retained, true);
});
