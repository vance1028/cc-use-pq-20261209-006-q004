const CLASSES = [
  'confirmed', 'flipped', 'before-only', 'after-only', 'marked', 'unretained', 'unsampled',
];

function sampleOf(snapshot) {
  if (!snapshot || snapshot.retained !== true || !snapshot.bytes) return null;
  return snapshot;
}

function covers(sample, offset) {
  return sample && offset >= sample.offset && offset < sample.offset + sample.length;
}

function valueAt(sample, offset) {
  return sample.bytes.slice((offset - sample.offset) * 2, (offset - sample.offset + 1) * 2);
}

function push(segments, from, to, kind) {
  const tail = segments.at(-1);
  if (tail && tail.kind === kind && tail.to === from) tail.to = to;
  else segments.push({ from, to, kind });
}

function layersOf(row) {
  const layers = [];
  const before = sampleOf(row.memory?.before);
  if (before) {
    layers.push({ role: 'before', offset: before.offset, length: before.length, bytes: before.bytes });
  }
  for (const mark of row.marks ?? []) {
    const kept = mark.retained;
    if (!kept?.retained || !kept.bytes) continue;
    layers.push({ role: 'mark', tag: mark.tag, offset: kept.offset, length: kept.length, bytes: kept.bytes });
  }
  const after = sampleOf(row.memory?.after);
  if (after) {
    layers.push({ role: 'after', offset: after.offset, length: after.length, bytes: after.bytes });
  }
  return layers;
}

/**
 * 按照留样和宿主标记，把声明窗口内的每个字节归入证据类别：
 * confirmed   至少两个时刻（翻转前、逐次标记或翻转后）留样覆盖且值一致；
 * flipped     多个时刻留样覆盖且值不同，可确认该字节确曾出现过翻转（包括帧内回摆）；
 * before-only 只有翻转前留样覆盖，翻转后因预算没有证据；
 * after-only  只有翻转后留样覆盖，翻转前因预算没有证据；
 * marked      只有帧内显式标记的留样覆盖，缺少前后对照；
 * unretained  固件请求观察但预算未保留，明确无证据；
 * unsampled   窗口内从未请求也未保留，明确无证据。
 * 全部类别按窗口顺序连续覆盖，调用者可据此核对哪些字节确曾被观察到、哪些范围没有证据。
 * 每个翻转按采样顺序列出各时刻的值，用于核对短暂翻转发生的字节。
 */
export function byteEvidence(row, window) {
  if (!row) return null;
  const span = window;
  const budget = row.sampling?.budget ?? null;
  const marks = row.marks ?? [];
  const withheld = marks
    .filter(mark => mark.retained && !mark.retained.retained)
    .map(({ offset, length, tag }) => ({ offset, length, tag }));
  const layers = layersOf(row);
  const counts = Object.fromEntries(CLASSES.map(name => [name, 0]));
  const segments = [];
  const flips = [];
  let flip = null;

  for (let offset = span.offset; offset < span.offset + span.length; offset += 1) {
    const covering = layers.filter(layer => covers(layer, offset));
    const seen = covering.map(layer => valueAt(layer, offset));
    const distinct = new Set(seen);
    let kind;
    if (seen.length === 0) {
      kind = withheld.some(mark => covers(mark, offset)) ? 'unretained' : 'unsampled';
    } else if (seen.length === 1) {
      kind = { before: 'before-only', after: 'after-only', mark: 'marked' }[covering[0].role];
    } else {
      kind = distinct.size > 1 ? 'flipped' : 'confirmed';
    }
    counts[kind] += 1;
    push(segments, offset, offset + 1, kind);
    if (kind === 'flipped') {
      if (flip?.to === offset) flip.to += 1;
      else {
        flip = { from: offset, to: offset + 1, values: seen };
        flips.push(flip);
      }
    }
  }

  return {
    tick: row.tick,
    window: { offset: span.offset, length: span.length },
    observed: layers.length > 0,
    budget,
    samples: layers.map(({ role, tag, offset, length }) => ({
      role, ...(tag === undefined ? {} : { tag }), from: offset, to: offset + length,
    })),
    counts,
    segments,
    flips,
    withheld,
    unretainedBytes: counts.unretained + counts.unsampled,
  };
}
