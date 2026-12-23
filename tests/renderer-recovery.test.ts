import { describe, expect, it } from 'vitest';
import { CrashLimiter, shouldRecover } from '../src/main/renderer-recovery';

describe('CrashLimiter', () => {
  it('allows three reloads in a minute, then stops', () => {
    const l = new CrashLimiter();
    expect([0, 1000, 2000, 3000].map((t) => l.allow(t))).toEqual([true, true, true, false]);
  });

  it('allows reloads again once earlier crashes are over a minute old', () => {
    const l = new CrashLimiter();
    for (const t of [0, 1000, 2000]) l.allow(t);
    expect(l.allow(59_000)).toBe(false);
    expect(l.allow(60_000)).toBe(true);
  });

  it('starts afresh after a reset', () => {
    const l = new CrashLimiter();
    for (const t of [0, 1, 2]) l.allow(t);
    l.reset();
    expect(l.allow(3)).toBe(true);
  });
});

describe('shouldRecover', () => {
  it.each(['crashed', 'oom', 'killed', 'abnormal-exit', 'launch-failed'])('recovers from %s', (r) => {
    expect(shouldRecover(r)).toBe(true);
  });

  it('leaves a clean exit alone', () => {
    expect(shouldRecover('clean-exit')).toBe(false);
  });
});
