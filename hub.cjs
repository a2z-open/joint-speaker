// Joint Speaker — the party hub: everything a party server decides.
//
// Rooms, who is in them, the shared clock's answers, what is playing, the
// live-sound relay, and Auto-sync's turn-taking. It knows nothing about how
// connections are made, so the same file runs in two places:
//
//   server.js          Node, on a computer or online (http + ws)
//   the iPhone app     inside JavaScriptCore, with the app's own tiny web
//                      server carrying the connections (ios/Shared/PartyServer.swift)
//
// A connection is any object with send(data, {binary}), close(code),
// terminate(), ping(), readyState (1 = open) and bufferedAmount. The hub adds
// `info` and `isAlive` to it.
//
// Three kinds of connection:
//   host     — runs the party (a laptop browser, or the iPhone app's page)
//   listener — a phone that plays along
//   source   — the iPhone app's screen-broadcast extension, which sends the
//              sound of whatever app is playing (any music or video app). It proves
//              it belongs to the party with the host key.
//
// This is a CommonJS file on purpose: JavaScriptCore has no module loader.

'use strict';

/**
 * @param {object} env
 * @param {() => number} env.now               the shared clock, in ms
 * @param {(n: number) => number} env.randomInt   0 <= x < n
 * @param {(bytes: number) => string} env.randomHex
 * @param {() => string} env.uuid
 * @param {(...a: any[]) => void} [env.log]
 * @param {boolean} [env.timingLog]
 * @param {{create: (o: object) => {start(): void, stop(): void}}|null} [env.receiver]
 *   a separate program that lets a music app play into the party (laptop only)
 * @param {object} [env.limits]
 */
function createHub(env) {
  const now = env.now;
  env.log = env.log || (() => {});
  const MB = 1024 * 1024;
  const limits = Object.assign(
    {
      maxUploadBytes: 80 * MB, // one song
      maxTotalUploadBytes: 300 * MB, // all songs in memory
      maxRooms: 300,
      maxRoomSpeakers: 40,
      roomsPerIpPerHour: 20,
      maxReceivers: 3,
    },
    env.limits,
  );
  const MAX_UPLOAD_BYTES = limits.maxUploadBytes;
  const MAX_TOTAL_UPLOAD_BYTES = limits.maxTotalUploadBytes;
  const MAX_ROOMS = limits.maxRooms;
  const MAX_ROOM_SPEAKERS = limits.maxRoomSpeakers;
  const ROOMS_PER_IP_PER_HOUR = limits.roomsPerIpPerHour;
  const MAX_RECEIVERS = limits.maxReceivers;
  const MAX_MESSAGES_PER_SECOND = 60; // text messages; audio packets are checked separately
  const PLAY_LEAD_MS = 1000; // how far in the future a "play" starts, so every phone can schedule it
  const SEEK_LEAD_MS = 700;
  const PAUSE_LEAD_MS = 250;
  const MAX_CLIENT_BACKLOG = 1 << 20; // skip live packets for phones that can't keep up
  // How much live sound may wait to go out to one phone. Sound queued behind
  // more than the party's delay can't play in time there anyway; sending it
  // only holds back the fresh sound and the clock replies queued after it, and
  // the late arrivals would make that phone ask for a longer delay for
  // everyone. Never less than half a second's worth, as sound comes in bursts.
  const LIVE_BACKLOG_MIN_MS = 500;
  const LIVE_BYTES_PER_MS = 200; // 16-bit stereo at 48 kHz, with packet headers
  // While an iPhone streams, every phone plays its sound a set time after it
  // was captured: the party's delay. The host iPhone plays that same delayed
  // sound too (the music app's own, early sound is turned right down there), so a
  // short delay buys nothing anyone hears, while a phone that runs out of
  // sound is heard as a gap. So the party holds one steady delay with real
  // headroom over what the phones need. Each phone reports the smallest delay
  // that would have played its recent sound in time.
  const FAST_START_MS = 450; // until the phones have reported
  const FAST_HEADROOM_MS = 100;
  const FAST_MIN_MS = 200;
  const FAST_SETTLE_MS = 6000; // just went live: go straight to what the phones need
  // The iPhone's music counts as paused after this long without sound, so
  // every phone can say so instead of just going quiet.
  const QUIET_AFTER_MS = 4000;
  const QUIET_LEVEL = 0.01;
  const NEED_MEMORY_MS = 90_000; // how long a phone's bad moments count
  // One hiccup (a stall at the source, a burst on the Wi-Fi) is forgiven:
  // raising the delay afterwards can't save that sound, and the rise would
  // only add a second gap. A phone reports its worst moment of the last few
  // seconds, so one hiccup shows in this much of its reports. Two count.
  const NEED_FORGIVE_MS = 7_000;
  const FAST_CALM_MS = 45_000; // no rise for this long before the delay comes down
  const FAST_STEP_DOWN_MS = 10;
  // The party's delay changes as one shared plan: a list of points (server
  // time when the sound is heard, delay in ms), straight lines between them.
  // Every phone follows the same plan, so they all move together, even while
  // the delay changes. Coming down slides in at 0.3% speed (inaudible). Going
  // up slides in at 1.5% slower for a few seconds, instead of a gap. Only a
  // very big change jumps.
  const RAMP_SPEED = 0.003;
  const RAMP_MAX_MS = 60;
  const RAMP_UP_SPEED = 0.015;
  const RAMP_UP_MAX_MS = 160;
  const RAMP_LEAD_MS = 300; // after the sound already queued on every phone
  // Auto-sync: one device listens while each phone in turn plays a short probe.
  // The music goes quiet only while the probes play, so a run should be short.
  // The quick round looks for every phone near where a phone's own speaker
  // puts it. Only a phone it doesn't hear (a Bluetooth speaker can be most of
  // a second late) gets the wide round. Both windows are measured from where
  // the listening device heard its own probe, which also tells it how late
  // its own microphone is.
  const CAL_ROUNDS = {
    quick: { slotMs: 450, beforeMs: 120, afterMs: 300, refBeforeMs: 150, refAfterMs: 600, tailMs: 350 },
    wide: { slotMs: 850, beforeMs: 300, afterMs: 1100, refBeforeMs: 300, refAfterMs: 1100, tailMs: 700 },
  };
  // Warning every phone gets before the first probe: enough for the message to
  // arrive, plus however early the earliest phone plays (its timing offset).
  const CAL_LEAD_MIN_MS = 800;
  const CAL_LEAD_SPARE_MS = 500;
  // The music fades out this long before the first probe can be heard.
  const CAL_QUIET_BEFORE_MS = 100;
  // The listening device hears its own probe first and last. A phone's
  // microphone and speaker share one clock, so those two readings agree to a
  // fraction of a ms; when they don't, the recording skipped (a dropped bit
  // of microphone sound), every reading after the skip is off, and the round
  // is played again instead of trusted.
  const CAL_SLIP_MS = 1.5;
  const CAL_SLIP_RETRIES = 2;
  const CAL_MAX_PHONES = 30; // per run
  // Auto-sync that starts by itself, when a device says it can listen at any
  // moment (the iPhone app, while it plays along).
  const AUTO_SYNC_WAIT_MS = 1500; // a phone that just started playing settles first
  const AUTO_SYNC_GAP_MS = 6000; // between one run and the next
  const AUTO_SYNC_RETRY_MS = 30_000; // before a phone that wasn't heard is tried again
  const AUTO_SYNC_TRIES = 2; // per phone; after that it waits for someone to tap Sync

  /** @type {Map<string, Room>} */
  const rooms = new Map();

  function makeCode() {
    // The iPhone app offers codes that say where it is on its Wi-Fi, so a
    // phone that types one finds it even on Wi-Fi that hides announcements
    // (PartyFinder.swift). A party nobody is in any more gives its code up.
    const offered = env.addressCodes
      ? String(env.addressCodes() || '').split(',').filter((c) => /^[A-HJ-NP-Z]{4}$/.test(c))
      : [];
    const free = offered.find((c) => !rooms.has(c));
    if (free) return free;
    const abandoned = offered.find((c) => isEmpty(rooms.get(c)));
    if (abandoned) {
      deleteRoom(abandoned, rooms.get(abandoned));
      return abandoned;
    }
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    let code;
    do {
      code = Array.from({ length: 4 }, () => letters[env.randomInt(letters.length)]).join('');
    } while (rooms.has(code));
    return code;
  }

  function createRoom() {
    const room = {
      code: makeCode(),
      hostKey: env.randomHex(16),
      host: null,
      clients: new Set(),
      source: null, // the iPhone app's broadcast extension, when it's connected
      receiver: null, // the receiver program, while a music app can play into the party
      receiverPlaying: false,
      delay: 1000, // the host's choice, for a laptop sharing a tab
      delayPlan: { points: [{ at: 0, v: 1000 }], jumpAt: 0 }, // how the delay moves; see planDelay
      delayJump: false, // the next change must jump (a phone is cutting out)
      fastDelay: FAST_START_MS, // set automatically while an iPhone streams
      fastSince: 0,
      fastChangedAt: 0,
      loud: true, // Loud mode (on unless the host turns it off): every phone runs a loudness boost
      live: { on: false, by: null }, // by: 'host' (tab share) or 'source' (iPhone)
      stoppedAt: 0, // when the iPhone's stream ended without the host asking (0: it didn't)
      quiet: false, // the iPhone is streaming, but its music app has gone silent
      heardAt: 0, // when the iPhone's stream last had sound in it
      track: null, // { id, name, type, data }
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      cal: null, // an Auto-sync run in progress
      emptySince: null,
      membersTimer: null,
    };
    rooms.set(room.code, room);
    return room;
  }

  function currentPos(room, at = now()) {
    const pb = room.playback;
    if (!pb.playing) return pb.offset;
    return pb.offset + Math.max(0, at - pb.startAt) / 1000;
  }

  function publicState(room) {
    return {
      room: room.code,
      delay: liveDelay(room),
      delayPlan: planDelay(room),
      loud: room.loud,
      live: room.live,
      stoppedAt: room.stoppedAt,
      quiet: room.live.on && room.quiet,
      source: !!room.source,
      receiver: {
        available: !!env.receiver,
        on: !!room.receiver,
        name: receiverName(room),
        playing: room.receiverPlaying,
      },
      track: room.track
        ? { id: room.track.id, name: room.track.name, url: `/track/${room.code}/${room.track.id}` }
        : null,
      playback: room.playback,
      hostOnline: !!room.host,
      // Whether the host's device has a microphone it can use for Auto-sync.
      // If not, any phone that has one may listen instead.
      hostCanHear: !!(room.host && room.host.info.canHear),
      speakers: room.clients.size + (room.host ? 1 : 0),
    };
  }

  function send(ws, msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  function everyone(room) {
    const list = [...room.clients];
    if (room.host) list.push(room.host);
    return list;
  }

  function broadcast(room, msg) {
    const data = JSON.stringify(msg);
    for (const ws of everyone(room)) if (ws.readyState === 1) ws.send(data);
  }

  function broadcastState(room) {
    broadcast(room, { type: 'state', state: publicState(room) });
    queueMembers(room);
  }

  function queueMembers(room) {
    if (room.membersTimer) return;
    room.membersTimer = setTimeout(() => {
      room.membersTimer = null;
      if (!room.host) return;
      const members = everyone(room).map((ws) => ({
        id: ws.info.id,
        sid: ws.info.sid,
        name: ws.info.name,
        host: ws === room.host,
        rtt: ws.info.rtt,
        ready: ws.info.ready,
        nudge: ws.info.nudge,
        plays: !!ws.info.plays,
        synced: !!ws.info.synced,
      }));
      send(room.host, { type: 'members', members });
    }, 300);
  }

  function isEmpty(room) {
    return !room.host && !room.source && room.clients.size === 0;
  }

  function leaveRoom(ws) {
    const room = rooms.get(ws.info.room);
    if (!room) return;
    if (room.host === ws) room.host = null;
    if (room.source === ws) {
      room.source = null;
      if (room.live.on && room.live.by === 'source') sourceEnded(room);
    }
    room.clients.delete(ws);
    if (room.cal && room.cal.ear === ws) endCal(room, { error: 'left' });
    if (isEmpty(room)) room.emptySince = Date.now();
    broadcastState(room);
  }

  /**
   * Live sound that nobody hears first — the iPhone's broadcast (the music app
   * already plays there) or the receiver (everyone plays the same copy) — plays
   * as soon after capture as the phones allow.
   */
  const isFast = (by) => by === 'source' || by === 'receiver';

  /** How long after capture every phone plays live sound. */
  function liveDelay(room) {
    return room.live.on && isFast(room.live.by) ? room.fastDelay : room.delay;
  }

  /** Bytes of live sound worth queuing for one phone (see LIVE_BACKLOG_MIN_MS). */
  function liveBacklog(room) {
    return Math.min(MAX_CLIENT_BACKLOG, Math.max(LIVE_BACKLOG_MIN_MS, liveDelay(room)) * LIVE_BYTES_PER_MS);
  }

  /** The delay a plan gives at server time T. The phones use the same formula (public/audio.js planAt). */
  function planValue(points, T) {
    if (T <= points[0].at) return points[0].v;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      if (T <= b.at) return b.at > a.at ? a.v + ((b.v - a.v) * (T - a.at)) / (b.at - a.at) : b.v;
    }
    return points[points.length - 1].v;
  }

  /** Keeps the room's delay plan heading for liveDelay(room); returns the plan. */
  function planDelay(room, t = now()) {
    const target = liveDelay(room);
    const plan = room.delayPlan;
    const jump = room.delayJump;
    room.delayJump = false;
    if (plan.points[plan.points.length - 1].v === target && !jump) return plan;
    // Start after everything the phones have already queued.
    const start = t + planValue(plan.points, t) + RAMP_LEAD_MS;
    const from = planValue(plan.points, start);
    const up = target > from;
    if (jump || Math.abs(target - from) > (up ? RAMP_UP_MAX_MS : RAMP_MAX_MS) || !room.live.on) {
      room.delayPlan = { points: [{ at: t, v: target }], jumpAt: t };
      return room.delayPlan;
    }
    const before = plan.points.filter((p) => p.at < start);
    const anchor = before.filter((p) => p.at < t - 10000).at(-1); // older points only need one
    const recent = before.filter((p) => p.at >= t - 10000);
    room.delayPlan = {
      points: [
        ...(anchor ? [anchor] : []),
        ...recent,
        { at: start, v: from },
        { at: start + Math.abs(target - from) / (up ? RAMP_UP_SPEED : RAMP_SPEED), v: target },
      ],
      jumpAt: plan.jumpAt,
    };
    return room.delayPlan;
  }

  const receiverName = (room) => `Joint Speaker ${room.code}`;

  /** Start the receiver: the party appears in a music app's list of speakers. */
  function startReceiver(room) {
    if (room.receiver) return true;
    if (!env.receiver) return false;
    let running = 0;
    for (const r of rooms.values()) if (r.receiver) running++;
    if (running >= MAX_RECEIVERS) return false;
    const receiver = env.receiver.create({
      name: receiverName(room),
      now,
      onPacket: (packet) => {
        if (!(room.live.on && room.live.by === 'receiver')) return;
        // Every phone plays it — the host's too, since nobody hears the music app directly.
        const backlog = liveBacklog(room);
        for (const c of everyone(room)) {
          if (c.readyState === 1 && c.bufferedAmount < backlog) c.send(packet, { binary: true });
        }
      },
      onPlaying: (playing) => {
        room.receiverPlaying = playing;
        broadcastState(room);
      },
      onExit: () => {
        if (room.receiver !== receiver) return;
        room.receiver = null;
        room.receiverPlaying = false;
        if (room.live.by === 'receiver') room.live = { on: false, by: null };
        broadcastState(room);
      },
    });
    room.receiver = receiver;
    receiver.start();
    setLive(room, true, 'receiver');
    return true;
  }

  function stopReceiver(room) {
    const receiver = room.receiver;
    if (!receiver) return;
    room.receiver = null;
    room.receiverPlaying = false;
    receiver.stop();
  }

  function deleteRoom(code, room) {
    stopReceiver(room);
    clearTimeout(room.autoTimer);
    room.autoTimer = null;
    rooms.delete(code);
  }

  /**
   * The iPhone's broadcast ended on its own (iOS stopped it, the app closed,
   * or it was stopped from Control Center), not because the host turned
   * streaming off. Phones say so instead of just going quiet.
   */
  function sourceEnded(room) {
    room.live = { on: false, by: null };
    room.quiet = false;
    room.stoppedAt = now();
  }

  /**
   * Notes how loud the iPhone's stream is. Returns true when that flips the
   * party between playing and paused (its music app went silent, or came back).
   */
  function noteLevel(room, v, t = now()) {
    if (v > QUIET_LEVEL) room.heardAt = t;
    const quiet = t - room.heardAt >= QUIET_AFTER_MS;
    if (quiet === room.quiet) return false;
    room.quiet = quiet;
    return true;
  }

  /** Turn live streaming on or off. Turning it off tells the iPhone to end its broadcast. */
  function setLive(room, on, by, t = now()) {
    const wasSource = room.live.on && room.live.by === 'source';
    const wasBy = room.live.on ? room.live.by : null;
    if (on && isFast(by) && wasBy !== by) {
      room.fastDelay = FAST_START_MS;
      room.fastSince = t;
      room.fastChangedAt = t;
      room.fastRoseAt = 0;
      for (const c of everyone(room)) {
        c.info.need = null;
        c.info.needs = [];
      }
    }
    if (wasBy === 'receiver' && !(on && by === 'receiver')) stopReceiver(room);
    room.live = on ? { on: true, by } : { on: false, by: null };
    room.quiet = false;
    room.heardAt = t;
    if (on || wasBy) room.stoppedAt = 0; // started again, or the host stopped it
    if (on && room.playback.playing) {
      room.playback = { playing: false, startAt: 0, offset: currentPos(room, t), pauseAt: t };
    }
    if (wasSource && !(on && by === 'source')) send(room.source, { type: 'stop' });
  }

  /**
   * Timing report while an iPhone streams (TIMING_LOG=1): how late iPhone hands
   * over its sound, what each phone needs, and the party's delay. For tuning.
   */
  function noteCapture(room, cap) {
    room.capLast = { ...cap, at: now() };
    const w = (room.capWindow ??= { min: Infinity, max: 0, gap: 0, frames: 0, rate: 0, since: now() });
    w.min = Math.min(w.min, Number(cap.minMs) || 0);
    w.max = Math.max(w.max, Number(cap.maxMs) || 0);
    w.gap = Math.max(w.gap, Number(cap.gapMs) || 0);
    w.frames = Number(cap.frames) || 0;
    w.rate = Number(cap.rate) || 0;
    if (!env.timingLog || now() - w.since < 2000) return;
    const needs = [...room.clients].map((c) => {
      const p = c.info.play || {};
      const need = c.info.need != null && now() - c.info.needAt < 4000 ? Math.round(c.info.need) : '–';
      return `${c.info.name || 'phone'} ${need} (audio ${p.ctx}, played ${p.played}, dropped ${p.drops}, skips ${p.resyncs}, speaker ${p.outMs} ms, gain ${p.gain})`;
    });
    env.log(
      `  [${room.code}] iPhone hands over ${w.frames}-frame chunks (${w.rate} Hz) ` +
        `${w.min.toFixed(0)}–${w.max.toFixed(0)} ms after they play, longest pause ${w.gap.toFixed(0)} ms` +
        ` · phones need ${needs.join(', ') || '–'} ms · delay ${liveDelay(room)} ms`,
    );
    room.capWindow = null;
  }

  /** Keeps a phone's reports of what it needs, for NEED_MEMORY_MS. */
  function noteNeed(c, need, t) {
    c.info.need = need;
    c.info.needAt = t;
    const reports = (c.info.needs ||= []);
    reports.push({ at: t, v: need });
    while (reports.length && t - reports[0].at > NEED_MEMORY_MS) reports.shift();
  }

  /**
   * What a phone needs over the last NEED_MEMORY_MS, forgiving one short
   * hiccup, or null if it hasn't reported lately. While the party has only
   * just gone live, what it needs right now.
   */
  function steadyNeed(c, t, settling) {
    const reports = c.info.needs || [];
    const last = reports[reports.length - 1];
    if (!last || t - last.at > 4000) return null;
    if (settling) return last.v;
    const values = reports.map((r) => r.v).sort((a, b) => b - a);
    const span = Math.max(1000, last.at - reports[0].at);
    const skip = Math.round((NEED_FORGIVE_MS * reports.length) / span);
    // Too few reports to tell a hiccup from a habit yet: the middle one.
    if (values.length <= skip) return values[values.length >> 1];
    return values[skip];
  }

  /** While an iPhone streams: one steady delay that every phone can keep up with. */
  function tuneFastDelay(room) {
    if (!(room.live.on && isFast(room.live.by))) return;
    const t = now();
    // The host plays the receiver's sound too, so it counts; an iPhone's broadcast it doesn't.
    const players = room.live.by === 'receiver' ? everyone(room) : [...room.clients];
    const settling = t - room.fastSince < FAST_SETTLE_MS;
    const needs = players.map((c) => steadyNeed(c, t, settling)).filter((v) => v != null);
    if (!needs.length) return;
    const target = clamp(Math.round(Math.max(...needs) + FAST_HEADROOM_MS), FAST_MIN_MS, 3000);
    const d = room.fastDelay;
    let next = d;
    if (settling) {
      next = target; // the music has only just started: go straight there
    } else if (target > d) {
      // A phone keeps cutting out: give it room now, with a little to spare
      // so it doesn't happen again at the next small rise.
      next = target + 20;
      room.fastRoseAt = t;
    } else if (d - target > 40 && t - (room.fastRoseAt || 0) > FAST_CALM_MS && t - room.fastChangedAt > 4000) {
      // Come down only after a long calm, in small steps that glide in.
      next = d - FAST_STEP_DOWN_MS;
    }
    if (next === d) return;
    room.fastDelay = next;
    room.fastChangedAt = t;
    broadcastState(room);
  }

  // ---------------------------------------------------------------- Auto-sync
  //
  // The listening device (the "ear") asks to start. The server gives every
  // phone that makes sound a turn, tells each phone when its turn is, and tells
  // the ear the whole order. The ear measures how late each probe arrived and
  // sends back a correction per phone, which the server passes on.

  /** Every device that would make sound right now. */
  function calSpeakers(room) {
    return everyone(room).filter((c) => c.readyState === 1 && c.info.plays);
  }

  /**
   * Lines up phones without anyone asking. A phone counts as new until a run
   * has lined it up; each gets a couple of tries (it may be in another room,
   * or muted) and is then left for someone to tap Sync. This is remembered
   * per device for the whole party, so a phone that reconnects (its screen
   * was locked, say) doesn't set the beeps off again.
   */
  function queueAutoSync(room) {
    if (room.autoTimer || !autoSyncPlan(room)) return;
    room.autoTimer = setTimeout(() => {
      room.autoTimer = null;
      if (rooms.get(room.code) !== room) return;
      const plan = autoSyncPlan(room);
      if (!plan) return;
      for (const c of plan.waiting) {
        const seen = autoSeen(room, c);
        seen.tries++;
        seen.lastTry = now();
      }
      startCal(room, plan.ear);
    }, AUTO_SYNC_WAIT_MS);
    if (room.autoTimer && room.autoTimer.unref) room.autoTimer.unref();
  }

  /** What the automatic runs have done for this device so far in this party. */
  function autoSeen(room, c) {
    const seen = (room.autoSeen ??= new Map());
    if (!seen.has(c.info.id)) seen.set(c.info.id, { tries: 0, synced: false, lastTry: 0 });
    return seen.get(c.info.id);
  }

  /** The listening device and the phones still to line up, or null when there is nothing to do. */
  function autoSyncPlan(room) {
    if (room.cal || !room.live.on) return null;
    const t = now();
    if (room.calLast && t - room.calLast.at < AUTO_SYNC_GAP_MS) return null;
    const speakers = calSpeakers(room);
    const ear = speakers.find((c) => c.info.autoEar);
    if (!ear) return null;
    const waiting = speakers.filter((c) => {
      if (c === ear || c.info.synced) return false;
      const seen = autoSeen(room, c);
      // A phone that wasn't heard waits a while before its next try, so the
      // music isn't interrupted again straight away.
      return !seen.synced && seen.tries < AUTO_SYNC_TRIES && (!seen.tries || t - seen.lastTry > AUTO_SYNC_RETRY_MS);
    });
    return waiting.length ? { ear, waiting } : null;
  }

  function startCal(room, ear) {
    if (room.cal) return send(ear, { type: 'cal', op: 'done', error: 'busy' });
    // The host listens when it can; otherwise any phone with a microphone may.
    if (ear !== room.host && room.host && room.host.info.canHear) {
      return send(ear, { type: 'cal', op: 'done', error: 'host-only' });
    }
    room.cal = {
      id: env.randomHex(4),
      ear,
      round: 0, // 0: the quick round; 1: the wide round, for phones the quick one missed
      order: [],
      found: new Map(), // socket -> { heard, moved }: was it heard, and how far it was moved (ms)
      ref: null,
      timer: null,
    };
    runCalRound(room);
  }

  function runCalRound(room) {
    const cal = room.cal;
    if (!cal) return;
    const { ear } = cal;
    const spec = cal.round === 0 ? CAL_ROUNDS.quick : CAL_ROUNDS.wide;
    const speakers = calSpeakers(room);
    // If the ear plays too, it goes first and last: its own speaker is the
    // reference the other phones are lined up with.
    const earPlays = speakers.includes(ear);
    // The wide round is only for the phones the quick one didn't hear. (With
    // a silent ear the phones are lined up on the middle one, so then every
    // phone takes part again, to keep that middle the same.)
    const others = speakers
      .filter((c) => c !== ear && (cal.round === 0 || !earPlays || (cal.found.has(c) && !cal.found.get(c).heard)))
      .slice(0, CAL_MAX_PHONES);
    if (!others.length) return endCal(room, { error: cal.round === 0 ? 'alone' : 'unheard' });
    const order = earPlays ? [ear, ...others, ear] : others;
    const earliest = Math.max(0, ...order.map((c) => Number(c.info.nudge) || 0));
    const at = now() + clamp(earliest + CAL_LEAD_SPARE_MS, CAL_LEAD_MIN_MS, 2500);
    const end = at + order.length * spec.slotMs + spec.tailMs;
    // Every phone keeps playing music until just before the first probe.
    const quietAt = at - spec.refBeforeMs - CAL_QUIET_BEFORE_MS;
    const turnAt = (k) => at + k * spec.slotMs;
    const rounds = cal.round === 0 ? 1 : 2;
    cal.order = order;
    for (const c of everyone(room)) {
      const turns = [];
      order.forEach((o, k) => {
        if (o === c) turns.push({ at: turnAt(k), variant: k % 2 });
      });
      const msg = { type: 'cal', op: 'run', id: cal.id, round: cal.round, rounds, at, end, quietAt, turns };
      if (c === ear) {
        msg.listen = {
          order: order.map((o, k) => ({ sid: o.info.sid, at: turnAt(k), variant: k % 2 })),
          ref: earPlays ? ear.info.sid : null,
          beforeMs: spec.beforeMs,
          afterMs: spec.afterMs,
          refBeforeMs: spec.refBeforeMs,
          refAfterMs: spec.refAfterMs,
        };
      }
      send(c, msg);
    }
    clearTimeout(cal.timer);
    cal.timer = setTimeout(() => endCal(room, { error: 'timeout' }), end - now() + 10000);
  }

  /** The ear's measurements for one round: pass each phone its correction. */
  function onCalResult(room, ws, m) {
    const cal = room.cal;
    if (!cal || ws !== cal.ear || m.id !== cal.id || m.round !== cal.round) return;
    const bySid = new Map(cal.order.map((c) => [c.info.sid, c]));
    (cal.log ||= []).push({
      round: cal.round,
      ref: m.ref,
      drift: m.drift,
      order: cal.order.map((c) => c.info.name),
      rows: (Array.isArray(m.rows) ? m.rows.slice(0, 80) : []).map((r) => ({ ...r, name: bySid.get(String(r && r.sid))?.info.name })),
    });
    if (typeof m.drift === 'number' && Math.abs(m.drift) > CAL_SLIP_MS && (cal.slips || 0) < CAL_SLIP_RETRIES) {
      cal.slips = (cal.slips || 0) + 1;
      clearTimeout(cal.timer);
      cal.timer = setTimeout(() => runCalRound(room), 200);
      return;
    }
    for (const row of Array.isArray(m.rows) ? m.rows.slice(0, 80) : []) {
      const c = row && bySid.get(String(row.sid));
      if (!c) continue;
      const entry = cal.found.get(c) || { heard: false, moved: 0 };
      cal.found.set(c, entry);
      if (typeof row.delta !== 'number' || !Number.isFinite(row.delta)) continue;
      const delta = clamp(row.delta, -1500, 1500);
      entry.heard = true;
      entry.moved += delta;
      if (delta !== 0) send(c, { type: 'cal', op: 'apply', id: cal.id, delta });
    }
    cal.ref = m.ref === 'middle' ? 'middle' : 'listener';
    // Every phone heard: done in one quick round. Otherwise the wide round
    // looks again for the ones that weren't.
    const missed = [...cal.found].some(([c, e]) => c !== cal.ear && !e.heard);
    if (cal.round === 0 && missed) {
      cal.round = 1;
      clearTimeout(cal.timer);
      // A moment for every phone to move to its new timing first.
      cal.timer = setTimeout(() => runCalRound(room), 200);
      return;
    }
    const heard = [...cal.found].some(([c, e]) => c !== cal.ear && e.heard);
    endCal(room, heard ? {} : { error: 'unheard' });
  }

  function endCal(room, { error = null }) {
    const cal = room.cal;
    if (!cal) return;
    clearTimeout(cal.timer);
    room.cal = null;
    const rows = [];
    if (!error) {
      for (const [c, entry] of cal.found) {
        const ok = entry.heard;
        if (ok) {
          c.info.synced = true;
          autoSeen(room, c).synced = true;
        }
        rows.push({
          sid: c.info.sid,
          name: c.info.name,
          host: c === room.host,
          ear: c === cal.ear,
          moved: ok ? entry.moved : null,
          ok,
        });
      }
    }
    room.calLast = { at: now(), error, rows, ref: cal.ref, ear: cal.ear.info.name, rounds: cal.log || [] };
    broadcast(room, { type: 'cal', op: 'done', id: cal.id, error, rows, ref: cal.ref });
    queueMembers(room);
  }

  // ------------------------------------------------------------- Abuse limits

  const roomsMadeBy = new Map(); // ip -> timestamps of rooms created in the last hour

  function canCreateRoom(ip) {
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const recent = (roomsMadeBy.get(ip) || []).filter((t) => t > hourAgo);
    roomsMadeBy.set(ip, recent);
    if (recent.length >= ROOMS_PER_IP_PER_HOUR) return false;
    if (rooms.size >= MAX_ROOMS) {
      // Make space by forgetting parties nobody is in any more.
      for (const [code, r] of rooms) if (isEmpty(r)) deleteRoom(code, r);
      if (rooms.size >= MAX_ROOMS) return false;
    }
    recent.push(Date.now());
    return true;
  }

  function storedSongBytes() {
    let total = 0;
    for (const r of rooms.values()) if (r.track) total += r.track.data.length;
    return total;
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  // ---------------------------------------------------------------- WebSocket

  /**
   * A device came back on a new connection: close its old one now. Its
   * room is cleared first, so closing it doesn't count as leaving; but if it
   * was listening for Auto-sync, that run can't finish, so it ends here
   * instead of keeping every phone quiet until it times out.
   */
  function retire(room, old) {
    old.info.room = null;
    if (room.cal && room.cal.ear === old) endCal(room, { error: 'left' });
    try {
      old.close(4000, 'replaced');
    } catch {}
  }

  function handleHello(ws, m) {
    ws.info.name = String(m.name || 'Phone').slice(0, 24);
    ws.info.id = String(m.clientId || env.uuid()).slice(0, 64);

    let room;
    if (m.role === 'source') {
      room = m.room && rooms.get(String(m.room).toUpperCase());
      if (!room || room.hostKey !== m.hostKey) {
        send(ws, { type: 'error', code: 'no-room', message: 'That party has ended' });
        return;
      }
      if (room.source && room.source !== ws) retire(room, room.source);
      room.source = ws;
      ws.info.role = 'source';
    } else if (m.role === 'host') {
      room = m.room && rooms.get(String(m.room).toUpperCase());
      if (!room || room.hostKey !== m.hostKey) {
        if (!canCreateRoom(ws.info.ip)) {
          send(ws, { type: 'error', code: 'busy', message: 'Too many parties right now. Try again soon.' });
          return;
        }
        room = createRoom();
      }
      // Same host reconnecting from a new socket: retire the old one.
      if (room.host && room.host !== ws) retire(room, room.host);
      room.host = ws;
      ws.info.role = 'host';
    } else {
      room = m.room && rooms.get(String(m.room).toUpperCase());
      if (!room) {
        send(ws, { type: 'error', code: 'no-room', message: 'No party with that code' });
        return;
      }
      // Drop a stale socket for the same device, if it's still around.
      for (const other of room.clients) {
        if (other.info.id === ws.info.id && other !== ws) {
          room.clients.delete(other);
          retire(room, other);
        }
      }
      const speakers = room.clients.size + (room.host ? 1 : 0);
      if (speakers >= MAX_ROOM_SPEAKERS) {
        send(ws, { type: 'error', code: 'full', message: 'This party is full' });
        return;
      }
      room.clients.add(ws);
      ws.info.role = 'listener';
    }
    room.emptySince = null;
    ws.info.room = room.code;
    send(ws, {
      type: 'welcome',
      role: ws.info.role,
      room: room.code,
      hostKey: ws.info.role === 'host' ? room.hostKey : undefined,
      you: ws.info.sid,
      build: env.build || undefined, // which copy of the web app this server hands out
      state: publicState(room),
    });
    broadcastState(room);
  }

  function handleHostCommand(room, m) {
    const t = now();
    switch (m.type) {
      case 'set':
        if (typeof m.delay === 'number') room.delay = clamp(Math.round(m.delay), 200, 5000);
        if (typeof m.loud === 'boolean') room.loud = m.loud;
        break;
      case 'live':
        // The iPhone app's page asks for 'source' (its broadcast extension);
        // a laptop sharing a tab streams itself.
        setLive(room, !!m.on, m.by === 'source' && room.source ? 'source' : 'host', t);
        break;
      case 'receiver':
        if (!m.on) {
          if (room.live.by === 'receiver') setLive(room, false, null, t);
          else stopReceiver(room);
        } else if (!startReceiver(room)) {
          send(room.host, env.receiver
            ? { type: 'error', code: 'receiver-busy', message: 'Too many parties use this right now. Try again later.' }
            : { type: 'error', code: 'no-receiver', message: 'This server can’t do that.' });
          return;
        }
        break;
      case 'play': {
        if (!room.track) return;
        setLive(room, false, null, t);
        room.stoppedAt = 0; // the host moved on to a song
        const offset = typeof m.offset === 'number' ? m.offset : currentPos(room, t);
        room.playback = { playing: true, startAt: t + PLAY_LEAD_MS, offset: Math.max(0, offset), pauseAt: 0 };
        break;
      }
      case 'pause': {
        const at = t + PAUSE_LEAD_MS;
        room.playback = { playing: false, startAt: 0, offset: currentPos(room, at), pauseAt: at };
        break;
      }
      case 'seek': {
        const offset = Math.max(0, Number(m.offset) || 0);
        room.playback = room.playback.playing
          ? { playing: true, startAt: t + SEEK_LEAD_MS, offset, pauseAt: 0 }
          : { playing: false, startAt: 0, offset, pauseAt: 0 };
        break;
      }
      case 'stop':
        room.playback = { playing: false, startAt: 0, offset: 0, pauseAt: 0 };
        break;
      case 'beeps':
        broadcast(room, { type: 'beeps', at: t + 900, count: 12, interval: 500 });
        return;
      default:
        return;
    }
    broadcastState(room);
  }

  function onMessage(ws, data, isBinary) {
    const room = rooms.get(ws.info.room);

    if (isBinary) {
      // Live audio packet: fan it out untouched, but only from whoever is streaming.
      if (!room || !room.live.on) return;
      const streamer = room.live.by === 'source' ? room.source : room.host;
      if (ws !== streamer) return;
      const backlog = liveBacklog(room);
      for (const c of room.clients) {
        if (c.readyState === 1 && c.bufferedAmount < backlog) c.send(data, { binary: true });
      }
      return;
    }

    // A device sends a few messages a second; ignore anything far beyond that.
    const sec = Math.floor(Date.now() / 1000);
    if (ws.info.rateSec !== sec) {
      ws.info.rateSec = sec;
      ws.info.rateCount = 0;
    }
    if (++ws.info.rateCount > MAX_MESSAGES_PER_SECOND) return;

    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;

    if (m.type === 'ping') {
      // Answer immediately — the round-trip time is what the clock sync measures.
      send(ws, { type: 'pong', t0: m.t0, ts: now() });
      return;
    }
    if (m.type === 'hello') return handleHello(ws, m);
    if (!room) return;

    if (ws.info.role === 'source') {
      if (ws !== room.source) return;
      if (m.type === 'live') {
        // The iPhone started (or stopped) sending sound.
        if (m.on) setLive(room, true, 'source');
        else if (room.live.on && room.live.by === 'source') sourceEnded(room);
        broadcastState(room);
      } else if (m.type === 'level') {
        // How loud the iPhone's sound is, for the host's meter.
        const vol = typeof m.vol === 'number' ? clamp(m.vol, 0, 1) : null;
        const v = clamp(Number(m.v) || 0, 0, 1);
        send(room.host, { type: 'level', v, vol });
        if (room.live.on && room.live.by === 'source' && noteLevel(room, v)) broadcastState(room);
        if (m.cap && typeof m.cap === 'object') noteCapture(room, m.cap);
      }
      return;
    }

    if (m.type === 'status') {
      ws.info.rtt = typeof m.rtt === 'number' ? Math.round(m.rtt) : null;
      ws.info.ready = m.ready ? String(m.ready) : null;
      ws.info.nudge = typeof m.nudge === 'number' ? m.nudge : 0;
      ws.info.play = m.play && typeof m.play === 'object' ? m.play : null;
      ws.info.plays = !!m.plays;
      // "Ask me to listen whenever a phone needs lining up" (see queueAutoSync).
      ws.info.autoEar = !!m.ear;
      const canHear = !!m.canHear;
      if (canHear !== ws.info.canHear) {
        ws.info.canHear = canHear;
        if (ws === room.host) broadcastState(room);
      }
      if (typeof m.need === 'number' && Number.isFinite(m.need)) {
        noteNeed(ws, clamp(m.need, -1000, 5000), now());
        tuneFastDelay(room);
      }
      queueMembers(room);
      queueAutoSync(room);
      return;
    }
    if (m.type === 'cal') {
      if (m.op === 'start') startCal(room, ws);
      else if (m.op === 'result') onCalResult(room, ws, m);
      else if (m.op === 'cancel' && room.cal && (ws === room.cal.ear || ws === room.host)) endCal(room, { error: 'cancelled' });
      return;
    }
    if (ws === room.host) handleHostCommand(room, m);
  }

  // ------------------------------------------------------- Connections

  const sockets = new Set();

  /** A new connection. `ip` is only used to limit how many parties one address starts. */
  function connect(ws, ip) {
    ws.info = {
      id: env.uuid(),
      sid: env.randomHex(6), // names this connection during Auto-sync
      name: 'Phone',
      role: null,
      room: null,
      rtt: null,
      ready: null,
      nudge: 0,
      plays: false, // makes sound right now
      canHear: false, // has a microphone the page can use
      autoEar: false, // listens for Auto-sync whenever the server asks
      synced: false, // lined up by Auto-sync since it joined
      ip: ip || 'unknown',
    };
    ws.isAlive = true;
    sockets.add(ws);
  }

  function disconnect(ws) {
    sockets.delete(ws);
    leaveRoom(ws);
  }

  /** Every 15 s or so: drop dead connections and forget rooms nobody has used for a while. */
  function sweep() {
    for (const ws of sockets) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [code, room] of rooms) {
      if (room.emptySince && room.emptySince < cutoff) deleteRoom(code, room);
    }
    const hourAgo = Date.now() - 60 * 60 * 1000;
    for (const [ip, times] of roomsMadeBy) {
      if (!times.some((t) => t > hourAgo)) roomsMadeBy.delete(ip);
    }
  }

  /** Receivers are separate programs: stop them with the server. */
  function shutdown() {
    for (const room of rooms.values()) stopReceiver(room);
  }

  // ------------------------------------------------------------- Songs
  //
  // The hub decides who may add a song and how big it may be; whoever runs
  // the hub receives the bytes and keeps them (`track.data`, which only needs
  // a `length` here).

  /** May this upload start? Returns { budget } in bytes, or { status, error }. */
  function uploadBudget(code, hostKey, declaredBytes) {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room || room.hostKey !== hostKey) return { status: 403, error: 'Only the host can add songs' };
    const maxMb = Math.round(MAX_UPLOAD_BYTES / MB);
    const tooBig = { status: 413, error: `File too big (max ${maxMb} MB)` };
    if (declaredBytes > MAX_UPLOAD_BYTES) return tooBig;
    // Songs live in memory; the room's previous song is replaced by this one.
    const had = room.track ? room.track.data.length : 0;
    const budget = Math.min(MAX_UPLOAD_BYTES, MAX_TOTAL_UPLOAD_BYTES - (storedSongBytes() - had));
    return { status: 200, budget, tooBig, busy: { status: 503, error: 'Server is busy. Try a smaller file.' } };
  }

  /** The upload arrived: make it the party's song. Returns its id. */
  function setTrack(code, { name, type, data }) {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room) return null;
    room.track = {
      id: env.randomHex(6),
      name: String(name || 'Untitled').slice(0, 120),
      type: type || 'application/octet-stream',
      data,
    };
    setLive(room, false, null);
    room.playback = { playing: false, startAt: 0, offset: 0, pauseAt: 0 };
    broadcastState(room);
    return room.track.id;
  }

  /** Everything about every party, for the diagnostics page. No host keys. */
  function debug() {
    const t = now();
    return [...rooms.values()].map((room) => ({
      code: room.code,
      now: t,
      live: room.live,
      source: !!room.source,
      delay: liveDelay(room),
      fastDelay: room.fastDelay,
      plan: room.delayPlan,
      capture: room.capLast ? { ...room.capLast, ageMs: Math.round(t - room.capLast.at) } : null,
      sync: room.calLast ? { ...room.calLast, ageMs: Math.round(t - room.calLast.at) } : null,
      syncRunning: !!room.cal,
      members: everyone(room).map((c) => ({
        role: c.info.role,
        name: c.info.name,
        sid: c.info.sid,
        rtt: c.info.rtt,
        nudge: c.info.nudge,
        plays: c.info.plays,
        canHear: c.info.canHear,
        autoEar: c.info.autoEar,
        autoTries: room.autoSeen?.get(c.info.id)?.tries ?? 0,
        synced: c.info.synced,
        need: c.info.need == null ? null : Math.round(c.info.need),
        steadyNeed: steadyNeed(c, t, false) == null ? null : Math.round(steadyNeed(c, t, false)),
        needAgeMs: c.info.needAt ? Math.round(t - c.info.needAt) : null,
        play: c.info.play,
      })),
    }));
  }

  /** What the host's Lock Screen shows about a party, or null if it's gone. */
  function status(code) {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room) return null;
    const s = publicState(room);
    return { room: s.room, speakers: s.speakers, live: !!s.live.on, quiet: !!s.quiet, stopped: !s.live.on && !!s.stoppedAt, gone: false };
  }

  return { rooms, connect, message: onMessage, disconnect, sweep, shutdown, uploadBudget, setTrack, limits, debug, status };
}

/**
 * For hosts that aren't JavaScript (the iPhone app): connections are plain
 * numbers on the native side, and `native` carries out what the hub asks.
 *
 * @param {object} native  send(id, text), sendBinary(id), close(id, code),
 *                         buffered(id) -> bytes waiting, ping(id)
 */
function createBridge(hub, native) {
  const conns = new Map();
  return {
    open(id, ip) {
      const conn = {
        readyState: 1,
        get bufferedAmount() {
          return native.buffered(id);
        },
        send(data, opts) {
          // Binary is the live packet the native side is handing over right
          // now; it never crosses into JavaScript, so there is nothing to pass.
          if (opts && opts.binary) native.sendBinary(id);
          else native.send(id, String(data));
        },
        close(code) {
          native.close(id, code || 1000);
        },
        terminate() {
          native.close(id, 0);
        },
        ping() {
          native.ping(id);
        },
      };
      conns.set(id, conn);
      hub.connect(conn, ip);
    },
    text(id, text) {
      const conn = conns.get(id);
      if (conn) hub.message(conn, text, false);
    },
    /** A live packet arrived from `id`; the hub answers with sendBinary calls. */
    binary(id) {
      const conn = conns.get(id);
      if (conn) hub.message(conn, null, true);
    },
    pong(id) {
      const conn = conns.get(id);
      if (conn) conn.isAlive = true;
    },
    closed(id) {
      const conn = conns.get(id);
      if (!conn) return;
      conns.delete(id);
      conn.readyState = 3;
      hub.disconnect(conn);
    },
    sweep() {
      hub.sweep();
    },
    uploadBudget(code, hostKey, declaredBytes) {
      return JSON.stringify(hub.uploadBudget(code, hostKey, declaredBytes));
    },
    setTrack(code, name, type, length) {
      return hub.setTrack(code, { name, type, data: { length } });
    },
    /** The id and type of the party's song, if `id` is still the current one. */
    track(code, id) {
      const room = hub.rooms.get(String(code || '').toUpperCase());
      return room && room.track && room.track.id === id ? room.track.type : null;
    },
    debug() {
      return JSON.stringify(hub.debug());
    },
    status(code) {
      return JSON.stringify(hub.status(code));
    },
    /** Ids of every song still held, so the native side can drop the rest. */
    trackIds() {
      return [...hub.rooms.values()].filter((r) => r.track).map((r) => r.track.id);
    },
  };
}

module.exports = { createHub, createBridge };
