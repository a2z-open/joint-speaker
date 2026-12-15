// Joint Speaker — the pearl card.
//
// The party's artwork as a glossy card. It leans with a dragging finger, 1:1,
// and springs back when let go, carrying the finger's speed. Under that it sways
// slowly on the shared party clock, so every phone's card moves the same way.
// A pearl sheen (white and pale pink light) slides across it as it turns.
//
// Only transform and opacity are written, once per frame, and only when they
// change. With Reduce Motion the card rests still and doesn't lean.

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const cards = [];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// How far the card leans per pixel dragged, and the most it leans.
const LEAN = 0.16;
const MAX_Y = 20;
const MAX_X = 14;

/** A spring on one axis. Response in seconds; damping 1 = no overshoot. */
function spring(s, target, response, damping, dt) {
  const w = (2 * Math.PI) / response;
  // Small steps keep a stiff spring stable at any frame rate.
  for (let left = dt; left > 0; left -= 1 / 240) {
    const h = Math.min(left, 1 / 240);
    const a = -w * w * (s.x - target) - 2 * damping * w * s.v;
    s.v += a * h;
    s.x += s.v * h;
  }
}

/**
 * Makes `el` (a .pearl with a .pearl-face inside) a pearl card.
 * Its sway comes from data-sway (degrees); `base` can be set every frame instead.
 */
export function pearl(el) {
  const c = {
    el,
    face: el.querySelector('.pearl-face'),
    sheen: el.querySelector('.sheen'),
    sway: Number(el.dataset.sway || 0),
    phase: cards.length * 1.3,
    base: null, // { ry, rx, sc } set by the owner, or null for the card's own sway
    ry: { x: 0, v: 0 }, // the finger's lean, around the vertical axis
    rx: { x: 0, v: 0 }, // and the horizontal one
    drag: null,
    last: '',
  };

  el.addEventListener('pointerdown', (e) => {
    if (reduced.matches || e.button > 0) return;
    c.drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, moved: false, ry0: c.ry.x, rx0: c.rx.x };
  });
  const move = (e) => {
    const d = c.drag;
    if (!d || e.pointerId !== d.id) return;
    d.dx = e.clientX - d.x0;
    d.dy = e.clientY - d.y0;
    // A tap stays a tap: only past 8 px does it become a lean.
    if (!d.moved && Math.hypot(d.dx, d.dy) > 8) {
      d.moved = true;
      try { el.setPointerCapture(e.pointerId); } catch {}
      el.classList.add('held');
    }
  };
  const end = (e) => {
    const d = c.drag;
    if (!d || e.pointerId !== d.id) return;
    c.drag = null;
    el.classList.remove('held');
    if (d.moved) {
      // The finger was turning the card, not pressing what's on it.
      const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
      el.addEventListener('click', eat, { capture: true, once: true });
      setTimeout(() => el.removeEventListener('click', eat, { capture: true }), 350);
    }
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('lostpointercapture', end);

  cards.push(c);
  return c;
}

/** Moves every visible card one frame. t is the shared party clock in seconds. */
export function stepPearls(t, dt) {
  dt = clamp(dt, 0, 1 / 20);
  for (const c of cards) {
    if (!c.el.offsetParent) continue; // hidden screen
    const still = reduced.matches;
    const d = c.drag;
    if (d && d.moved) {
      // Track the finger closely, critically damped.
      spring(c.ry, clamp(d.ry0 + d.dx * LEAN, -MAX_Y, MAX_Y), 0.12, 1, dt);
      spring(c.rx, clamp(d.rx0 - d.dy * LEAN, -MAX_X, MAX_X), 0.12, 1, dt);
    } else {
      // Let go: back to rest with the finger's speed, a little give at the end.
      spring(c.ry, 0, 0.5, 0.78, dt);
      spring(c.rx, 0, 0.5, 0.78, dt);
    }
    let bry = 0;
    let brx = 0;
    let sc = 1;
    if (c.base) ({ ry: bry, rx: brx, sc } = c.base);
    else if (!still && c.sway) {
      bry = Math.sin(t * 0.37 + c.phase) * c.sway;
      brx = Math.cos(t * 0.29 + c.phase) * c.sway * 0.55;
    }
    const ry = still ? (c.base ? bry : 0) : bry + c.ry.x;
    const rx = still ? (c.base ? brx : 0) : brx + c.rx.x;
    const key = `${ry.toFixed(2)}|${rx.toFixed(2)}|${sc.toFixed(4)}`;
    if (key === c.last) continue;
    c.last = key;
    c.face.style.transform = `rotateY(${ry.toFixed(2)}deg) rotateX(${rx.toFixed(2)}deg) scale(${sc.toFixed(4)})`;
    if (c.sheen) {
      // The light slides the other way as the card turns, and brightens a little.
      const lean = Math.min(1, Math.hypot(ry, rx) / 18);
      c.sheen.style.transform = `translate3d(${(-ry * 2.4).toFixed(1)}%, ${(rx * 1.6).toFixed(1)}%, 0)`;
      c.sheen.style.opacity = (0.55 + lean * 0.45).toFixed(3);
    }
  }
}
