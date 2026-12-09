// End-to-end sync tests in a virtual room (see test/rig/rig.js).
//
// Several copies of the real app join a real server. Each has a hidden
// speaker delay the app can't know about. The tests measure how far apart
// the phones sound before and after Auto-sync, using the rig's own
// recordings rather than the app's numbers.
//
// Needs a desktop browser that the test driver can start (see rig/launch.js).
// Run with: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer, startBrowser, openRig } from './rig/launch.js';

const PORT = Number(process.env.PARTY_SERVER_PORT) || 3057;
const fmt = (a) => a.map((v) => (v == null ? 'silent' : v.toFixed(2))).join('  ');
const spread = (a) => {
  const v = a.filter((x) => x != null);
  return Math.max(...v) - Math.min(...v);
};

const browser = await startBrowser();
const skip = browser ? false : 'No browser (or the playwright-core package) is available';
let server;

test.before(async () => {
  if (browser) server = await startServer(PORT);
});
test.after(async () => {
  if (browser) await browser.close();
  if (server) server.proc.kill();
});

/** Opens a fresh room with the given hidden delays. */
async function room(t, options, init) {
  const context = await browser.newContext();
  if (init) await context.addInitScript(init);
  const page = await openRig({ newPage: () => context.newPage() }, PORT);
  t.after(() => context.close());
  await page.evaluate((o) => window.rig.setup(o), options);
  return page;
}

test('phones with hidden speaker delays end up within 1 ms after Auto-sync', { skip, timeout: 180000 }, async (t) => {
  const lags = [0, 35, 120, 260, 15];
  const page = await room(t, { lags, noise: 0.02 });
  await page.evaluate(() => window.rig.loadSong(40));

  const before = await page.evaluate(() => window.rig.measureSong());
  t.diagnostic(`before: ms behind the host  ${fmt(before)}`);
  assert.ok(spread(before) > 200, 'the hidden delays are really there before syncing');

  const sync = await page.evaluate(async () => {
    const t0 = performance.now();
    const out = await window.rig.autoSync(0);
    return { ...out, seconds: (performance.now() - t0 - 800) / 1000 };
  });
  t.diagnostic(`first run: ${sync.seconds.toFixed(1)} s. ${sync.note}`);
  t.diagnostic(sync.list.join(' | '));
  assert.equal(sync.result.error, null);
  assert.equal(sync.result.rows.length, lags.length);
  assert.ok(sync.result.rows.every((r) => r.ok), 'every speaker was heard');
  assert.ok(sync.seconds < 7, `Auto-sync is quick: ${sync.seconds.toFixed(1)} s`);

  const song = await page.evaluate(() => window.rig.measureSong());
  t.diagnostic(`after, song:   ${fmt(song)}`);
  assert.ok(spread(song) < 1, `song within 1 ms, got ${spread(song).toFixed(2)}`);

  const clicks = await page.evaluate(() => window.rig.measureClicks());
  t.diagnostic(`after, clicks: ${fmt(clicks)}`);
  assert.ok(spread(clicks) < 1, `test clicks within 1 ms, got ${spread(clicks).toFixed(2)}`);

  // Running it again finds everyone already in step.
  const again = await page.evaluate(async () => {
    const t0 = performance.now();
    const out = await window.rig.autoSync(0);
    return { ...out, seconds: (performance.now() - t0 - 800) / 1000, rounds: window.rig.phones[0].S.sync.rounds };
  });
  t.diagnostic(`second run: ${again.seconds.toFixed(1)} s. ${again.note}`);
  assert.equal(again.result.error, null);
  assert.ok(again.result.rows.every((r) => r.ok && Math.abs(r.moved) < 2), 'nothing needed moving');
  assert.equal(again.rounds, 1, 'one round was enough');

  // A phone that plays early (to make up for a slow speaker) must still come
  // back in time after its timing changes in the middle of a song.
  await page.evaluate(async () => {
    window.rig.phones[0].S.ws.send(JSON.stringify({ type: 'play', offset: 0 }));
    await window.rig.sleep(2500);
    for (const p of window.rig.phones) p.doc.querySelector('.nudge').dispatchEvent(new Event('change'));
    await window.rig.sleep(1500);
  });
  const midSong = await page.evaluate(() => window.rig.measurePlaying());
  t.diagnostic(`after, rejoining mid-song: ${fmt(midSong)}`);
  assert.ok(midSong.every((v) => v != null), 'every phone is playing again');
  assert.ok(spread(midSong) < 1, `mid-song within 1 ms, got ${spread(midSong).toFixed(2)}`);
});

test('a noisy room, a silent host, a slow soundbar and a muted phone', { skip, timeout: 180000 }, async (t) => {
  const lags = [0, 80, 700, 40, 55];
  const page = await room(t, { lags, noise: 0.15 });
  await page.evaluate(async () => {
    const host = window.rig.phones[0];
    // "Play here too" off: the host's own speaker stays out of it.
    host.doc.querySelector('#settings-btn').click();
    host.doc.querySelector('#local-toggle').click();
    host.doc.querySelector('#settings-close').click();
    window.rig.setVolume(4, 0); // phone 4 is turned all the way down
    await window.rig.loadSong(40);
    await window.rig.sleep(1500); // every phone reports whether it plays
  });

  const sync = await page.evaluate(() => window.rig.autoSync(0));
  t.diagnostic(sync.note);
  t.diagnostic(sync.list.join(' | '));
  assert.equal(sync.result.error, null);
  const by = Object.fromEntries(sync.result.rows.map((r) => [r.name, r]));
  assert.equal(by['Phone 4'].ok, false, 'the muted phone is reported as not heard');
  assert.ok(by['Phone 1'].ok && by['Phone 2'].ok && by['Phone 3'].ok);
  assert.ok(!by.Host, 'the silent host is left out');
  assert.match(sync.note, /Couldn’t hear Phone 4/);

  await page.evaluate(() => window.rig.setVolume(4, 0)); // still silent in the room
  await page.evaluate(() => {
    window.rig.phones[0].S.ws.send(JSON.stringify({ type: 'play', offset: 0 }));
  });
  await page.evaluate(() => window.rig.sleep(2500));
  const song = (await page.evaluate(() => window.rig.measurePlaying(3000, 1))).slice(1, 4);
  t.diagnostic(`after, phones 1-3: ${fmt(song)}`);
  assert.ok(spread(song) < 1, `within 1 ms, got ${spread(song).toFixed(2)}`);
});

test('when the host has no microphone, any phone can do the listening', { skip, timeout: 180000 }, async (t) => {
  const lags = [20, 0, 145, 60];
  // The host page (opened with ?nomic) has no microphone access, like a phone
  // on plain http.
  const page = await room(t, { lags, noise: 0.02, hostQuery: '?nomic' }, () => {
    if (new URLSearchParams(location.search).has('nomic')) {
      Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
    }
  });
  await page.evaluate(async () => {
    await window.rig.loadSong(40);
    await window.rig.sleep(1500);
  });
  const hostNote = await page.evaluate(() => {
    const host = window.rig.phones[0];
    host.doc.querySelector('#sync-btn').click();
    const out = { hidden: host.doc.querySelector('#autosync-btn').hidden, note: host.doc.querySelector('#sync-note').textContent };
    host.doc.querySelector('#sync-close').click();
    return out;
  });
  assert.equal(hostNote.hidden, true, 'the host gets no Auto-sync button');
  t.diagnostic(`host is told: ${hostNote.note}`);

  const sync = await page.evaluate(() => window.rig.autoSync(1));
  t.diagnostic(sync.list.join(' | '));
  assert.equal(sync.result.error, null);
  assert.ok(sync.result.rows.every((r) => r.ok));
  const song = await page.evaluate(() => window.rig.measureSong());
  t.diagnostic(`after, song: ${fmt(song)}`);
  assert.ok(spread(song) < 1, `within 1 ms, got ${spread(song).toFixed(2)}`);
});

test('a live stream from an iPhone plays in step on every phone after Auto-sync', { skip, timeout: 180000 }, async (t) => {
  const lags = [0, 90, 30, 210];
  const page = await room(t, { lags, noise: 0.02 });
  const sync = await page.evaluate(() => window.rig.autoSync(0));
  assert.equal(sync.result.error, null);

  // Stand in for the iPhone app's broadcast: stream noise as the party's source.
  const { code, hostKey } = await page.evaluate(() => ({ code: window.rig.code, hostKey: window.rig.phones[0].S.hostKey }));
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  t.after(() => ws.close());
  ws.send(JSON.stringify({ type: 'hello', role: 'source', room: code, hostKey, name: 'iPhone' }));
  await new Promise((resolve) => ws.once('message', resolve));
  ws.send(JSON.stringify({ type: 'live', on: true }));
  const rate = 44100;
  const frames = 512;
  const packetMs = (frames / rate) * 1000;
  let seq = 0;
  let next = performance.timeOrigin + performance.now();
  const timer = setInterval(() => {
    const now = performance.timeOrigin + performance.now();
    while (next <= now) {
      const packet = Buffer.alloc(24 + frames * 4);
      packet.writeUInt8(1, 0);
      packet.writeUInt8(2, 1);
      packet.writeUInt32LE(rate, 4);
      packet.writeUInt32LE(seq++, 8);
      packet.writeUInt32LE(frames, 12);
      packet.writeDoubleLE(next - packetMs, 16);
      for (let i = 0; i < frames; i++) {
        const v = Math.round((Math.random() * 2 - 1) * 9000);
        packet.writeInt16LE(v, 24 + i * 4);
        packet.writeInt16LE(v, 26 + i * 4);
      }
      ws.send(packet);
      next += packetMs;
    }
  }, 4);
  t.after(() => clearInterval(timer));

  await page.evaluate(() => window.rig.sleep(10000)); // the party settles on its delay
  const live = (await page.evaluate(() => window.rig.measurePlaying(3000, 1))).slice(1);
  t.diagnostic(`live stream, phones 1-3: ${fmt(live)}`);
  assert.ok(live.every((v) => v != null), 'every phone plays the stream');
  assert.ok(spread(live) < 1.5, `within 1.5 ms, got ${spread(live).toFixed(2)}`);
});

test('when the party delay changes mid-stream, phones move to it together', { skip, timeout: 180000 }, async (t) => {
  // Phone 1 slides to the new delay; phone 2 jumps straight to it, like a
  // phone that has just joined or just been synced. They must still agree.
  const page = await room(t, { lags: [0, 0, 0], noise: 0 });
  await page.evaluate(() => window.rig.streamFromHost(true));
  await page.evaluate(() => window.rig.sleep(5000));
  const steady = (await page.evaluate(() => window.rig.measurePlaying(2000, 1, 100))).slice(1);
  t.diagnostic(`steady:  ${fmt(steady)}`);

  await page.evaluate(async () => {
    const [host, , jumper] = window.rig.phones;
    host.S.ws.send(JSON.stringify({ type: 'set', delay: 965 })); // 35 ms less
    await window.rig.until(() => jumper.S.state.delay === 965, 'the new delay to arrive');
    jumper.S.scheduler.stopAll();
    jumper.S.live.reset();
  });
  const windows = [];
  for (let k = 0; k < 4; k++) {
    const lags = (await page.evaluate(() => window.rig.measurePlaying(1500, 1, 100))).slice(1);
    windows.push(lags[1]);
    t.diagnostic(`${(k * 1.5 + 0.75).toFixed(1)} s after the change: phone 2 vs phone 1  ${lags[1] == null ? 'silent' : lags[1].toFixed(2)} ms`);
  }
  await page.evaluate(() => window.rig.streamFromHost(false));
  assert.ok(windows.every((v) => v != null), 'both phones keep playing');
  // Compared with how far apart they were before (Auto-sync isn't run here).
  const worst = Math.max(...windows.map((v) => Math.abs(v - steady[1])));
  assert.ok(worst < 1.5, `phones stay together while the delay changes: moved ${worst.toFixed(2)} ms apart`);
});

test('a live stream plays without clicks, and a timing change moves it without a gap', { skip, timeout: 180000 }, async (t) => {
  const page = await room(t, { lags: [0, 0], noise: 0 });
  await page.evaluate(() => window.rig.streamFromHost(true, { tone: true }));
  await page.evaluate(() => window.rig.sleep(6000));
  const steady = await page.evaluate(async () => window.rig.clicks((await window.rig.record(3000))[1]));
  t.diagnostic(`steady: ${steady.perSecond.toFixed(1)} clicks a second, worst ${steady.worst.toFixed(4)}, silent ${steady.silentMs.toFixed(1)} ms`);
  assert.ok(steady.perSecond < 1, `no clicks where packets join: ${steady.perSecond.toFixed(1)} a second`);
  assert.equal(steady.silentMs, 0, 'never silent');

  // Auto-sync tells the phone to play 25 ms earlier, mid-stream.
  const moved = await page.evaluate(async () => {
    const p = window.rig.phones[1];
    const recording = window.rig.record(2000);
    await window.rig.sleep(600);
    p.S.scheduler.nudgeMs += 25;
    p.S.live.retime();
    return window.rig.clicks((await recording)[1]);
  });
  t.diagnostic(`timing change: ${moved.perSecond.toFixed(1)} clicks a second, silent ${moved.silentMs.toFixed(1)} ms`);
  assert.ok(moved.silentMs < 1, `no gap when the timing changes: silent ${moved.silentMs.toFixed(1)} ms`);
  assert.ok(moved.perSecond <= 2, 'one short crossfade, not a burst of clicks');
  await page.evaluate(() => window.rig.streamFromHost(false));
});

test('a phone whose sound stopped for a while (screen lock, a call) drops what it had queued, and plays again', { skip, timeout: 180000 }, async (t) => {
  // The rig can't time a phone after its sound was stopped: the link that
  // carries each phone's sound to the rig's recorder comes back from a stop
  // with a different delay of its own (hundreds of ms, even if the phone was
  // silent). So this checks the phone itself: nothing queued before the stop
  // may play after it, since it would now be late and on top of the right sound.
  const page = await room(t, { lags: [0, 0, 0], noise: 0 });
  await page.evaluate(() => window.rig.loadSong(20));
  const r = await page.evaluate(async () => {
    const rig = window.rig;
    const host = rig.phones[0];
    host.S.ws.send(JSON.stringify({ type: 'play', offset: 0 }));
    await rig.sleep(2500);
    const p = rig.phones[2];
    const queued = new Set(p.S.scheduler.active);
    await p.S.ctx.suspend();
    await rig.sleep(2000);
    await p.S.ctx.resume();
    await rig.sleep(100);
    const stale = [...p.S.scheduler.active].filter((src) => queued.has(src)).length;
    await rig.sleep(1000);
    const rec = await rig.record(1500);
    const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
    host.S.ws.send(JSON.stringify({ type: 'pause' }));
    return { queued: queued.size, stale, level: rms(rec[2]) / rms(rec[1]) };
  });
  t.diagnostic(`queued before the stop: ${r.queued}; still queued after: ${r.stale}; level afterwards ${r.level.toFixed(2)} of phone 1's`);
  assert.ok(r.queued > 0, 'sound was queued when it stopped');
  assert.equal(r.stale, 0, 'nothing queued before the stop is left to play late');
  assert.ok(r.level > 0.7 && r.level < 1.3, `it plays the song again (level ${r.level.toFixed(2)} of phone 1's)`);
});
