// Rebuild the three silent How it works loops with node scripts/make-walkthrough.mjs.
// Requires Chrome and ffmpeg with libx264 (or set FFMPEG). Render actual cards from
// index.html at reading size. The example party, taps and iOS confirmation are
// illustrations: no real invite address, network, broadcast or customer data.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { startBrowser } from '../test/rig/launch.js';

const dir = fileURLToPath(new URL('../public/', import.meta.url));
const browser = await startBrowser();
if (!browser) throw new Error('No Chrome or Playwright browser found');
const work = mkdtempSync(path.join(tmpdir(), 'walkthrough-'));
const fps = 30;
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 450 }, deviceScaleFactor: 2.4 });
  // Serve only the files the artwork needs, with no app scripts or server.
  await page.route('http://demo.local/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/styles.css">' });
    if (['styles.css', 'art-speaker.webp'].includes(name)) return route.fulfill({ path: path.join(dir, name) });
    return route.abort();
  });
  await page.goto('http://demo.local/');
  await page.addStyleTag({ content: `
    * { animation: none !important; transition: none !important }
    body { overflow: hidden; background: radial-gradient(ellipse at 12% 5%,#ffdfef,transparent 58%),
      radial-gradient(ellipse at 92% 35%,#c6ceff,transparent 62%),linear-gradient(148deg,#e8e2fa,#f6f6fa 72%) }
    article { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:18px }
    .card { width:320px; box-shadow:0 14px 32px -14px #24134f36 }
    .music-card .seg { width:148px }
    .holo { width:240px; min-width:0; margin:0 }
    .holo-face { box-shadow:6px 16px 32px -12px #24134f80 }
    .home-orb { width:186px }
    #touch { position:fixed; width:38px; height:38px; border-radius:50%; box-shadow:0 0 0 2px #fff,0 0 0 3px #0003; background:#ff97c988 }
    .broadcast { text-align:center; justify-items:center; border-radius:32px; gap:18px; padding:24px }
    .broadcast b { font-size:20px }
    .broadcast span { font-weight:600; font-size:18px; border-top:1px solid #0002; width:100%; padding-top:17px; color:#0060df }
    .player { text-align:center }
    .np-sub { margin-bottom:0 }
    .holo-code { font-size:52px }
  ` });
  await page.evaluate(async ({ html, qr }) => {
    const app = new DOMParser().parseFromString(html, 'text/html');
    const pick = (sel) => app.querySelector(sel).outerHTML;
    const art = pick('.home-orb');
    const shots = [
      art + pick('#home div.row-card'),
      pick('.host-card'),
      pick('.invite-card'),
      pick('#join-form'),
      art + '<div class="card player"><p class="np-title">Waiting for music</p><p class="np-sub">2 speakers</p></div>',
      art + pick('.music-card'),
      art + '<div class="card broadcast"><b>Screen Broadcast</b>Joint Speaker<span>Start Broadcast</span></div>',
      art + '<div class="card music-card">' + pick('.live-row') + '<div class="bars"></div><p style="text-align:center">Every phone in step</p></div>',
    ];
    document.body.innerHTML = shots.map(s => '<article>' + s + '</article>').join('') + '<div id="touch"></div>';
    const scenes = [...document.querySelectorAll('article')];
    const select = s => document.querySelector(s);
    const code = 'BEAT';
    for (const el of document.querySelectorAll('.holo-code')) el.textContent = code;
    for (const el of document.querySelectorAll('img:not([src])')) el.src = qr;
    select('#live-start').textContent = 'Start streaming';
    select('#stream-hint').hidden = true;
    const bars = scenes[7].querySelector('.bars');
    bars.innerHTML = '<span></span>'.repeat(38);
    await Promise.all([...document.images].map(img => img.decode()));
    await document.fonts.ready;
    const touch = select('#touch');
    const progress = x => Math.max(0, Math.min(1, x));
    const ease = x => 1 - (1 - progress(x)) ** 3;
    const tap = (el, t) => {
      const b = el.getBoundingClientRect();
      touch.style.left = b.x + b.width / 2 - 19 + 'px';
      touch.style.top = b.y + b.height / 2 - 19 + 'px';
      touch.style.opacity = progress((t + .34) * 5) * progress(1 - t * 4);
      touch.style.transform = 'scale(' + (.55 + .45 * ease((t + .34) * 4) + .45 * ease(t * 4)) + ')';
      el.style.transform = 'scale(' + (1 - .06 * Math.exp(-130 * t * t)) + ')';
    };
    // Drive every position from frame time, including the crossfade back to
    // frame zero. Recording speed never changes the pacing or drops a tap.
    window.frame = (step, t, duration) => {
      const cuts = [[[0,0],[1.44,1]], [[0,2],[1.75,3],[4.1,4]], [[0,5],[1.65,6],[3.55,7]]][step];
      const u = progress((t - duration + .46) / .46);
      const fade = u * u * (3 - 2 * u);
      const clock = t * (1 - fade);
      for (const s of scenes) s.hidden = true;
      cuts.forEach(([start, id], i) => {
        const s = scenes[id];
        const enter = i ? ease((t - start) / .46) : 1;
        const leave = i + 1 < cuts.length ? ease((t - cuts[i+1][0]) / .32) : fade;
        const a = enter * (1 - leave) + (i === 0 ? fade : 0);
        s.hidden = a <= 0;
        s.style.opacity = a;
        s.style.transform = 'translateY(' + (26 * (1-enter) - 16 * leave * (1-fade)) + 'px) scale(' + (.91 + .09*a) + ')';
        const orb = s.querySelector('.home-orb');
        const beat = id === 7 ? Math.exp(-8 * (t % .5)) : 0;
        if (orb) orb.style.transform = 'translateY(' + (-5*Math.sin(clock*2)) + 'px) rotate(' + (7*Math.sin(clock*1.7)) + 'deg) scale(' + (1+.08*beat) + ')';
        const card = s.querySelector('.holo-face');
        if (card) {
          card.style.transform = 'rotateY(' + (6*Math.sin(clock*1.8)-24*(1-enter)) + 'deg) rotateX(3deg)';
          card.querySelector('.sheen').style.transform = 'translateX(' + (59*Math.sin(clock*1.8)) + '%)';
        }
      });
      touch.style.opacity = 0;
      if (step === 0 && t < 1.53) tap(select('#host-btn'), t - 1.24);
      if (step === 1) {
        select('#join-form .card-title').textContent = 'Join the party';
        document.querySelectorAll('.otp-cell').forEach((cell, i) => {
          cell.textContent = t >= 2.36 + i*.25 ? code[i] : '';
          cell.classList.toggle('filled', !!cell.textContent);
        });
        if (t > 3 && t < 4.15) tap(select('#join-form button'), t - 3.88);
      }
      if (step === 2) {
        if (t < 1.7) tap(select('#live-start'), t - 1.42);
        if (t > 2 && t < 3.6) tap(select('.broadcast span'), t - 3.32);
        const playing = t >= 4.85;
        scenes[7].querySelector('p').textContent = playing ? 'Every phone in step' : 'Press play in your music app';
        [...bars.children].forEach((b, i) => {
          const v = playing ? .14 + .8 * Math.abs(Math.sin(t * 6 + i * .33) * Math.cos(t * 3 + i * .17)) : .05;
          b.style.transform = 'scaleY(' + v + ')';
        });
      }
    };
  }, { html: readFileSync(path.join(dir,'index.html'), 'utf8'), qr: await QRCode.toDataURL('Joint Speaker demo: BEAT', { margin: 1, scale: 18 }) });

  for (const [step, duration] of [4.5, 6.3, 7.5].entries()) {
    const name = 'walk-' + (step + 1);
    for (let i = 0; i < fps * duration; i++) {
      await page.evaluate(args => window.frame(...args), [step, i/fps, duration]);
      await page.screenshot({ path: path.join(work, i + '.png') });
    }
    const mp4 = path.join(work, name + '.mp4');
    execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v','error','-framerate',String(fps),'-i',path.join(work,'%d.png'),
      '-frames:v',String(fps*duration),'-vf','scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
      '-c:v','libx264','-crf','18','-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709','-movflags','+faststart',mp4]);
    // A readable fallback for Reduce Motion, offline errors and disabled autoplay.
    const still = [1, 3.4, 2.5][step] * fps;
    execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v','error','-y','-i',path.join(work, still+'.png'),
      '-c:v','libwebp','-quality','90',path.join(dir, name+'.webp')]);
    copyFileSync(mp4, path.join(dir, name+'.mp4'));
    console.log('Saved',name);
  }
} finally {
  await browser.close();
  rmSync(work, { recursive:true, force:true });
}
