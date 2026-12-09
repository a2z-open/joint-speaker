// The shared clock (Clock in public/audio.js), with a made-up page clock and
// made-up round trips.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Clock } from '../public/audio.js';

/** A phone whose page clock is `offset` ms behind the server's. */
function phone(t) {
  let local = 10_000;
  t.mock.method(performance, 'now', () => local);
  const clock = new Clock();
  let steps = 0;
  clock.onStep = () => steps++;
  return {
    clock,
    steps: () => steps,
    /** One ping: `out` ms to the server, `back` ms back, server `offset` ms ahead. */
    ping(offset, out = 5, back = 5) {
      const t0 = local;
      local += out;
      const serverTs = local + offset;
      local += back;
      clock.addSample(t0, serverTs);
      local += 480;
    },
  };
}

test('after the phone sleeps, the clock is right again within two pings', async (t) => {
  const p = phone(t);
  for (let i = 0; i < 30; i++) p.ping(1000);
  assert.ok(Math.abs(p.clock.offset - 1000) < 1);
  // Two minutes asleep: the server's clock is now 120 s further ahead of this page's.
  p.ping(121_000);
  p.ping(121_000);
  assert.ok(Math.abs(p.clock.offset - 121_000) < 1, `offset ${p.clock.offset}`);
  p.ping(121_000);
  assert.ok(p.clock.synced);
  await new Promise((r) => setImmediate(r));
  assert.equal(p.steps(), 1, 'the page is told once, to measure again and re-aim its sound');
});

test('slow, lopsided round trips never count as the clock stepping', async (t) => {
  const p = phone(t);
  for (let i = 0; i < 20; i++) p.ping(1000);
  // A busy network: up to 400 ms each way, very uneven.
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 400; i++) p.ping(1000, 2 + rand() * 400, 2 + rand() * 400);
  await new Promise((r) => setImmediate(r));
  assert.equal(p.steps(), 0);
  // Lopsided trips leave some error (each one up to half its round trip), never a step.
  assert.ok(Math.abs(p.clock.offset - 1000) < 50, `offset ${p.clock.offset}`);
});
