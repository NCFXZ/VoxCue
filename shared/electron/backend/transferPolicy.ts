/** Calibrate with shared/test/scripts/update-transfer-sim.mjs. */
export const transferPolicy = {
  probeBytes: 1024 ** 2,
  probeTimeoutMs: 2000,
  minFileBytes: 16 * 1024 ** 2,
  minLeadRatio: 1.1,
};

// Both probes share the same start and cutoff, so counts include first-byte latency.
// Keep the regional preference on ties, small leads and two failed probes.
export function preferMirror(primaryBytes: number, mirrorBytes: number, policy = transferPolicy) {
  const valid = (n: number) => (Number.isSafeInteger(n) && n > 0 && n <= policy.probeBytes ? n : 0);
  const primary = valid(primaryBytes);
  const mirror = valid(mirrorBytes);
  return mirror > primary && (primary === 0 || mirror / primary >= policy.minLeadRatio);
}
