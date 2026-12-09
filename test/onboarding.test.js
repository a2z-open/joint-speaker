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
const clipPlays = (page) => page.waitForFunction(() => {
  const v = document.querySelector('.ob-page.active video');
  return !v.paused && v.currentTime > 0.3;
});
const playingCount = (page) => page.$$eval('#onboard video', (vs) => vs.filter((v) => !v.paused).length);

test('first open walks through five pages, then stays done', { skip, timeout: 60000 }, async (t) => {
  const page = await open(t);
  await page.waitForSelector('#onboard.on');
  const seen = [];
  for (let i = 0; i < 5; i++) {
    await clipPlays(page); // each page plays its clip of the real app, and only that one
    assert.equal(await playingCount(page), 1);
    seen.push(await title(page));
    if (i < 4) await page.click('.ob-next');
  }
  assert.deepEqual(seen, ['every phone, one big speaker', 'start a party', 'friends join in seconds', 'press play', 'perfectly in sync']);
  assert.equal(await page.textContent('.ob-next'), 'let’s party');
  await page.click('.ob-next');
  await page.waitForSelector('#onboard', { state: 'hidden' });
  assert.equal(await playingCount(page), 0, 'clips stop once it closes');

  await page.reload();
  await page.waitForTimeout(1000);
  assert.ok(await page.isHidden('#onboard'), 'it does not come back once done');
  assert.ok(await page.evaluate(() => document.fonts.check('500 16px Inter')), 'Inter is loaded');
  await page.click('#onboard-btn'); // how it works
  await page.waitForSelector('#onboard.on');
  assert.equal(await title(page), 'every phone, one big speaker');
  await page.click('.ob-skip');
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
  assert.equal(await title(page), 'start a party');
  await swipe(100, 300);
  assert.equal(await title(page), 'every phone, one big speaker');
});

test('a plain browser never shows the onboarding', { skip, timeout: 30000 }, async (t) => {
  const page = await open(t, false);
  await page.waitForTimeout(1000);
  assert.ok(await page.isHidden('#onboard'));
  assert.ok(await page.isHidden('#onboard-btn'));
});
