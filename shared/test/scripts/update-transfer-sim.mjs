// Node 24, offline. Compare one parallel startup race with keeping the regional source.
// Rates are bytes/s. A network event changes goodput even across new requests. Each
// request pays first-byte latency again. No cache, competing flows or delta gap costs.
import assert from 'node:assert/strict';
import { preferMirror, transferPolicy } from '../../electron/backend/transferPolicy.ts';

const MiB = 1024 ** 2;
function link(delay, rate, after = rate, change = 0) {
  function finish(start, size) {
    const first = start + delay;
    const before = Math.min(size, rate * Math.max(0, change - first));
    return first + before / rate + (size - before) / after;
  }
  function received(time) {
    const before = Math.max(0, Math.min(time, change) - delay);
    const later = Math.max(0, time - Math.max(change, delay));
    return Math.floor(before * rate + later * after + 1e-6);
  }
  return { finish, received };
}

function scenarios(seed, sizes, repeats, stress = false) {
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const range = (min, max) => min + random() * (max - min);
  const cases = [];
  for (let i = 0; i < repeats * sizes.length; i++) {
    const size = sizes[i % sizes.length];
    const fast = range(2e6, 18e6);
    const mid = range(400e3, 1.8e6);
    const slow = range(35e3, 220e3);
    const near = range(0.03, 0.22);
    const far = range(0.25, 1.3);
    const event = stress ? range(2.01, 10) : range(0.15, 3);
    const profiles = stress
      ? {
          'post-probe recovery': [link(near, slow, fast, event), link(near, mid)],
          'post-probe throttle': [link(near, mid), link(near, fast, slow, event)],
          'post-probe reversal': [link(near, slow, fast, event), link(far, fast, slow, event)],
        }
      : {
          'primary fast': [link(near, fast), link(far, slow)],
          'mirror fast': [link(near, slow), link(far, fast)],
          'fast pair': [link(near, fast), link(far, fast * range(1, 3))],
          'slow pair': [link(near, slow), link(far, slow * range(0.92, 1.08))],
          'slow uneven': [link(near, slow), link(far, slow * range(1.6, 3))],
          'same path': [link(near, mid), link(near, mid)],
          'late primary': [link(far, fast), link(near, mid)],
          'late mirror': [link(near, mid), link(far, fast)],
          'both delayed': [link(3, mid), link(4, fast)],
          'primary recovery': [link(near, slow, fast, event), link(near, mid)],
          'mirror spike': [link(near, mid), link(near, fast, mid / 3, event)],
          'both variable': [
            link(near, mid * range(0.02, 3), mid, event),
            link(near, mid * range(0.02, 3), mid, event),
          ],
          'route reverses': [link(near, fast, slow, 20), link(far, slow, fast, 20)],
        };
    for (const [name, [primary, mirror]] of Object.entries(profiles)) {
      cases.push({ name, size, primary, mirror, baseline: primary.finish(0, size) });
    }
  }
  return cases;
}

function run(cases, policy) {
  const { probeBytes, probeTimeoutMs, minFileBytes } = policy;
  let logRatio = 0,
    bytes = 0,
    delay = 0,
    chosen = 0,
    wrong = 0,
    slower10 = 0;
  const times = [];
  for (const { size, primary, mirror, baseline } of cases) {
    let time = baseline;
    if (size >= minFileBytes) {
      const stop = Math.min(
        probeTimeoutMs / 1000,
        primary.finish(0, probeBytes),
        mirror.finish(0, probeBytes),
      );
      const a = primary.received(stop),
        b = mirror.received(stop);
      const alternate = preferMirror(a, b, policy);
      time = (alternate ? mirror : primary).finish(stop, size);
      if (alternate) {
        chosen++;
        if (time > primary.finish(stop, size)) wrong++;
      }
      bytes += a + b;
      delay += stop;
    }
    logRatio += Math.log(time / baseline);
    if (time > baseline * 1.1) slower10++;
    times.push(time);
  }
  const n = cases.length;
  return {
    score: logRatio / n,
    times,
    chosen,
    wrong,
    slower10,
    avgKiB: bytes / n / 1024,
    avgMs: (delay * 1000) / n,
  };
}

// Rank by geometric mean of paired completion-time ratios so one huge, slow
// download cannot dominate. Bound the two discarded samples to 1/8 of a file.
const training = scenarios(
  0x85a7,
  [1, 2, 4, 8, 16, 32, 96, 256, 512, 1400].map((n) => n * MiB),
  24,
);
let best = { score: 0 };
for (const probeBytes of [128, 256, 512, 1024].map((n) => n * 1024)) {
  for (const minFileBytes of [2, 4, 8, 16, 32].map((n) => n * MiB)) {
    if (minFileBytes < 16 * probeBytes) continue;
    for (const probeTimeoutMs of [750, 1000, 1250, 1500, 1750, 2000]) {
      for (const minLeadRatio of [1.1, 1.2, 1.3, 1.5]) {
        const policy = { probeBytes, minFileBytes, probeTimeoutMs, minLeadRatio };
        const { score } = run(training, policy);
        if (score < best.score) best = { policy, score };
      }
    }
  }
}
console.log('Training', training.length, best);

// New seed and byte counts from the component catalog, Mac delta and full ZIP.
const samples = [
  84_970_314, 219_148_062, 293_995_127, 647_077_933, 713_276_200, 946_306_488, 1_494_662_031,
];
const test = scenarios(0xda3b, samples, 64);
function report(cases) {
  const before = cases.map((c) => c.baseline);
  const { score, times, ...rest } = run(cases, best.policy);
  const mean = (values) => values.reduce((a, b) => a + b) / values.length;
  const p95 = (values) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
  const row = {
    n: cases.length,
    meanBefore: mean(before),
    meanAfter: mean(times),
    savedPct: (1 - mean(times) / mean(before)) * 100,
    geometricPct: (1 - Math.exp(score)) * 100,
    p95Before: p95(before),
    p95After: p95(times),
    ...rest,
  };
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, +v.toFixed(2)]));
}
function breakdown(cases, field) {
  for (const [name, group] of Object.entries(Object.groupBy(cases, (c) => c[field]))) {
    console.log(name, JSON.stringify(report(group)));
  }
}
console.log('Validation', report(test));
breakdown(test, 'name');
breakdown(test, 'size');
// Deliberate inversions after any allowed probe window. Keep out of the training
// and ordinary validation distributions to expose the cost of a single decision.
breakdown(scenarios(0xc7e1, samples, 64, true), 'name');
assert.deepEqual(best.policy, transferPolicy);
