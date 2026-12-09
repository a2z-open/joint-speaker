// Records public/walk-1.mp4 … walk-5.mp4: short clips of the real party page,
// as the iPhone app shows it, one per page of the first-run onboarding
// (public/onboarding.js). One recorded host phone and one recorded guest phone
// go through a whole party; each clip is cut out of their recordings.
// Only the app's cards are kept: the page is recorded see-through (no artwork
// behind it), cropped to what it draws, and saved as HEVC with alpha, so the
// cards sit straight on the onboarding's pink.
// Re-run it whenever the screens change:
//   node scripts/make-walkthrough.mjs
// Needs a Mac (VideoToolbox's HEVC-with-alpha encoder), Chrome (or the
// playwright-core browser) and ffmpeg. Frames come from Chrome's own screencast.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, startServer } from '../test/rig/launch.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(path.join(tmpdir(), 'walkthrough-'));
const PORT = 3091;
const W = 390;
const H = 844;
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
const PAD = 24; // device pixels kept around what the app draws

// Just the app's cards: no artwork, no dimming behind sheets, no status pill.
const CARDS_ONLY = `
  html, body { background: transparent !important; }
  .ambient, .window, .island { display: none !important; }
  .listen-tip, .listen-actions { visibility: hidden; } /* far below the card: just the card */
  #bigqr .tiny-ink { color: rgba(255, 255, 255, 0.9) !important; } /* drawn for the sheet's light wash, now gone */
  .overlay { background: transparent !important; -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
  body:has(.overlay:not([hidden])) .screen { visibility: hidden; }
  .panel { box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08) !important; }`;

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
    localStorage.setItem('onboarded', '1'); // no onboarding inside the onboarding's own clips
    if (app) {
      window.webkit = { messageHandlers: { jointSpeaker: { postMessage() {} } } };
      window.JointSpeakerNative = { version: 3 };
    }
  }, inApp);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('  page error:', e.message));
  await page.goto(`http://localhost:${PORT}/`);
  await page.addStyleTag({ content: CARDS_ONLY });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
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

/** Records what `act` shows: Chrome's screencast frames, timed as they came, as concat-list lines. */
async function clip(ph, name, act) {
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
  return frames.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.001, (frames[i + 1]?.t ?? end) - f.t).toFixed(4)}`);
}

/** Saves recorded clips, one after another, as public/walk-<n>.mp4, cropped to what the app draws and see-through around it. */
function encode(n, ...clips) {
  const lines = clips.flat();
  const list = path.join(work, `walk-${n}.txt`);
  writeFileSync(list, [...lines, lines.at(-1).split('\n')[0]].join('\n')); // the last frame again, so its duration counts
  const input = ['-f', 'concat', '-safe', '0', '-i', list];
  const log = spawnSync('ffmpeg', ['-hide_banner', ...input, '-vf', 'alphaextract,bbox=min_val=16', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const boxes = [...log.matchAll(/x1:(\d+) x2:(\d+) y1:(\d+) y2:(\d+)/g)].map((m) => m.slice(1).map(Number));
  const png = readFileSync(lines[0].match(/file '(.+)'/)[1]);
  const [fw, fh] = [png.readUInt32BE(16), png.readUInt32BE(20)]; // the frames' own size
  if (!boxes.length || boxes.every(([x1, x2, y1, y2]) => x1 === 0 && y1 === 0 && x2 >= fw - 1 && y2 >= fh - 1)) {
    throw new Error(`walk-${n}: the recording has no see-through background`);
  }
  const x = Math.max(0, Math.min(...boxes.map((b) => b[0])) - PAD) & ~1;
  const y = Math.max(0, Math.min(...boxes.map((b) => b[2])) - PAD) & ~1;
  const w = (Math.min(fw, Math.max(...boxes.map((b) => b[1])) + PAD) - x) & ~1;
  const h = (Math.min(fh, Math.max(...boxes.map((b) => b[3])) + PAD) - y) & ~1;
  ffmpeg(...input, '-vf', `fps=30,crop=${w}:${h}:${x}:${y}`, '-an', '-c:v', 'hevc_videotoolbox', '-q:v', '65',
    '-alpha_quality', '0.9', '-pix_fmt', 'bgra', '-tag:v', 'hvc1', '-movflags', '+faststart', path.join(root, 'public', `walk-${n}.mp4`));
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
  const song = path.join(work, 'party mix.m4a');
  ffmpeg('-f', 'lavfi', '-i', 'aevalsrc=0.4*sin(2*PI*110*t)*(0.55+0.45*sin(2*PI*2*t))+0.2*sin(2*PI*220*t):s=44100:d=40', '-c:a', 'aac', song);
  await host.page.click('[data-tab=file]');
  await host.page.setInputFiles('#file-empty .file-input', song);
  await host.page.waitForFunction(() => !document.querySelector('#play-btn').disabled && !document.querySelector('#track-box').hidden, null, { timeout: 30000 });
  await host.page.waitForTimeout(1500);
  await host.page.click('#play-btn');
  await guest.page.waitForFunction(() => document.body.classList.contains('on-air'), null, { timeout: 30000 });
  await guest.page.waitForTimeout(1200);
  const listen = await clip(guest, 'listen', (p) => p.waitForTimeout(5000));


  // The onboarding's five clips, in its order.
  encode(1, listen);
  encode(2, party);
  encode(3, invite, join);
  encode(4, stream);
  encode(5, sync);
  console.log('wrote public/walk-1.mp4 … walk-5.mp4');
} finally {
  await browser.close();
  server.proc.kill();
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
