// Joint Speaker — the speaker ring (the host's screen).
//
// Every phone in the party is a small card on a ring that turns slowly. A
// finger spins it: the ring follows the finger 1:1, keeps the finger's speed
// when let go, and slows back to its own pace. Empty places on the ring are
// "invite" cards. With Reduce Motion the ring lies flat, as a row that scrolls
// sideways. Phones are in colour; the empty places are the same art in grey,
// like old photos waiting for someone.
//
// Only transform and one custom property per card are written, once per frame,
// and only while the ring is on screen.

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const MIN_SLOTS = 10;
const CARD_W = 96;
const GAP = 8;
const PACE = 7; // degrees a second when nobody touches it
const DRAG = 0.42; // degrees per pixel

/**
 * @param {HTMLElement} el the .ring element, inside a .ring-stage
 * @param {{ onInvite: () => void }} opts
 */
export function createRing(el, { onInvite }) {
  const stage = el.parentElement;
  const r = { angle: -12, vel: PACE, drag: null, cards: [], step: 45, radius: 0, key: '', flat: null };

  function layout() {
    const n = r.cards.length;
    r.step = 360 / n;
    r.radius = Math.round((CARD_W / 2 + GAP) / Math.tan(Math.PI / n));
    r.cards.forEach((c, i) => {
      c.base = i * r.step;
      c.el.style.transform = r.flat ? '' : `rotateY(${c.base}deg) translateZ(${r.radius}px)`;
    });
  }

  function setFlat() {
    const flat = reduced.matches;
    if (flat === r.flat) return;
    r.flat = flat;
    el.classList.toggle('flat', flat);
    el.style.transform = '';
    layout();
    for (const c of r.cards) c.el.style.setProperty('--f', '1');
  }

  /** The phones, host first: [{ id, name, host, synced, plays, me }]. */
  function render(phones) {
    const key = JSON.stringify(phones.map((p) => [p.id, p.name, p.host, p.synced, p.plays, p.me]));
    if (key === r.key) return;
    r.key = key;
    const n = Math.max(MIN_SLOTS, phones.length + 1);
    el.textContent = '';
    r.cards = [];
    for (let i = 0; i < n; i++) {
      const p = phones[i];
      const card = document.createElement(p ? 'div' : 'button');
      card.className = 'ring-card';
      const label = document.createElement('span');
      label.className = 'ring-label';
      const b = document.createElement('b');
      const s = document.createElement('span');
      if (p) {
        card.setAttribute('role', 'listitem');
        card.classList.toggle('me', !!p.me);
        card.classList.toggle('off', !p.host && p.plays && !p.synced);
        b.textContent = p.me ? 'This iPhone' : p.name || 'Phone';
        s.textContent = p.host ? 'Host' : !p.plays ? 'Muted' : p.synced ? 'In sync' : 'Not synced yet';
        // Each phone shows its own piece of the artwork.
        card.style.setProperty('--x', `${(i * 37 + 18) % 100}%`);
        card.style.setProperty('--y', `${(i * 53 + 30) % 100}%`);
      } else {
        card.type = 'button';
        card.classList.add('ghost');
        card.setAttribute('aria-label', 'Invite a phone');
        b.textContent = '+';
        s.textContent = 'Invite';
        card.style.setProperty('--x', `${(i * 41 + 7) % 100}%`);
        card.style.setProperty('--y', `${(i * 29 + 12) % 100}%`);
        card.addEventListener('click', () => onInvite());
      }
      label.append(b, s);
      card.append(label);
      el.append(card);
      r.cards.push({ el: card, base: 0, f: -1 });
    }
    r.flat = null;
    setFlat();
  }

  // A horizontal drag spins it; a vertical one still scrolls the page.
  stage.addEventListener('pointerdown', (e) => {
    if (r.flat || e.button > 0) return;
    // A finger on the ring holds it still, so a tap lands on the card it was aimed at.
    r.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, last: e.clientX, t: performance.now(), on: false, v: 0 };
    r.vel = 0;
  });
  stage.addEventListener('pointermove', (e) => {
    const d = r.drag;
    if (!d || e.pointerId !== d.id) return;
    if (!d.on) {
      if (Math.abs(e.clientY - d.y) > 10 && Math.abs(e.clientY - d.y) > Math.abs(e.clientX - d.x)) { r.drag = null; return; }
      if (Math.abs(e.clientX - d.x) < 8) return;
      d.on = true;
      try { stage.setPointerCapture(e.pointerId); } catch {}
      stage.classList.add('dragging');
    }
    const now = performance.now();
    const dx = e.clientX - d.last;
    r.angle += dx * DRAG;
    const dt = Math.max(1, now - d.t) / 1000;
    d.v = d.v * 0.4 + ((dx * DRAG) / dt) * 0.6;
    d.last = e.clientX;
    d.t = now;
  });
  const end = (e) => {
    const d = r.drag;
    if (!d || e.pointerId !== d.id) return;
    r.drag = null;
    stage.classList.remove('dragging');
    if (d.on) {
      // Let go: the ring carries the finger's speed (if the finger was still moving).
      r.vel = performance.now() - d.t < 80 ? Math.max(-720, Math.min(720, d.v)) : 0;
      // The finger was turning the ring, not pressing an invite card.
      const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
      stage.addEventListener('click', eat, { capture: true, once: true });
      setTimeout(() => stage.removeEventListener('click', eat, { capture: true }), 350);
    }
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('lostpointercapture', end);
  reduced.addEventListener('change', setFlat);

  /** One frame. dt in seconds. */
  function step(dt) {
    if (r.flat || !r.cards.length || !el.offsetParent) return;
    dt = Math.min(dt, 1 / 20);
    if (!r.drag) {
      // Back to its own slow pace, smoothly (about a second).
      r.vel += (PACE - r.vel) * (1 - Math.exp(-dt * 2.2));
      r.angle += r.vel * dt;
    }
    r.angle %= 360;
    el.style.transform = `translateZ(${-r.radius}px) rotateX(-7deg) rotateY(${r.angle.toFixed(2)}deg)`;
    for (const c of r.cards) {
      // 1 facing the viewer, 0 at the back of the ring.
      const f = (Math.cos(((c.base + r.angle) * Math.PI) / 180) + 1) / 2;
      const q = Math.round(f * 40) / 40;
      if (q !== c.f) {
        c.f = q;
        c.el.style.setProperty('--f', String(q));
      }
    }
  }

  return { render, step };
}
