// Records public/walk-1.mp4 … walk-5.mp4: short clips of the real party page,
// as the iPhone app shows it, one per page of the first-run onboarding
// (public/onboarding.js). One recorded host phone and one recorded guest phone
// go through a whole party; each clip is cut out of their recordings.
// Each clip shows the app as it looks, moving artwork and all, minus its status
// pill and some small print. It is cropped around the app's cards to one size for
// all five clips, and saved as H.264, which every iPhone (and the Simulator)
// plays. The onboarding shows each clip as a rounded window.
// Re-run it whenever the screens change:
//   node scripts/make-walkthrough.mjs
// Needs Chrome (or the playwright-core browser), ffmpeg with libx264, and
// Python with Pillow (to find where the cards are).
// FFMPEG=/path/to/ffmpeg picks an ffmpeg that is not on the PATH.
// Frames come from Chrome's own screencast.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, startServer } from '../test/rig/launch.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(path.join(tmpdir(), 'walkthrough-'));
const PORT = 3091;
const W = 390;
const H = 844;
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const ffmpegEnv = { ...process.env, DYLD_LIBRARY_PATH: process.env.FFMPEG ? path.dirname(FFMPEG) : process.env.DYLD_LIBRARY_PATH ?? '' };
const ffmpeg = (...args) => execFileSync(FFMPEG, ['-y', '-loglevel', 'error', ...args], { env: ffmpegEnv });
const PAD = 56; // device pixels kept around the app's cards

// The app as it looks, with less to read: no status pill, no small print.
const TIDY = `
  .island { display: none !important; }
  .listen-tip, .listen-actions { visibility: hidden; } /* far below the card: just the card */
  .listen::before { display: none !important; } /* and so not the shade behind them either */
  #bigqr-link, #bigqr-link ~ .tiny-ink { display: none !important; } /* the address and the Wi-Fi note */
  .diag { display: none !important; } /* the sync sheet's numbers for testers */
  /* Only while finding where the cards are: everything else see-through. */
  html.measure, html.measure body { background: transparent !important; }
  html.measure .ambient, html.measure .window { visibility: hidden !important; }
  html.measure .overlay { background: transparent !important; -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
  html.measure body:has(.overlay:not([hidden])) .screen { visibility: hidden; }`;

const server = await startServer(PORT);
const browser = await startBrowser({ args: ['--force-device-scale-factor=2'] }); // screencast frames at 2x, sharp on a phone
if (!browser) throw new Error('No browser: install Chrome, or the playwright-core browser');

/** A recorded phone. inApp: the page as the iPhone app shows it. */
async function phone(inApp) {
  const context = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  });
  await context.addInitScript((app) => {
    localStorage.setItem('onboarded2', '1'); // no onboarding inside the onboarding's own clips
    if (app) {
      window.webkit = { messageHandlers: { jointSpeaker: { postMessage() {} } } };
      window.JointSpeakerNative = { version: 3 };
    }
  }, inApp);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('  page error:', e.message));
  await page.goto(`http://localhost:${PORT}/`);
  await page.addStyleTag({ content: TIDY });
  const cdp = await context.newCDPSession(page);
  await page.waitForTimeout(1500); // fonts
  return { context, page, cdp };
}

/** Taps like a finger: a soft circle where the touch lands, then the real tap. */
async function tap(page, selector) {
  const box = await page.locator(selector).boundingBox();
  await page.evaluate(([x, y]) => {
    const dot = document.createElement('div');
    dot.style.cssText = `position:fixed;left:${x - 22}px;top:${y - 22}px;width:44px;height:44px;border-radius:50%;
      background:rgba(255,255,255,.45);box-shadow:0 0 0 2px rgba(255,255,255,.9);z-index:9999;pointer-events:none;
      transform:scale(.4);opacity:0;transition:transform .25s ease,opacity .25s ease`;
    document.body.append(dot);
    requestAnimationFrame(() => { dot.style.transform = 'scale(1)'; dot.style.opacity = '1'; });
    setTimeout(() => { dot.style.transform = 'scale(1.5)'; dot.style.opacity = '0'; }, 450);
    setTimeout(() => dot.remove(), 800);
  }, [box.x + box.width / 2, box.y + box.height / 2]);
  await page.waitForTimeout(380);
  await page.click(selector);
}

/** A see-through picture of just the app's cards, to find where they are. */
async function cards(page, name) {
  const file = path.join(work, `${name}.png`);
  await page.evaluate(() => document.documentElement.classList.add('measure'));
  await page.screenshot({ path: file, omitBackground: true });
  await page.evaluate(() => document.documentElement.classList.remove('measure'));
  // Let the page draw itself whole again first: the screencast's first frame is
  // whatever was drawn last, and a see-through frame comes out black in the clip.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.waitForTimeout(250);
  return file;
}

/**
 * Records what `act` shows: Chrome's screencast frames, timed as they came, as
 * concat-list lines, and where the cards are when it starts and ends.
 */
async function clip(ph, name, act) {
  const before = await cards(ph.page, `${name}-before`);
  const dir = path.join(work, name);
  mkdirSync(dir);
  const frames = [];
  const onFrame = ({ data, metadata, sessionId }) => {
    const file = path.join(dir, `${String(frames.length).padStart(5, '0')}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    frames.push({ file, t: metadata.timestamp });
    ph.cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  };
  ph.cdp.on('Page.screencastFrame', onFrame);
  await ph.cdp.send('Page.startScreencast', { format: 'png', maxWidth: W * 2, maxHeight: H * 2 });
  await act(ph.page);
  const end = Date.now() / 1000;
  await ph.cdp.send('Page.stopScreencast');
  ph.cdp.off('Page.screencastFrame', onFrame);
  const after = await cards(ph.page, `${name}-after`);
  const lines = frames.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.001, (frames[i + 1]?.t ?? end) - f.t).toFixed(4)}`);
  checkEnds(name, lines);
  return { lines, shots: [before, after] };
}

/** Where the app's cards are in recorded clips: the box around them at each clip's start and end. */
function measure(...clips) {
  const lines = clips.flatMap((c) => c.lines);
  const shots = clips.flatMap((c) => c.shots);
  const find = `import sys\nfrom PIL import Image\nbs = [Image.open(f).getchannel('A').point(lambda a: 255 if a >= 16 else 0).getbbox() for f in sys.argv[1:]]\nbs = [b for b in bs if b]\nim = Image.open(sys.argv[1])\nprint(im.width, im.height, *([min(b[0] for b in bs), min(b[1] for b in bs), max(b[2] for b in bs), max(b[3] for b in bs)] if bs else []))`;
  const out = spawnSync('python3', ['-c', find, ...shots], { encoding: 'utf8' });
  const [fw, fh, x1, y1, x2, y2] = out.stdout.trim().split(' ').map(Number);
  if (!(x2 > x1)) throw new Error(`no cards found ${out.stderr}`);
  return { lines, fw, fh, x1, y1, x2, y2 };
}

/** Stops if a recorded part starts or ends on a dark (see-through) frame, which would flash black as the clip loops. */
function checkEnds(name, lines) {
  const files = lines.map((l) => l.match(/file '(.+)'/)[1]);
  const ends = [...files.slice(0, 4), ...files.slice(-4)];
  const code = `import sys\nfrom PIL import Image, ImageStat\nfor f in sys.argv[1:]:\n  im = Image.open(f).convert('RGB').resize((64, 128))\n  print(sum(ImageStat.Stat(im).mean) / 3)`;
  const out = spawnSync('python3', ['-c', code, ...ends], { encoding: 'utf8' });
  const means = out.stdout.trim().split('\n').map(Number);
  if (means.some((m) => !(m >= 60))) throw new Error(`${name}: a dark frame at its start or end (${means.map(Math.round)})`);
}

/** Saves each clip as public/walk-<n>.mp4: all one size, each centred on what it shows. */
function encodeAll(clips) {
  const boxes = clips.map((c) => measure(...c));
  const even = (v) => v & ~1;
  const w = even(Math.min(boxes[0].fw, Math.max(...boxes.map((b) => b.x2 - b.x1)) + 2 * PAD));
  const h = even(Math.min(boxes[0].fh, Math.max(...boxes.map((b) => b.y2 - b.y1)) + 2 * PAD));
  boxes.forEach((b, i) => {
    const x = even(Math.max(0, Math.min(b.fw - w, Math.round((b.x1 + b.x2 - w) / 2))));
    const y = even(Math.max(0, Math.min(b.fh - h, Math.round((b.y1 + b.y2 - h) / 2))));
    const list = path.join(work, `walk-${i + 1}.txt`);
    writeFileSync(list, [...b.lines, b.lines.at(-1).split('\n')[0]].join('\n')); // the last frame again, so its duration counts
    ffmpeg('-f', 'concat', '-safe', '0', '-i', list,
      '-vf', `crop=${w}:${h}:${x}:${y},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`, '-r', '30', '-an',
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '21', '-profile:v', 'high', '-colorspace', 'bt709', '-color_primaries', 'bt709',
      '-color_trc', 'bt709', '-color_range', 'tv', '-movflags', '+faststart', path.join(root, 'public', `walk-${i + 1}.mp4`));
  });
  console.log(`clips are ${w / 2} × ${h / 2} points`);
}

/** A mono 16-bit WAV file of `seconds` of sound(t). */
function wav(seconds, sound, rate = 44100) {
  const n = seconds * rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sound(i / rate))) * 32767), 44 + i * 2);
  return buf;
}

const hasCode = () => /^[A-Z0-9]{4}$/.test(document.querySelector('#host-code').textContent.trim());

try {
  const host = await phone(true);
  const guest = await phone(false);

  // 2 — start a party
  const party = await clip(host, 'party', async (p) => {
    await p.waitForTimeout(700);
    await tap(p, '#host-btn');
    await p.waitForFunction(hasCode);
    await p.waitForTimeout(1800);
  });
  const code = (await host.page.textContent('#host-code')).trim();

  // 3 — friends join: the host's invite, then a friend types the code
  const invite = await clip(host, 'invite', async (p) => {
    await p.waitForTimeout(400);
    await p.evaluate(() => {
      // an example address in place of this computer's, in the form the iPhone shows
      const link = document.querySelector('#bigqr-link');
      const fix = () => { const t = link.textContent.replace(/\d+\.\d+\.\d+\.\d+:\d+/, '192.168.1.24:3000'); if (t !== link.textContent) link.textContent = t; };
      new MutationObserver(fix).observe(link, { childList: true, characterData: true, subtree: true });
      fix(); // the address is already there before the sheet opens
    });
    await tap(p, '#show-room');
    await p.waitForTimeout(2200);
  });
  await host.page.click('#bigqr-close');
  const join = await clip(guest, 'join', async (p) => {
    await p.waitForTimeout(500);
    await tap(p, '#code-input');
    for (const ch of code) {
      await p.keyboard.type(ch);
      await p.waitForTimeout(220);
    }
    await tap(p, '#join-form button[type=submit]');
    await p.waitForFunction(() => document.body.dataset.screen === 'listen');
    await p.waitForTimeout(1800);
  });

  // 4 — press play: the broadcast can't run here, so Live is shown the way the page shows it, meter and all
  await host.page.waitForTimeout(800);
  const stream = await clip(host, 'stream', async (p) => {
    await p.waitForTimeout(500);
    await p.evaluate(() => {
      document.querySelector('#live-start').addEventListener('click', () => {
        const set = (sel, v) => { const el = document.querySelector(sel); if (el.hidden !== v) el.hidden = v; };
        const show = () => { set('#live-idle', true); set('#live-on', false); set('#live-tip', false); };
        show();
        window.__live = new MutationObserver(show);
        window.__live.observe(document.querySelector('#tab-live'), { attributes: true, subtree: true, attributeFilter: ['hidden'] });
        const bars = [...document.querySelectorAll('#live-bars span')];
        const t0 = performance.now();
        const beat = () => {
          const t = (performance.now() - t0) / 1000;
          bars.forEach((b, i) => {
            const v = 0.18 + 0.7 * Math.abs(Math.sin(t * 5.1 + i * 0.55) * Math.cos(t * 2.3 + i * 0.21)) * (0.6 + 0.4 * Math.abs(Math.sin(t * 8)));
            b.style.setProperty('transform', `scaleY(${v.toFixed(3)})`, 'important');
          });
          if (window.__live) requestAnimationFrame(beat);
        };
        requestAnimationFrame(beat);
      }, { capture: true, once: true });
    });
    await tap(p, '#live-start');
    await p.waitForTimeout(3200);
  });
  await host.page.evaluate(() => {
    window.__live.disconnect();
    window.__live = null;
    document.querySelectorAll('#live-bars span').forEach((b) => b.style.removeProperty('transform'));
    document.querySelector('#live-idle').hidden = false;
    document.querySelector('#live-on').hidden = true;
  });

  // 5 — perfectly in sync: Sync, then Auto-sync (its listening is played back, not run)
  const sync = await clip(host, 'sync', async (p) => {
    await p.waitForTimeout(400);
    await tap(p, '#sync-btn');
    await p.waitForTimeout(900);
    await p.evaluate(() => {
      document.addEventListener('click', (e) => {
        if (!e.target.closest('#autosync-btn')) return;
        e.stopImmediatePropagation();
        const note = document.querySelector('#sync-note');
        const started = performance.now();
        // held in place: the page redraws the sheet as the party's state changes
        setInterval(() => {
          const ok = performance.now() - started > 1500;
          const text = ok ? 'All 2 speakers in sync.' : 'Listening…';
          if (note.textContent !== text) note.textContent = text;
          note.classList.toggle('good', ok);
        }, 30);
      }, { capture: true, once: true });
    });
    await tap(p, '#autosync-btn');
    await p.waitForTimeout(3300);
  });
  await host.page.click('#sync-close');

  // 1 — every phone, one big speaker: a song plays and the friend's phone comes alive
  const song = path.join(work, 'party mix.wav');
  writeFileSync(song, wav(40, (t) => 0.4 * Math.sin(2 * Math.PI * 110 * t) * (0.55 + 0.45 * Math.sin(2 * Math.PI * 2 * t)) + 0.2 * Math.sin(2 * Math.PI * 220 * t)));
  await host.page.click('[data-tab=file]');
  await host.page.setInputFiles('#file-empty .file-input', song);
  await host.page.waitForFunction(() => !document.querySelector('#play-btn').disabled && !document.querySelector('#track-box').hidden, null, { timeout: 30000 });
  await host.page.waitForTimeout(1500);
  await host.page.click('#play-btn');
  await guest.page.waitForFunction(() => document.body.classList.contains('on-air'), null, { timeout: 30000 });
  await guest.page.waitForTimeout(1200);
  const listen = await clip(guest, 'listen', (p) => p.waitForTimeout(5000));


  // The onboarding's five clips, in its order.
  encodeAll([[listen], [party], [invite, join], [stream], [sync]]);
  console.log('wrote public/walk-1.mp4 … walk-5.mp4');
} finally {
  await browser.close();
  server.proc.kill();
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
