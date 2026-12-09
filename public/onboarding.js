// First-run tutorial of the iPhone app: five short steps, each a clip of the
// real app (public/walk-1.mp4 … walk-5.mp4, made by scripts/make-walkthrough.mjs)
// with one line about it. Continue, swipe, go back, or skip.

// Kept in the page's localStorage, so a new port (3000–3004) shows it again.
// A new name for the redone tutorial, so phones that saw the old one see this once.
const DONE_KEY = 'onboarded2';

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const root = document.querySelector('#onboard');
const pages = [...root.querySelectorAll('.ob-page')];
const videos = [...root.querySelectorAll('.ob-stage video')];
const steps = root.querySelector('.ob-steps');
const next = root.querySelector('.ob-next');
const back = root.querySelector('.ob-back');

let at = 0;
let hideTimer = 0;

export const onboarded = () => localStorage.getItem(DONE_KEY) === '1';

export function showOnboarding() {
  clearTimeout(hideTimer);
  root.hidden = false;
  requestAnimationFrame(() => root.classList.add('on'));
  go(0);
  videos.forEach((v) => load(v).catch(() => {})); // all five, in order, so swiping ahead finds them ready
  // The dialog itself takes focus (for the keys), without a ring on the button.
  root.focus({ preventScroll: true });
}

function close() {
  localStorage.setItem(DONE_KEY, '1');
  videos.forEach((v) => v.pause());
  root.classList.remove('on');
  hideTimer = setTimeout(() => (root.hidden = true), 300);
}

const loading = new Map();
/** Loads a clip once, whole: the iPhone app's built-in server can't serve the byte ranges a <video src> asks for. */
function load(v) {
  if (!v) return Promise.resolve();
  if (!loading.has(v)) {
    const done = fetch(v.dataset.src)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`${v.dataset.src}: ${r.status}`))))
      .then((blob) => { v.src = URL.createObjectURL(blob); });
    loading.set(v, done);
  }
  return loading.get(v);
}

function go(i) {
  at = Math.max(0, Math.min(pages.length - 1, i));
  pages.forEach((p, k) => {
    p.classList.toggle('active', k === at);
    p.inert = k !== at;
    p.setAttribute('aria-hidden', String(k !== at));
  });
  [...steps.children].forEach((dot, k) => dot.classList.toggle('on', k === at));
  steps.setAttribute('aria-valuenow', String(at + 1));
  back.style.visibility = at ? 'visible' : 'hidden';
  next.textContent = at === pages.length - 1 ? 'get started' : 'continue';

  videos.forEach((v, k) => {
    v.classList.toggle('active', k === at);
    if (k !== at) v.pause();
  });
  const v = videos[at];
  load(v).then(() => v === videos[at] && !root.hidden && start(v)).catch(() => {});
  load(videos[at + 1]).catch(() => {}); // ready before it is needed
}

function start(v) {
  if (reduced.matches) {
    // No moving pictures: the clip's last moment, which shows the result.
    const still = () => { v.currentTime = Math.max(0, v.duration - 0.1); };
    if (v.readyState >= 1) still();
    else v.addEventListener('loadedmetadata', still, { once: true });
  } else {
    v.currentTime = 0;
    v.play().catch(() => {}); // if it can't play, its first frame still shows
  }
}

const forward = () => (at === pages.length - 1 ? close() : go(at + 1));

next.addEventListener('click', forward);
back.addEventListener('click', () => go(at - 1));
root.querySelector('.ob-skip').addEventListener('click', close);
root.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight' && at < pages.length - 1) go(at + 1);
  else if (e.key === 'ArrowLeft' && at) go(at - 1);
  else if (e.key === 'Escape') close();
});

// Swipe left and right between steps.
let x0 = null;
root.addEventListener('pointerdown', (e) => (x0 = e.clientX));
root.addEventListener('pointercancel', () => (x0 = null));
root.addEventListener('pointerup', (e) => {
  if (x0 === null) return;
  const dx = e.clientX - x0;
  x0 = null;
  if (Math.abs(dx) <= 50) return;
  if (dx > 0 && at) go(at - 1);
  else if (dx < 0 && at < pages.length - 1) go(at + 1);
});
