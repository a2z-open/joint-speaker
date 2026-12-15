// The first-run onboarding (public/onboarding.js), on the party page as the
// iPhone app shows it: the native bridge is faked, the page is served from localhost.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, startServer } from './rig/launch.js';

const PORT = 3071;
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

const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

/** A page in the iPhone app (or, with inApp false, a plain browser). Notes any request off this computer. */
async function open(t, inApp = true) {
  const context = await browser.newContext(phone);
  t.after(() => context.close());
  if (inApp) {
    await context.addInitScript(() => {
      window.webkit = { messageHandlers: { jointSpeaker: { postMessage() {} } } };
      window.JointSpeakerNative = { version: 3 };
    });
  }
  const page = await context.newPage();
  const errors = [];
  const outside = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => { if (!r.url().startsWith(`http://localhost:${PORT}`) && !/^(data|blob):/.test(r.url())) outside.push(r.url()); });
  t.after(() => { assert.deepEqual(errors, []); assert.deepEqual(outside, [], 'everything comes from the app itself'); });
  await page.goto(`http://localhost:${PORT}/`);
  return page;
}

const title = (page) => page.textContent('.ob-page.active .ob-title');
const button = (page) => page.textContent('.ob-next');
const TITLES = ['Start a party', 'Friends join', 'Press play'];

test('first open walks through three steps, each with its clip of the app, then stays done', { skip, timeout: 60000 }, async (t) => {
  const page = await open(t);
  await page.waitForSelector('#onboard.on');
  const seen = [];
  for (let i = 0; i < TITLES.length; i++) {
    seen.push(await title(page));
    // This step's clip is showing, fetched whole from the app itself (its built-in server can't serve byte ranges).
    assert.equal(await page.$eval('video.ob-art.active', (v) => v.dataset.src), `/walk-${i + 1}.mp4`);
    assert.equal(await page.$$eval('video.ob-art.active', (v) => v.length), 1);
    await page.waitForFunction(() => document.querySelector('video.ob-art.active').src.startsWith('blob:'));
    assert.equal(await page.getAttribute('.ob-steps', 'aria-valuenow'), String(i + 1));
    assert.equal(await button(page), i === TITLES.length - 1 ? 'Get started' : 'Continue');
    await page.click('.ob-next');
  }
  assert.deepEqual(seen, TITLES);
  await page.waitForSelector('#onboard', { state: 'hidden' });
  for (let i = 1; i <= TITLES.length; i++) {
    const res = await page.request.get(`http://localhost:${PORT}/walk-${i}.mp4`);
    assert.equal(res.status(), 200, `walk-${i}.mp4 is there`);
  }

  await page.reload();
  await page.waitForTimeout(1000);
  assert.ok(await page.isHidden('#onboard'), 'it does not come back once done');
  assert.ok(await page.evaluate(() => getComputedStyle(document.body).fontFamily.includes('system-ui')), 'the phone\'s own font');
  await page.click('#onboard-btn'); // how it works
  await page.waitForSelector('#onboard.on');
  assert.equal(await title(page), TITLES[0], 'it starts again from the first step');
  await page.click('.ob-skip');
  await page.waitForSelector('#onboard', { state: 'hidden' });
});

test('back and the arrow keys move between steps, and escape closes', { skip, timeout: 30000 }, async (t) => {
  const page = await open(t);
  await page.waitForSelector('#onboard.on');
  assert.ok(await page.$eval('.ob-back', (b) => getComputedStyle(b).visibility === 'hidden'), 'no back on the first step');
  await page.click('.ob-next');
  await page.click('.ob-next');
  await page.click('.ob-back');
  assert.equal(await title(page), TITLES[1]);
  await page.keyboard.press('ArrowRight');
  assert.equal(await title(page), TITLES[2]);
  await page.keyboard.press('ArrowLeft');
  assert.equal(await title(page), TITLES[1]);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#onboard', { state: 'hidden' });
});

test('swiping moves between pages', { skip, timeout: 30000 }, async (t) => {
  const page = await open(t);
  await page.waitForSelector('#onboard.on');
  const swipe = async (from, to) => {
    await page.mouse.move(from, 400);
    await page.mouse.down();
    await page.mouse.move(to, 400, { steps: 5 });
    await page.mouse.up();
  };
  await swipe(300, 100);
  assert.equal(await title(page), TITLES[1]);
  await swipe(100, 300);
  assert.equal(await title(page), TITLES[0]);
});

test('a plain browser never shows the onboarding', { skip, timeout: 30000 }, async (t) => {
  const page = await open(t, false);
  await page.waitForTimeout(1000);
  assert.ok(await page.isHidden('#onboard'));
  assert.ok(await page.isHidden('#onboard-btn'));
});

test('Reduce Motion shows the action on every step without playing a clip', { skip, timeout: 30000 }, async (t) => {
  const page = await open(t);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  await page.waitForSelector('#onboard.on');
  for (let i = 1; i <= TITLES.length; i++) {
    const video = page.locator('video.ob-art.active');
    assert.equal(await video.getAttribute('poster'), `/walk-${i}.webp`);
    assert.ok(await video.evaluate(async (v) => {
      const image = new Image();
      image.src = v.poster;
      await image.decode();
      return v.paused && !v.src && image.width / image.height === 4 / 5;
    }));
    await page.click('.ob-next');
  }
});

test('closing during a slow fetch cannot restart playback behind home', { skip, timeout: 30000 }, async (t) => {
  const page = await open(t);
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  await page.route('**/walk-1.mp4', async (r) => { await wait; await r.continue(); });
  await page.reload();
  await page.waitForSelector('#onboard.on');
  await page.click('.ob-skip');
  release();
  await page.waitForFunction(() => document.querySelector('video.ob-art').src.startsWith('blob:'));
  await page.waitForSelector('#onboard', { state: 'hidden' });
  assert.ok(await page.$$eval('video.ob-art', (videos) => videos.every(v => v.paused)));
  assert.ok(await page.$eval('#home', (home) => !home.inert));
});
