/**
 * Mutable epoch-millisecond clock for tests that need time to pass without
 * writing expiry timestamps directly into the database.
 */
export type FakeClock = {
  now: number;
  advance(ms: number): void;
};

const DEFAULT_START = 1_700_000_000_000;

export function createFakeClock(start = DEFAULT_START): FakeClock {
  const clock: FakeClock = {
    now: start,
    advance(ms: number): void {
      clock.now += ms;
    },
  };
  return clock;
}
