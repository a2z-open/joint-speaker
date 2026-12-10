// The party server's own rules, tested without a network: fake connections
// talk to the hub (hub.cjs) directly, and the test moves the clock by hand.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { createHub } = createRequire(import.meta.url)('../hub.cjs');

function makeParty(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let clock = 1_000_000;
  let ids = 0;
  const hub = createHub({
    now: () => clock,
    randomInt: (n) => ids++ % n,
    randomHex: (bytes) => (ids++).toString(16).padStart(bytes * 2, '0'),
    uuid: () => `id-${ids++}`,
    log: () => {},
    timingLog: false,
    receiver: null,
    limits: {},
  });
  const wait = (ms) => {
    clock += ms;
    t.mock.timers.tick(ms);
  };
  const join = (hello) => {
    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      sent: [],
      packets: 0, // live audio received
      send(data) {
        if (typeof data === 'string') this.sent.push(JSON.parse(data));
        else this.packets++;
      },
      close() {},
      say(m) {
        hub.message(ws, JSON.stringify(m), false);
      },
      /** The messages of one kind received since the last call. */
      take(type, op) {
        const got = this.sent.filter((m) => m.type === type && (!op || m.op === op));
        this.sent = this.sent.filter((m) => !got.includes(m));
        return got;
      },
    };
    hub.connect(ws, '10.0.0.1');
    ws.say({ type: 'hello', ...hello });
    ws.welcome = ws.take('welcome')[0];
    return ws;
  };

  const host = join({ role: 'host', name: 'Host page' });
  const { room, hostKey } = host.welcome;
  const source = join({ role: 'source', room, hostKey });
  source.say({ type: 'live', on: true });
  const phone = (name, status = {}) => {
    const ws = join({ role: 'listener', room, name, clientId: `device-${name}` });
    ws.status = () => ws.say({ type: 'status', plays: true, nudge: 0, ...status });
    ws.status();
    return ws;
  };
  return { hub, host, source, room, phone, wait };
}

/** Plays the listening device's part of one Auto-sync round. */
function answerRound(ear, deltas, drift = 0) {
  const run = ear.take('cal', 'run').at(-1);
  assert.ok(run && run.listen, 'the listening device is told the order');
  const rows = run.listen.order
    .filter((turn) => turn.sid !== ear.welcome.you)
    .map((turn) => ({ sid: turn.sid, delta: deltas[turn.sid] ?? null, snr: 50 }));
  rows.push({ sid: ear.welcome.you, delta: 0, snr: 50 });
  ear.say({ type: 'cal', op: 'result', id: run.id, round: run.round, ref: 'listener', drift, rows });
  return run;
}

test('a new phone is lined up without anyone asking, in one quick round', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  const friend = phone('Friend');

  wait(1000);
  assert.equal(ear.take('cal', 'run').length, 0, 'it waits for the new phone to settle');
  ear.sent.length = 0;
  wait(600);
  const first = answerRound(ear, { [friend.welcome.you]: 42 });
  assert.deepEqual(first.listen.order.map((turn) => turn.sid), [ear.welcome.you, friend.welcome.you, ear.welcome.you]);
  assert.equal(first.rounds, 1);
  // The music keeps playing until just before the first probe.
  assert.ok(first.quietAt > first.at - 400 && first.quietAt < first.at, 'quiet only just before the probes');
  assert.ok(first.end - first.quietAt < 2500, `music quiet for ${first.end - first.quietAt} ms`);
  assert.equal(friend.take('cal', 'apply')[0].delta, 42);

  // Heard: no second round.
  const done = friend.take('cal', 'done')[0];
  assert.equal(done.error, null);
  const row = done.rows.find((r) => r.sid === friend.welcome.you);
  assert.ok(row.ok);
  assert.equal(row.moved, 42);

  // Lined up: no more beeps, however long the party runs.
  for (let i = 0; i < 30; i++) {
    ear.status();
    friend.status();
    wait(1000);
  }
  assert.equal(ear.take('cal', 'run').length, 0);
});

test('a round whose recording skipped is played again, not trusted', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  const friend = phone('Friend');
  wait(1600);
  // The listener heard itself 10 ms later at the end than at the start.
  const first = answerRound(ear, { [friend.welcome.you]: 47 }, 10);
  assert.equal(friend.take('cal', 'apply').length, 0, 'nothing is moved on a skipped recording');
  wait(300);
  const again = answerRound(ear, { [friend.welcome.you]: 42 }, 0.2);
  assert.equal(again.round, first.round, 'the same quick round again');
  assert.equal(friend.take('cal', 'apply')[0].delta, 42);
  const done = friend.take('cal', 'done')[0];
  assert.equal(done.error, null);
  assert.equal(done.rows.find((r) => r.sid === friend.welcome.you).moved, 42);
});

test('a phone the quick round misses gets the wide round, alone', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  const near = phone('Near');
  const soundbar = phone('Soundbar');
  wait(1600);
  const quick = answerRound(ear, { [near.welcome.you]: 3 }); // the soundbar is too late for the quick window
  assert.equal(quick.round, 0);
  assert.equal(near.take('cal', 'done').length, 0, 'not finished yet');
  wait(300);
  const wide = answerRound(ear, { [soundbar.welcome.you]: 640 });
  assert.equal(wide.round, 1);
  assert.deepEqual(wide.listen.order.map((turn) => turn.sid), [ear.welcome.you, soundbar.welcome.you, ear.welcome.you]);
  assert.ok(wide.listen.afterMs >= 1000, 'the wide round looks far enough');
  const done = near.take('cal', 'done')[0];
  assert.equal(done.error, null);
  assert.ok(done.rows.every((r) => r.ok));
  assert.equal(done.rows.find((r) => r.sid === soundbar.welcome.you).moved, 640);
});

test('a phone that reconnects is not lined up again, a new phone is', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  let friend = phone('Friend');
  wait(3600);
  answerRound(ear, { [friend.welcome.you]: 1 }); // already within 2 ms: one round is enough
  assert.equal(friend.take('cal', 'done')[0].error, null);

  friend = phone('Friend'); // the same device again, on a new connection
  for (let i = 0; i < 12; i++) {
    ear.status();
    friend.status();
    wait(1000);
  }
  assert.equal(ear.take('cal', 'run').length, 0);

  const second = phone('Second friend');
  for (let i = 0; i < 12 && !ear.sent.some((m) => m.op === 'run'); i++) {
    ear.status();
    wait(1000);
  }
  const run = ear.take('cal', 'run').at(-1);
  assert.ok(run, 'the new phone sets off a run');
  assert.ok(run.listen.order.some((turn) => turn.sid === second.welcome.you));
});

test('a phone that is never heard gets two tries, far apart, then is left alone', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  const friend = phone('Far away');
  const tries = [];
  for (let i = 0; i < 120; i++) {
    ear.status();
    friend.status();
    wait(1000);
    if (ear.sent.some((m) => m.op === 'run')) answerRound(ear, {}); // heard nobody
    if (friend.take('cal', 'done').length) tries.push(i);
  }
  assert.equal(tries.length, 2);
  assert.ok(tries[1] - tries[0] >= 30, `the second try waits: ${tries[1] - tries[0]} s later`);
});

test('nothing starts by itself without a device that offers to listen', (t) => {
  const { phone, wait } = makeParty(t);
  const a = phone('One');
  const b = phone('Two');
  for (let i = 0; i < 10; i++) {
    a.status();
    b.status();
    wait(1000);
  }
  assert.equal(a.take('cal', 'run').length + b.take('cal', 'run').length, 0);
});

/** Every phone reports what it needs once a second; the party's delay follows. */
function streamParty(t) {
  const party = makeParty(t);
  const a = party.phone('A');
  const b = party.phone('B');
  const plans = [];
  let last = null;
  const second = (needA, needB) => {
    a.status = () => a.say({ type: 'status', plays: true, nudge: 0, need: needA });
    b.status = () => b.say({ type: 'status', plays: true, nudge: 0, need: needB });
    a.status();
    b.status();
    party.wait(1000);
    const states = a.take('state').map((m) => m.state);
    for (const s of states) {
      const plan = s.delayPlan;
      if (!last || plan.jumpAt !== last.jumpAt || plan.points.length !== last.points.length || plan.points.at(-1).v !== last.points.at(-1).v) {
        plans.push(plan);
        last = plan;
      }
    }
    return states.at(-1)?.delay;
  };
  return { ...party, a, b, plans, second };
}

test('one short hiccup does not move the party delay', (t) => {
  const { second, plans } = streamParty(t);
  for (let i = 0; i < 10; i++) second(120, 90); // settles
  const settledJumps = new Set(plans.map((p) => p.jumpAt)).size;
  let delay;
  for (let i = 0; i < 6; i++) delay = second(i < 6 ? 600 : 120, 90) ?? delay; // a stall at the source: every report for 6 s
  for (let i = 0; i < 20; i++) second(120, 90);
  const jumps = new Set(plans.map((p) => p.jumpAt)).size;
  assert.equal(jumps, settledJumps, 'no jump');
  assert.ok(plans.at(-1).points.at(-1).v <= 240, `the delay stays put: ${plans.at(-1).points.at(-1).v} ms`);
});

test('a phone that keeps cutting out gets more delay smoothly, and it comes down slowly', (t) => {
  const { second, plans } = streamParty(t);
  for (let i = 0; i < 10; i++) second(120, 90);
  const before = plans.at(-1).points.at(-1).v;
  const settledJumps = new Set(plans.map((p) => p.jumpAt)).size;
  // Two hiccups in a minute: a habit, not a one-off.
  for (let r = 0; r < 2; r++) {
    for (let i = 0; i < 6; i++) second(250, 90);
    for (let i = 0; i < 10; i++) second(120, 90);
  }
  const risen = plans.at(-1).points.at(-1).v;
  assert.ok(risen >= 350, `rose to cover it: ${before} -> ${risen} ms`);
  assert.equal(new Set(plans.map((p) => p.jumpAt)).size, settledJumps, 'it slid up, without a gap');
  const slope = (p) => (p.points.at(-1).v - p.points.at(-2).v) / (p.points.at(-1).at - p.points.at(-2).at);
  assert.ok(slope(plans.at(-1)) <= 0.0151, 'at no more than 1.5% speed');

  // Calm again: it stays a good while, then comes down in small glides.
  for (let i = 0; i < 30; i++) second(120, 90);
  assert.equal(plans.at(-1).points.at(-1).v, risen, 'no quick dive after a calm spell');
  for (let i = 0; i < 300; i++) second(120, 90);
  const after = plans.at(-1).points.at(-1).v;
  assert.ok(after < risen && after >= 200, `came back down: ${risen} -> ${after} ms`);
  assert.equal(new Set(plans.map((p) => p.jumpAt)).size, settledJumps, 'still without a gap');
});

/** The last party state a connection was sent. */
const lastState = (ws) => ws.take('state').at(-1)?.state;

test('when the iPhone stops streaming on its own, every phone is told it stopped', (t) => {
  const { hub, host, source, phone, wait } = makeParty(t);
  const guest = phone('Guest');
  assert.equal(lastState(guest).stoppedAt, 0);
  wait(1000);
  hub.disconnect(source); // the broadcast ended: iOS stopped it, or the app closed
  const st = lastState(guest);
  assert.equal(st.live.on, false);
  assert.ok(st.stoppedAt > 0, 'the phones are told the stream stopped');
  assert.equal(lastState(host).stoppedAt, st.stoppedAt);
});

test('when the host stops streaming, it is not reported as stopping on its own', (t) => {
  const { host, source, phone } = makeParty(t);
  const guest = phone('Guest');
  host.say({ type: 'live', on: false });
  source.say({ type: 'live', on: false }); // the iPhone ends its broadcast as asked
  const st = lastState(guest);
  assert.equal(st.live.on, false);
  assert.equal(st.stoppedAt, 0);
});

test('going live again clears the stopped notice', (t) => {
  const { source, phone } = makeParty(t);
  const guest = phone('Guest');
  source.say({ type: 'live', on: false });
  assert.ok(lastState(guest).stoppedAt > 0);
  source.say({ type: 'live', on: true });
  const st = lastState(guest);
  assert.equal(st.live.on, true);
  assert.equal(st.stoppedAt, 0);
});

test('a silent stream counts as paused after a few seconds, and playing again clears it', (t) => {
  const { source, phone, wait } = makeParty(t);
  const guest = phone('Guest');
  guest.take('state');
  for (let i = 0; i < 12; i++) {
    wait(250);
    source.say({ type: 'level', v: 0.4 });
  }
  assert.equal(lastState(guest), undefined, 'music playing: nothing to report');
  for (let i = 0; i < 12; i++) {
    wait(250);
    source.say({ type: 'level', v: 0 });
  }
  assert.equal(lastState(guest), undefined, 'three seconds of quiet is just a quiet moment');
  for (let i = 0; i < 6; i++) {
    wait(250);
    source.say({ type: 'level', v: 0 });
  }
  assert.equal(lastState(guest).quiet, true, 'over four seconds of silence: paused');
  source.say({ type: 'level', v: 0.3 });
  assert.equal(lastState(guest).quiet, false);
});

test('a phone that has fallen further behind than the party delay is skipped, not buried in old sound', (t) => {
  const { hub, source, phone } = makeParty(t);
  const fresh = phone('Fresh');
  const bursty = phone('Bursty');
  const behind = phone('Behind');
  // The party's delay starts under half a second, so half a second of sound
  // (about 100 KB) is the most worth queuing for one phone.
  bursty.bufferedAmount = 60 * 1024; // a short burst: still in time
  behind.bufferedAmount = 300 * 1024; // over a second and a half behind
  const packet = new ArrayBuffer(2072); // one 512-frame stereo packet
  for (let i = 0; i < 5; i++) hub.message(source, packet, true);
  assert.equal(fresh.packets, 5);
  assert.equal(bursty.packets, 5);
  assert.equal(behind.packets, 0, 'sound it could never play in time is not queued for it');
  behind.bufferedAmount = 0; // caught up
  hub.message(source, packet, true);
  assert.equal(behind.packets, 1);
});

test('when the listening device reconnects during Auto-sync, the run ends at once', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  const friend = phone('Friend');
  wait(1600);
  assert.ok(ear.take('cal', 'run').length, 'a run started, with the host iPhone listening');
  friend.take('cal', 'done');
  // Its connection drops and comes back as a new one, same device.
  phone('Host iPhone', { ear: true });
  const done = friend.take('cal', 'done')[0];
  assert.ok(done, 'the other phones hear the run is over, instead of staying quiet until it times out');
  assert.equal(done.error, 'left');
});

test('a party takes a code the iPhone app offers, and gets it back once that party is over', () => {
  let ids = 0;
  const hub = createHub({
    now: () => 1_000_000,
    randomInt: (n) => ids++ % n,
    randomHex: (bytes) => (ids++).toString(16).padStart(bytes * 2, '0'),
    uuid: () => `id-${ids++}`,
    log: () => {},
    timingLog: false,
    receiver: null,
    limits: {},
    // Codes that say where the iPhone is on its Wi-Fi (PartyFinder.swift); bad ones are skipped.
    addressCodes: () => 'NOPE1,IOIO,QRST,UVWX',
  });
  const host = () => {
    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      sent: [],
      send(data) {
        if (typeof data === 'string') this.sent.push(JSON.parse(data));
      },
      close() {},
    };
    hub.connect(ws, '10.0.0.1');
    hub.message(ws, JSON.stringify({ type: 'hello', role: 'host', name: 'Host page' }), false);
    ws.room = ws.sent.find((m) => m.type === 'welcome').room;
    return ws;
  };
  const first = host();
  const second = host();
  assert.equal(first.room, 'QRST');
  assert.equal(second.room, 'UVWX');
  const third = host();
  assert.match(third.room, /^[A-HJ-NP-Z]{4}$/);
  assert.ok(!['QRST', 'UVWX'].includes(third.room), 'both offered codes are in use: a random one');
  hub.disconnect(first); // that party is over: nobody is in it
  assert.equal(host().room, 'QRST', 'the offered code is free again');
});

test('without codes from the app, a party code is random as before', (t) => {
  const { room } = makeParty(t);
  assert.match(room, /^[A-HJ-NP-Z]{4}$/);
});
