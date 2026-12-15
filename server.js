// Joint Speaker — sync server for a computer or an online host.
// Serves the web app and carries the connections; the party logic itself
// (rooms, the shared clock, the live relay, Auto-sync) is hub.cjs, which the
// iPhone app runs too.
//
// A party can also be a receiver (receiver.js), when this computer has
// librespot: a music app plays into the server and every phone plays it together.

import http from 'node:http';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import hubModule from './hub.cjs';
import { Receiver, findLibrespot } from './receiver.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3000;
const MB = 1024 * 1024;
const LIBRESPOT = findLibrespot();
const RECEIVER_CACHE = path.join(os.homedir(), '.joint-speaker', 'receiver'); // the music service sign-in
// Behind a hosting provider's proxy (Render, Railway, Fly…) the visitor's
// address arrives in X-Forwarded-For instead of on the socket.
const TRUST_PROXY = !!(process.env.TRUST_PROXY || process.env.RENDER || process.env.FLY_APP_NAME || process.env.RAILWAY_ENVIRONMENT);

// Limits that keep one busy party (or one bad actor) from sinking a shared
// server; only the ones set in the environment override the hub's defaults.
const limits = {};
for (const [key, name, scale] of [
  ['maxUploadBytes', 'MAX_UPLOAD_MB', MB],
  ['maxTotalUploadBytes', 'MAX_TOTAL_UPLOAD_MB', MB],
  ['maxRooms', 'MAX_ROOMS', 1],
  ['maxRoomSpeakers', 'MAX_ROOM_SPEAKERS', 1],
  ['roomsPerIpPerHour', 'ROOMS_PER_IP_PER_HOUR', 1],
  ['maxReceivers', 'MAX_RECEIVERS', 1],
]) {
  if (Number(process.env[name])) limits[key] = Number(process.env[name]) * scale;
}

/**
 * A fingerprint of the web app's files. A phone whose open page came from
 * other files (before a restart with new code) reloads when it reconnects.
 */
function webBuild() {
  const hash = crypto.createHash('sha256');
  for (const name of fs.readdirSync(PUBLIC_DIR).sort()) {
    const file = path.join(PUBLIC_DIR, name);
    if (name.startsWith('.') || !fs.statSync(file).isFile()) continue;
    hash.update(name).update(fs.readFileSync(file));
  }
  return hash.digest('hex').slice(0, 12);
}

const hub = hubModule.createHub({
  /** Server clock: milliseconds, sub-ms precision. Every device syncs to this. */
  now: () => performance.timeOrigin + performance.now(),
  randomInt: (n) => crypto.randomInt(n),
  randomHex: (bytes) => crypto.randomBytes(bytes).toString('hex'),
  uuid: () => crypto.randomUUID(),
  log: (...args) => console.log(...args),
  timingLog: !!process.env.TIMING_LOG,
  receiver: LIBRESPOT
    ? { create: (o) => new Receiver({ bin: LIBRESPOT, cacheDir: RECEIVER_CACHE, ...o }) }
    : null,
  limits,
  build: webBuild(),
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
};

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}

// --------------------------------------------------------------------- HTTP

// Network interfaces that only exist inside this computer or tunnel somewhere
// else: VPNs, Docker, virtual machines, AirDrop. A phone on the Wi-Fi can't
// reach these addresses.
const VIRTUAL_IFACE = /^(utun|ppp|ipsec|tun|tap|wg|zt|tailscale|docker|br-|veth|virbr|vnic|vmnet|vboxnet|vethernet|awdl|llw|anpi|bridge)/i;
const PRIVATE_ADDR = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** 0 = a real network a phone can be on, 1 = unsure, 2 = a VPN, Docker, a VM. */
function rankInterface(name, address) {
  if (VIRTUAL_IFACE.test(name)) return 2;
  return PRIVATE_ADDR.test(address) ? 0 : 1;
}

/**
 * This computer's addresses, best first. A computer often has several at once
 * (Wi-Fi, a VPN, Docker...), and the invite uses the first, so the Wi-Fi or
 * Ethernet one has to come before the rest.
 */
function lanAddresses() {
  const found = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      found.push({ name, url: `http://${a.address}:${PORT}`, rank: rankInterface(name, a.address) });
    }
  }
  return found.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function handleUpload(req, res, url) {
  const code = url.searchParams.get('room');
  const declared = Number(req.headers['content-length']) || 0;
  const check = hub.uploadBudget(code, req.headers['x-host-key'], declared);
  if (check.status !== 200) {
    req.resume();
    return json(res, check.status, { error: check.error });
  }
  const chunks = [];
  let size = 0;
  let over = false;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > check.budget) {
      over = true;
      break;
    }
    chunks.push(chunk);
  }
  if (over && size > hub.limits.maxUploadBytes) return json(res, check.tooBig.status, { error: check.tooBig.error });
  if (over) return json(res, check.busy.status, { error: check.busy.error });
  if (!size) return json(res, 400, { error: 'That file is empty' });

  const id = hub.setTrack(code, {
    name: url.searchParams.get('name'),
    type: req.headers['content-type'],
    data: Buffer.concat(chunks),
  });
  json(res, 200, { id });
}

async function serveStatic(res, pathname) {
  // A party's short link (/WUUH) opens the page, which reads the code from it.
  const rel = pathname === '/' || /^\/[A-Za-z]{4}$/.test(pathname) ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  try {
    if (req.method === 'POST' && p === '/api/upload') return await handleUpload(req, res, url);
    if (p === '/api/info') {
      const found = lanAddresses();
      // `lan` is every address, best first (the iPhone app answers with just
      // this); `lanDetail` adds each one's network name.
      return json(res, 200, {
        lan: found.map((f) => f.url),
        lanDetail: found.map(({ url, name }) => ({ url, name })),
        port: PORT,
      });
    }
    if (p === '/healthz') return json(res, 200, { ok: true, rooms: hub.rooms.size });
    // What every party is doing, for finding sync problems. Off unless asked for.
    if (p === '/debug' && process.env.DEBUG_PAGE) return json(res, 200, { hub: hub.debug() });
    if (p === '/qr.svg') {
      const text = String(url.searchParams.get('text') || '').slice(0, 300);
      const svg = await QRCode.toString(text, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#0E0B2B', light: '#00000000' },
      });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      return res.end(svg);
    }
    const trackMatch = p.match(/^\/track\/([A-Z]{4})\/([a-f0-9]+)$/);
    if (trackMatch) {
      const room = hub.rooms.get(trackMatch[1]);
      const track = room && room.track;
      if (!track || track.id !== trackMatch[2]) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': track.type,
        'Content-Length': track.data.length,
        'Cache-Control': 'private, max-age=3600',
      });
      return res.end(track.data);
    }
    if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(res, p);
    res.writeHead(405);
    res.end();
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

// A live packet is ~8 KB (2048 stereo frames); nothing legitimate is bigger than this.
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

wss.on('connection', (ws, req) => {
  hub.connect(ws, clientIp(req));
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (data, isBinary) => hub.message(ws, data, isBinary));
  ws.on('close', () => hub.disconnect(ws));
  ws.on('error', () => {});
});

// Drop dead sockets and forget rooms nobody has used for a while.
setInterval(() => hub.sweep(), 15000);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use — Joint Speaker (or another app) is probably already running.`);
    console.error(`  Open http://localhost:${PORT}, or stop the other one first.`);
    console.error(`  To use a different port:  PORT=3001 npm start\n`);
    process.exit(1);
  }
  throw err;
});
wss.on('error', () => {}); // listen errors are reported once, above

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  Joint Speaker is running.\n');
  console.log(`  On this computer:   http://localhost:${PORT}`);
  lanAddresses().forEach((f, i) => console.log(`  On phones (Wi-Fi):  ${f.url}  (${f.name}${i ? '' : ', used for the QR code'})`));
  console.log('\n  Phones must be on the same Wi-Fi as this computer.\n');
  if (LIBRESPOT) console.log('  Receiver: on (librespot found)\n');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    hub.shutdown();
    process.exit(0);
  });
}
