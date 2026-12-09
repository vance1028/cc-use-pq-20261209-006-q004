import { canonical, need } from '../lib/proof.js';

const STATE_FIELDS = ['radio', 'manual', 'epoch', 'delivered', 'reboot'];
const MEMORY_CLASSES = ['confirmed', 'flipped', 'before-only', 'after-only', 'marked'];
const CLASSES_ALL = [
  'confirmed', 'flipped', 'before-only', 'after-only', 'marked', 'unretained', 'unsampled',
];

function same(a, b) {
  return canonical(a) === canonical(b);
}

function requests(row) {
  return row.requests.map(({ status, revision }) => [status, revision]);
}

function evidenceAt(sample) {
  if (!sample) return null;
  return sample.bus.map(entry => {
    if (entry.type !== 'send') return entry;
    return { type: entry.type, status: entry.status, revision: entry.revision };
  });
}

function retained(snapshot) {
  return snapshot && snapshot.retained !== false ? snapshot : null;
}

function byteAt(snapshot, offset) {
  return snapshot.bytes.slice((offset - snapshot.offset) * 2, (offset - snapshot.offset + 1) * 2);
}

function rolesAt(observation, offset) {
  const roles = {};
  const before = retained(observation.memory.before);
  const after = retained(observation.memory.after);
  if (before && offset >= before.offset && offset < before.offset + before.length) {
    roles.before = byteAt(before, offset);
  }
  if (after && offset >= after.offset && offset < after.offset + after.length) {
    roles.after = byteAt(after, offset);
  }
  const marks = observation.marks ?? [];
  for (const [index, mark] of marks.entries()) {
    const kept = mark.retained;
    if (!kept?.retained || !kept.bytes) continue;
    if (offset >= kept.offset && offset < kept.offset + kept.length) {
      roles['mark' + index] = byteAt(kept, offset);
    }
  }
  return roles;
}

/**
 * 比较两次执行在同一窗口、同一字节上共同拥有的留样角色。
 * 只有在同一角色（翻转前、帧内标记或翻转后）两侧都保留样本时才比较该字节；
 * 两侧共享角色上的值不同即凭样本确认的分歧，没有任何共享角色的字节记为未支持。
 */
function commonEvidence(base, candidate) {
  const a = base.observation;
  const b = candidate.observation;
  const left = a?.evidence;
  const right = b?.evidence;
  if (!left || !right || !left.observed || !right.observed) {
    return { kind: 'insufficient', channel: 'memory-observation' };
  }
  if (left.window.offset !== right.window.offset || left.window.length !== right.window.length) {
    return { kind: 'insufficient', channel: 'memory-layout' };
  }
  let comparable = 0;
  let unsupported = 0;
  const ranges = [];
  for (let offset = left.window.offset; offset < left.window.offset + left.window.length; offset += 1) {
    const x = rolesAt(a, offset);
    const y = rolesAt(b, offset);
    const shared = Object.keys(x).filter(role => Object.hasOwn(y, role));
    if (shared.length === 0) {
      unsupported += 1;
      continue;
    }
    comparable += 1;
    if (shared.some(role => x[role] !== y[role])) {
      const tail = ranges.at(-1);
      if (tail && tail.to === offset) tail.to += 1;
      else ranges.push({ from: offset, to: offset + 1 });
    }
  }
  if (comparable === 0) return { kind: 'insufficient', channel: 'memory-observation' };
  if (ranges.length > 0) return { kind: 'different', channel: 'memory', comparableBytes: comparable, unsupported, ranges };
  return { kind: 'same', channel: null, comparableBytes: comparable, unsupported };
}

function stageEvidence(base, candidate) {
  const a = base.observation;
  const b = candidate.observation;
  if (!a || !b || a.fault || b.fault) return { kind: 'insufficient', channel: 'execution' };
  for (const field of STATE_FIELDS) {
    need(a[field] === b[field], 'COMPARE_CONTEXT', '两次工位执行条件不同', { tick: base.tick, field });
  }
  const channels = [];
  if (!same(requests(a), requests(b))) channels.push({ channel: 'request', source: 'firmware' });
  if (!same(a.slots.after, b.slots.after)) channels.push({ channel: 'retention', source: 'firmware' });
  if (!same(evidenceAt(a), evidenceAt(b))) channels.push({ channel: 'bus', source: 'port' });
  if (a.screenAfter.status !== b.screenAfter.status || a.screenAfter.revision !== b.screenAfter.revision) {
    channels.push({ channel: 'visible-screen', source: 'display' });
  }
  const common = commonEvidence(base, candidate);
  if (common.kind === 'different') channels.push({ channel: 'memory', source: 'sample' });
  if (channels.length === 0) return common.kind === 'same' ? { kind: 'same', channel: null } : common;
  const sample = channels.find(entry => entry.source === 'sample');
  const first = sample ?? channels[0];
  return {
    kind: 'different',
    channel: first.channel,
    source: first.source,
    sampleConfirmed: Boolean(sample),
    portOnly: !sample,
    comparableBytes: common.comparableBytes ?? 0,
    unsupported: common.unsupported ?? 0,
  };
}

function screenMeaning(base, candidate) {
  if (!base.observation || !candidate.observation || base.observation.fault || candidate.observation.fault) return 'unavailable';
  if (base.focus === 'confirmed' && candidate.focus !== 'confirmed') return 'regressed';
  if (base.focus !== 'confirmed' && candidate.focus === 'confirmed') return 'recovered';
  if (base.focus === 'confirmed' && candidate.focus === 'confirmed') return 'confirmed';
  return 'unconfirmed';
}

function sourceLink(row) {
  return {
    focus: row.focus,
    screen: row.observed,
    attempted: row.attempted,
    acknowledgement: row.observation?.acknowledgement ?? null,
  };
}

function memoryPair(base, candidate) {
  const a = base.observation?.evidence;
  const b = candidate.observation?.evidence;
  if (!a || !b) return { state: 'unavailable' };
  const counts = {};
  for (const name of CLASSES_ALL) counts[name] = a.counts[name] + b.counts[name];
  return {
    state: 'available',
    window: a.window,
    counts,
    baseline: a.counts,
    candidate: b.counts,
  };
}

function describeBase(row) {
  return {
    tick: row.tick,
    evidence: row.focus === 'unobserved' ? null : row.observation?.evidence ?? null,
    observed: row.observed,
    attempted: row.attempted,
    focus: row.focus,
  };
}

function compareOne(base, candidate) {
  need(base.tick === candidate.tick && same(base.expectation, candidate.expectation),
    'COMPARE_CONTEXT', '报告对同一场景的时刻或判据不同');
  return {
    tick: base.tick,
    evidence: stageEvidence(base, candidate),
    memoryEvidence: memoryPair(base, candidate),
    screen: screenMeaning(base, candidate),
    expected: base.expectation,
    baseline: sourceLink(base),
    candidate: sourceLink(candidate),
    byteEvidence: {
      baseline: describeBase(base),
      candidate: describeBase(candidate),
    },
  };
}

export function contrastReports(baseline, candidate) {
  need(baseline.scenario.digest === candidate.scenario.digest
    && baseline.records.length === candidate.records.length
    && baseline.artifact.abi === candidate.artifact.abi,
  'COMPARE_CONTEXT', '需要相同的场站、场景及 ABI');
  const changes = baseline.records.map((row, index) => compareOne(row, candidate.records[index]));
  const totals = { regressed: 0, recovered: 0, confirmed: 0, unconfirmed: 0, unavailable: 0 };
  const samples = { memoryConfirmed: 0, memoryOnlyGaps: 0 };
  let firstEvidence = null;
  let firstSample = null;
  let firstPort = null;
  let firstVisible = null;
  let excluded = 0;
  let sampleConfirmed = 0;
  let portOnly = 0;
  for (const change of changes) {
    totals[change.screen] += 1;
    if (change.evidence.kind !== 'insufficient' && change.evidence.source === 'sample') samples.memoryConfirmed += 1;
    if (change.evidence.kind === 'different' && change.evidence.source !== 'sample'
      && change.memoryEvidence.state !== 'available') samples.memoryOnlyGaps += 1;
    if (change.evidence.kind === 'insufficient') {
      excluded += 1;
      continue;
    }
    if (change.evidence.kind !== 'different') continue;
    if (!firstEvidence) firstEvidence = { tick: change.tick, channel: change.evidence.channel };
    if (change.evidence.sampleConfirmed) {
      sampleConfirmed += 1;
      if (!firstSample) firstSample = {
        tick: change.tick, channel: 'memory', bytes: change.evidence.comparableBytes,
        unsupported: change.evidence.unsupported,
      };
    } else {
      portOnly += 1;
      if (!firstPort) firstPort = {
        tick: change.tick, channel: change.evidence.channel, source: change.evidence.source,
      };
    }
  }
  for (const change of changes) {
    if (!firstVisible && ['regressed', 'recovered'].includes(change.screen)) {
      firstVisible = { tick: change.tick, state: change.screen };
    }
  }
  return {
    scenario: baseline.scenario,
    baseline: { report: baseline.digest, artifact: baseline.artifact },
    candidate: { report: candidate.digest, artifact: candidate.artifact },
    summary: {
      ...totals,
      firstEvidence,
      firstSampleConfirmed: firstSample,
      firstPortOnly: firstPort,
      sampleConfirmed,
      portOnly,
      firstVisible,
      excluded,
      samples,
    },
    changes,
  };
}
