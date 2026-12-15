// The moving background behind every screen: liquid colour that keeps
// folding and flowing on pale grey paper, in soft tints of the speaker
// picture's own colours (violet, pink, warm yellow, mint and blue). The
// graphics chip draws it.
// It draws only while it can be seen, at most 30 times a second (the flow is
// slow, so more would only cost battery), at a reduced size the eye can't
// tell apart for soft light, and stands still under Reduce Motion. Every
// screen's copy shares one clock, so the colour carries on from screen to
// screen instead of starting again.

const VERT = 'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }';

const FRAG = `
precision highp float;
uniform vec2 uRes;     // canvas pixels
uniform float uTime;   // seconds
uniform vec2 uOrigin;  // the speaker, canvas pixels, y up
uniform float uScale;  // canvas pixels per CSS pixel

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
// The grid repeats every 289 cells, far wider than any screen: the numbers fed
// to hash() stay small, so the colour keeps its fine detail after hours of
// flowing instead of breaking into blocks as the time grows.
float cell(vec2 i) { return hash(mod(i, 289.0)); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(cell(i), cell(i + vec2(1.0, 0.0)), u.x), mix(cell(i + vec2(0.0, 1.0)), cell(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float s = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 5; i++) { s += a * noise(p); p = m * p; a *= 0.5; }
  return s;
}
// The speaker's colours, round a loop.
vec3 holo(float t) {
  t = fract(t) * 5.0;
  vec3 c0 = vec3(0.45, 0.22, 1.00);  // violet
  vec3 c1 = vec3(1.00, 0.25, 0.62);  // pink
  vec3 c2 = vec3(1.00, 0.80, 0.30);  // warm yellow
  vec3 c3 = vec3(0.30, 0.95, 0.80);  // mint
  vec3 c4 = vec3(0.18, 0.45, 1.00);  // blue
  if (t < 1.0) return mix(c0, c1, smoothstep(0.0, 1.0, t));
  if (t < 2.0) return mix(c1, c2, smoothstep(1.0, 2.0, t));
  if (t < 3.0) return mix(c2, c3, smoothstep(2.0, 3.0, t));
  if (t < 4.0) return mix(c3, c4, smoothstep(3.0, 4.0, t));
  return mix(c4, c0, smoothstep(4.0, 5.0, t));
}

void main() {
  vec2 frag = gl_FragCoord.xy;
  float dOrb = length((frag - uOrigin) / uScale); // CSS pixels from the speaker
  float yTop = 1.0 - frag.y / uRes.y;             // 0 at the top, 1 at the foot
  // Noise bent by noise bent by noise, coloured by how far it bent.
  vec2 uv = frag / uScale / 330.0;
  float t = uTime * 0.07;
  vec2 q = vec2(fbm(uv + vec2(0.0, t)), fbm(uv + vec2(5.2, 1.3) - t));
  vec2 r = vec2(fbm(uv + 3.0 * q + vec2(1.7, 9.2) + 0.6 * t), fbm(uv + 3.0 * q + vec2(8.3, 2.8) - 0.4 * t));
  float f = fbm(uv + 3.0 * r);
  float crest = smoothstep(0.34, 0.74, f);
  // the deep folds are mint, blue and violet, the crests pink, warm and then
  // white, so a dim fold never turns a muddy olive
  float hue = 0.6 + crest * 0.72 + (q.x - 0.5) * 0.8 + (r.y - 0.5) * 0.4 + sin(t * 2.0) * 0.06;
  vec3 tint = holo(hue);
  // and the dim folds lean violet, so no dim yellow ever reads as olive or brown
  tint = mix(mix(tint, vec3(0.32, 0.26, 1.0), 0.55), tint, smoothstep(0.3, 0.75, crest));
  // how much colour lies on the paper: most on the crests, none in the folds
  float ink = clamp(0.06 + 1.25 * pow(crest, 1.4), 0.0, 1.0);
  ink *= mix(1.0, 0.1, smoothstep(0.44, 0.8, yTop));              // calmer under the words
  ink *= mix(0.25, 1.0, smoothstep(70.0, 210.0, dOrb));           // calm behind the speaker
  vec3 col = mix(vec3(0.949, 0.949, 0.957), tint, ink * 0.8);     // on the page's grey (#F2F2F4)
  col = mix(col, vec3(1.0), pow(smoothstep(0.62, 0.82, f), 3.0) * 0.45); // white sheen on the folds
  col += (hash(frag + fract(uTime) * 91.7) - 0.5) / 128.0;        // a little grain, so it never bands
  gl_FragColor = vec4(col, 1.0);
}`;

const T0 = performance.now();

/**
 * @param {HTMLCanvasElement} canvas  fills its box; sized here
 * @param {{ origin?: () => {x: number, y: number}, fps?: number, quality?: number, paused?: () => boolean }} opts
 *   origin: the speaker's centre in CSS pixels of the viewport, asked every frame
 *   fps: frames a second at most
 *   quality: canvas pixels per screen pixel (screens over 2x count as 2x)
 *   paused: true while something else covers the whole canvas
 */
export function createFlow(canvas, { origin, fps = 30, quality = 0.5, paused } = {}) {
  const frameMs = 1000 / fps;
  const gl = canvas.getContext('webgl', { antialias: false, alpha: false, depth: false, powerPreference: 'low-power' });
  if (!gl) return; // the page's grey shows instead
  let u = null;

  function init() {
    u = null;
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { console.warn(gl.getShaderInfoLog(sh)); return; }
      gl.attachShader(prog, sh);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { console.warn(gl.getProgramInfoLog(prog)); return; }
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); // one triangle over the screen
    const at = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
    u = Object.fromEntries(['uRes', 'uTime', 'uOrigin', 'uScale'].map((n) => [n, gl.getUniformLocation(prog, n)]));
    gl.viewport(0, 0, canvas.width, canvas.height);
  }

  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  let scale = 1;
  let raf = 0;
  let last = 0;
  let shown = null; // the time last drawn
  let seen = false;

  function size() {
    scale = Math.min(window.devicePixelRatio || 1, 2) * quality;
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale));
    gl.viewport(0, 0, canvas.width, canvas.height);
    draw(performance.now());
  }

  function draw(now) {
    if (!u) return;
    // window.__flowClock: tests and recordings set the time themselves
    const t = window.__flowClock ? window.__flowClock() : still.matches ? 14 : 14 + (now - T0) / 1000;
    shown = t;
    const o = origin ? origin() : { x: canvas.clientWidth / 2, y: canvas.clientHeight * 0.35 };
    gl.uniform2f(u.uRes, canvas.width, canvas.height);
    gl.uniform1f(u.uTime, t);
    gl.uniform1f(u.uScale, scale);
    gl.uniform2f(u.uOrigin, o.x * scale, canvas.height - o.y * scale);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  const moving = () => !still.matches || !!window.__flowClock;
  function frame(now) {
    raf = 0;
    if (!seen || !moving()) return;
    const clock = window.__flowClock;
    if (paused?.()) {
      // covered: wait, without drawing
    } else if (clock ? clock() !== shown : now - last >= frameMs - 2) {
      // a set clock draws only when its time changes
      last = now;
      draw(now);
    }
    raf = requestAnimationFrame(frame);
  }
  function wake() {
    if (!seen || raf) return;
    if (moving()) raf = requestAnimationFrame(frame);
    else draw(performance.now());
  }

  // iOS can take the graphics away while the app is in the background.
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => { init(); draw(performance.now()); });

  init();
  // Draw once now, small: the graphics chip builds its program on the first
  // draw, and that is better done while the app opens than as a screen appears.
  draw(performance.now());
  // Hidden (another screen, or display: none) → no drawing at all.
  new IntersectionObserver(([e]) => { seen = e.isIntersecting; wake(); }).observe(canvas);
  new ResizeObserver(size).observe(canvas);
  still.addEventListener('change', () => { draw(performance.now()); wake(); });
}
