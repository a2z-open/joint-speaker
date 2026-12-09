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
const TITLES = ['every phone, one speaker', 'start a party', 'friends join in seconds', 'press play', 'perfectly in sync'];

test('first open walks through five steps, each with its clip of the app, then stays done', { skip, timeout: 60000 }, async (t) => {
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
    assert.equal(await button(page), i === TITLES.length - 1 ? 'get started' : 'continue');
    await page.click('.ob-next');
  }
  assert.deepEqual(seen, TITLES);
  await page.waitForSelector('#onboard', { state: 'hidden' });
  for (let i = 1; i <= 5; i++) {
    const res = await page.request.get(`http://localhost:${PORT}/walk-${i}.mp4`);
    assert.equal(res.status(), 200, `walk-${i}.mp4 is there`);
  }

  await page.reload();
  await page.waitForTimeout(1000);
  assert.ok(await page.isHidden('#onboard'), 'it does not come back once done');
  assert.ok(await page.evaluate(() => document.fonts.check('500 16px Inter')), 'Inter is loaded');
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
