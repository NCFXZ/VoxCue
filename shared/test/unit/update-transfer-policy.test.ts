import { describe, expect, it } from 'vitest';
import { preferMirror, transferPolicy } from '../../electron/backend/transferPolicy';

describe('更新与组件下载前选源', () => {
  it('同一截止时刻两路都无进度、相同或差距小时保留地区首选源', () => {
    expect(preferMirror(0, 0)).toBe(false);
    expect(preferMirror(32_768, 32_768)).toBe(false);
    expect(preferMirror(100_000, 105_000)).toBe(false);
    expect(preferMirror(transferPolicy.probeBytes, 0)).toBe(false);
  });

  it('只要备用源有明显优势就选它，即使两个源都未达到探测上限', () => {
    expect(preferMirror(0, 1024)).toBe(true);
    expect(preferMirror(1024, 2048)).toBe(true);
    expect(preferMirror(1024, transferPolicy.probeBytes)).toBe(true);
    expect(preferMirror(10_000, 10_999)).toBe(false);
    expect(preferMirror(10_000, 11_000)).toBe(true);
  });

  it.each([NaN, Infinity, -1, 1.5, transferPolicy.probeBytes + 1])(
    '无效计数 %s 等同无进度',
    (n) => {
      expect(preferMirror(n, 1)).toBe(true);
      expect(preferMirror(1, n)).toBe(false);
      expect(preferMirror(n, n)).toBe(false);
    },
  );
});
