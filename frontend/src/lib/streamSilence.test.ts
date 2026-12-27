import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { CHECK_EVERY_MS, SILENT_AFTER_MS, watchSilence } from './streamSilence.ts';

/** A watch on fake timers and a clock that moves with them, or on its own (`sleep`, as a laptop does). */
const watching = (run: (t: { pass: (ms: number) => void; sleep: (ms: number) => void; heard: () => void; stop: () => void; silences: () => number }) => void) => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    let now = 1_000_000;
    let silences = 0;
    const watch = watchSilence(
      () => {
        silences += 1;
      },
      () => now,
    );
    run({
      pass: (ms) => {
        for (let left = ms; left > 0; left -= 1_000) {
          now += 1_000;
          mock.timers.tick(1_000);
        }
      },
      sleep: (ms) => {
        now += ms;
      },
      heard: watch.heard,
      stop: watch.stop,
      silences: () => silences,
    });
    watch.stop();
  } finally {
    mock.timers.reset();
  }
};

describe('watchSilence', () => {
  it('says nothing while a heartbeat comes every 25 s', () =>
    watching(({ pass, heard, silences }) => {
      for (let i = 0; i < 20; i += 1) {
        pass(25_000);
        heard();
      }
      assert.equal(silences(), 0);
    }));

  it('allows one lost heartbeat, and calls within a check of the limit after that', () =>
    watching(({ pass, silences }) => {
      pass(SILENT_AFTER_MS - 1_000);
      assert.equal(silences(), 0);
      pass(1_000 + CHECK_EVERY_MS);
      assert.equal(silences(), 1);
    }));

  it('calls again for as long as nothing answers, once a limit', () =>
    watching(({ pass, silences }) => {
      pass(5 * SILENT_AFTER_MS + CHECK_EVERY_MS);
      assert.equal(silences(), 5);
    }));

  it('finds a laptop that slept at the first look after it wakes', () =>
    watching(({ pass, sleep, silences }) => {
      pass(10_000);
      sleep(8 * 3_600_000);
      pass(CHECK_EVERY_MS);
      assert.equal(silences(), 1);
    }));

  it('a clock set back only starts the count again', () =>
    watching(({ pass, sleep, silences }) => {
      pass(30_000);
      sleep(-3_600_000);
      pass(SILENT_AFTER_MS - CHECK_EVERY_MS);
      assert.equal(silences(), 0);
      pass(2 * CHECK_EVERY_MS);
      assert.equal(silences(), 1);
    }));

  it('stops', () =>
    watching(({ pass, stop, silences }) => {
      stop();
      pass(10 * SILENT_AFTER_MS);
      assert.equal(silences(), 0);
    }));
});
