// First-run onboarding of the iPhone app: five full-screen pages, each playing a
// short clip of the real app doing one step of a party (scripts/make-walkthrough.mjs).
// Continue, swipe, or skip.

// shortcut: kept in the page's localStorage, so a new port (3000–3004) shows it again; store it in the app if that matters.
const DONE_KEY = 'onboarded';

const root = document.querySelector('#onboard');
const pages = [...root.querySelectorAll('.ob-page')];
const fill = root.querySelector('.ob-progress span');
const next = root.querySelector('.ob-next');
const videos = pages.map((p) => p.querySelector('video'));
let at = 0;
let loading = null;

export const onboarded = () => localStorage.getItem(DONE_KEY) === '1';

export function showOnboarding() {
  root.hidden = false;
  loading ??= Promise.all(videos.map(load));
  requestAnimationFrame(() => root.classList.add('on'));
  go(0);
  next.focus({ preventScroll: true });
}

function go(i) {
  at = Math.max(0, Math.min(pages.length - 1, i));
  pages.forEach((p, k) => {
    p.classList.toggle('active', k === at);
    p.classList.toggle('past', k < at);
    p.inert = k !== at;
  });
  fill.style.width = `${((at + 1) / pages.length) * 100}%`;
  videos.forEach((v, k) => {
    if (k !== at) return v.pause();
    v.currentTime = 0; // each clip starts over when its page comes up
    if (v.src) v.play().catch(() => {});
  });
  next.textContent = at === pages.length - 1 ? 'let’s party' : 'continue';
}

// Fetched whole: the iPhone app's built-in server can't serve the byte ranges a <video src> asks for.
async function load(v) {
  try {
    v.src = URL.createObjectURL(await (await fetch(v.dataset.src)).blob());
    if (v === videos[at] && !root.hidden) v.play().catch(() => {});
  } catch {} // no clip: the page still has its words
}

function close() {
  localStorage.setItem(DONE_KEY, '1');
  videos.forEach((v) => v.pause());
  root.classList.remove('on');
  setTimeout(() => { root.hidden = true; }, 350);
}

next.addEventListener('click', () => (at === pages.length - 1 ? close() : go(at + 1)));
root.querySelector('.ob-skip').addEventListener('click', close);

// Swipe left and right between pages.
let x0 = null;
root.addEventListener('pointerdown', (e) => { x0 = e.clientX; });
root.addEventListener('pointerup', (e) => {
  if (x0 === null) return;
  const dx = e.clientX - x0;
  x0 = null;
  if (Math.abs(dx) > 50) go(at + (dx < 0 ? 1 : -1));
});
