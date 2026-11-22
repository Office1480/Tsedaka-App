// Serveur Tsédaka : sert l'application + API de synchronisation, base SQLite (node:sqlite, aucune dépendance).
//   APP_PASSWORD (obligatoire)  mot de passe de connexion
//   PORT (8080) · DATA_DIR (/data) · BACKUP_KEEP (30) · SESSION_DAYS (180)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = +(process.env.PORT || 8080);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = +(process.env.BACKUP_KEEP || 30);
const SESSION_DAYS = +(process.env.SESSION_DAYS || 180);
const PASSWORD = process.env.APP_PASSWORD || '';
const HISTORY_KEEP = 500;

if (PASSWORD.length < 8) {
  console.error('APP_PASSWORD manquant ou trop court (8 caractères minimum). Renseignez-le dans le fichier .env.');
  process.exit(1);
}
fs.mkdirSync(BACKUP_DIR, { recursive: true });

// ---------- Base de données ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'tsedaka.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS beneficiaries (
    id TEXT PRIMARY KEY, pos INTEGER, name TEXT NOT NULL, type TEXT, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS donations (
    id TEXT PRIMARY KEY, pos INTEGER, date TEXT, amount REAL, beneficiary_id TEXT, beneficiary_name TEXT,
    payment TEXT, sif46 TEXT, maaser_excluded REAL NOT NULL DEFAULT 0, remark TEXT, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS incomes (
    id TEXT PRIMARY KEY, pos INTEGER, date TEXT, amount REAL, remark TEXT, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pledges (
    id TEXT PRIMARY KEY, pos INTEGER, date TEXT, amount REAL, beneficiary_id TEXT, beneficiary_name TEXT,
    motif TEXT, no_maaser INTEGER NOT NULL DEFAULT 0, paid_donation_id TEXT, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY, type TEXT, size INTEGER, data BLOB NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS history (
    rev INTEGER PRIMARY KEY, saved_at TEXT NOT NULL, device TEXT, state TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS donations_date ON donations(date);
  CREATE INDEX IF NOT EXISTS donations_benef ON donations(beneficiary_id);
`);

const getMeta = (k, def = null) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value ?? def;
const setMeta = (k, v) => db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

if (!getMeta('secret')) setMeta('secret', crypto.randomBytes(32).toString('hex'));
// La clé de session dépend du mot de passe : le changer déconnecte tous les appareils.
const SESSION_KEY = crypto.createHash('sha256').update(getMeta('secret') + '\0' + PASSWORD).digest();

const COLS = {
  beneficiaries: (x) => ({ name: String(x.name ?? ''), type: x.type ?? null }),
  donations: (x) => ({
    date: x.date ?? null, amount: +x.amount || 0, beneficiary_id: x.beneficiaryId ?? null, beneficiary_name: x.beneficiaryName ?? null,
    payment: x.payment ?? null, sif46: x.sif46 ?? null, maaser_excluded: +(x.maaserExcl?.amount) || 0, remark: x.remark ?? null,
  }),
  incomes: (x) => ({ date: x.date ?? null, amount: +x.amount || 0, remark: x.remark ?? null }),
  pledges: (x) => ({
    date: x.date ?? null, amount: +x.amount || 0, beneficiary_id: x.beneficiaryId ?? null, beneficiary_name: x.beneficiaryName ?? null,
    motif: x.motif ?? null, no_maaser: x.noMaaser ? 1 : 0, paid_donation_id: x.paidDonationId ?? null,
  }),
};
const OBJECTS = ['settings', 'tzedaka'];

function readState() {
  const state = JSON.parse(getMeta('extra', '{}'));
  for (const k of OBJECTS) { const v = getMeta(k); if (v) state[k] = JSON.parse(v); }
  for (const t of Object.keys(COLS)) state[t] = db.prepare(`SELECT data FROM ${t} ORDER BY pos`).all().map((r) => JSON.parse(r.data));
  return state;
}

const rev = () => +getMeta('rev', 0);

function writeState(state, device) {
  const next = rev() + 1;
  db.exec('BEGIN IMMEDIATE');
  try {
    const extra = {};
    for (const [k, v] of Object.entries(state)) if (!COLS[k] && !OBJECTS.includes(k)) extra[k] = v;
    setMeta('extra', JSON.stringify(extra));
    for (const k of OBJECTS) setMeta(k, JSON.stringify(state[k] ?? {}));
    for (const [t, cols] of Object.entries(COLS)) {
      db.exec(`DELETE FROM ${t}`);
      const items = Array.isArray(state[t]) ? state[t] : [];
      if (!items.length) continue;
      const names = ['id', 'pos', ...Object.keys(cols({})), 'data'];
      const ins = db.prepare(`INSERT OR REPLACE INTO ${t} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
      items.forEach((x, i) => {
        if (!x || x.id == null) return;
        ins.run(String(x.id), i, ...Object.values(cols(x)), JSON.stringify(x));
      });
    }
    setMeta('rev', next);
    setMeta('updated_at', new Date().toISOString());
    db.prepare('INSERT INTO history (rev, saved_at, device, state) VALUES (?, ?, ?, ?)').run(next, new Date().toISOString(), device, JSON.stringify(state));
    db.prepare('DELETE FROM history WHERE rev <= ?').run(next - HISTORY_KEEP);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return next;
}

// ---------- Sauvegardes quotidiennes (copie complète de la base) ----------
function backup() {
  const file = path.join(BACKUP_DIR, `tsedaka-${new Date().toISOString().slice(0, 10)}.db`);
  try {
    fs.rmSync(file, { force: true });
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const all = fs.readdirSync(BACKUP_DIR).filter((f) => /^tsedaka-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    for (const f of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
    console.log(`Sauvegarde : ${path.basename(file)}`);
  } catch (e) {
    console.error('Sauvegarde impossible :', e.message);
  }
}
backup();
setInterval(backup, 6 * 3600e3).unref(); // toutes les 6 h (le fichier du jour est remplacé)

// ---------- Sessions ----------
const sign = (v) => crypto.createHmac('sha256', SESSION_KEY).update(v).digest('base64url');
const makeToken = () => { const exp = String(Date.now() + SESSION_DAYS * 864e5); return `${exp}.${sign(exp)}`; };
function validToken(t) {
  const [exp, sig] = String(t || '').split('.');
  if (!exp || !sig || +exp < Date.now()) return false;
  const a = Buffer.from(sig), b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const isHttps = (req) => req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const COOKIE = 'tsedaka_sid';
const sessionCookie = (req, token, maxAge) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

const pwHash = (s) => crypto.createHash('sha256').update(String(s)).digest();
const attempts = new Map(); // ip -> { n, until }
// Derrière un proxy (Caddy), la vraie adresse est la dernière de X-Forwarded-For.
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress;
let globalFails = { n: 0, until: 0 }; // limite globale, au cas où l'adresse serait falsifiée

// ---------- HTTP ----------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
};
const PUBLIC = /^\/(index\.html|sw\.js|manifest\.webmanifest|(css|js|icons)\/[\w.-]+)$/;

const send = (res, code, body, headers = {}) => {
  const isObj = body !== undefined && !Buffer.isBuffer(body) && !(body instanceof Uint8Array) && typeof body !== 'string';
  res.writeHead(code, { 'Cache-Control': 'no-store', ...(isObj ? { 'Content-Type': 'application/json; charset=utf-8' } : {}), ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
};

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Trop volumineux'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const readJSON = async (req, limit = 20e6) => {
  try { return JSON.parse((await readBody(req, limit)).toString('utf8')); } catch (e) { throw e.status ? e : Object.assign(new Error('JSON invalide'), { status: 400 }); }
};

async function api(req, res, p) {
  const m = req.method;
  if (p === '/api/health') return send(res, 200, { ok: true });

  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req);
    const a = attempts.get(ip);
    if ((a && a.n >= 8 && a.until > Date.now()) || (globalFails.n >= 40 && globalFails.until > Date.now())) {
      return send(res, 429, { error: 'Trop de tentatives. Réessayez dans quelques minutes.' });
    }
    const { password } = await readJSON(req, 10e3);
    if (crypto.timingSafeEqual(pwHash(password), pwHash(PASSWORD))) {
      attempts.delete(ip);
      return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, makeToken(), SESSION_DAYS * 86400) });
    }
    const n = (a && a.until > Date.now() ? a.n : 0) + 1;
    attempts.set(ip, { n, until: Date.now() + 15 * 60e3 });
    globalFails = { n: (globalFails.until > Date.now() ? globalFails.n : 0) + 1, until: Date.now() + 15 * 60e3 };
    await new Promise((r) => setTimeout(r, 600));
    return send(res, 401, { error: 'Mot de passe incorrect' });
  }
  if (p === '/api/logout' && m === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });

  if (!validToken(cookies(req)[COOKIE])) return send(res, 401, { error: 'Connexion requise' });
  // Protection CSRF : les écritures doivent venir de l'app elle-même.
  if (m !== 'GET' && req.headers['x-tsedaka'] !== '1') return send(res, 403, { error: 'Requête refusée' });

  if (p === '/api/me') return send(res, 200, { ok: true, rev: rev(), updatedAt: getMeta('updated_at') });

  if (p === '/api/state') {
    if (m === 'GET') return send(res, 200, { rev: rev(), state: readState() });
    if (m === 'PUT') {
      const { baseRev, state } = await readJSON(req);
      if (!state || typeof state !== 'object' || !Array.isArray(state.donations)) return send(res, 400, { error: 'État invalide' });
      if (+baseRev !== rev()) return send(res, 409, { rev: rev(), state: readState() });
      const next = writeState(state, String(req.headers['user-agent'] || '').slice(0, 160));
      return send(res, 200, { rev: next });
    }
  }

  if (p === '/api/files' && m === 'GET') return send(res, 200, db.prepare('SELECT id FROM files').all().map((r) => r.id));
  const fm = p.match(/^\/api\/files\/([\w.-]{1,100})$/);
  if (fm) {
    const id = fm[1];
    if (m === 'GET') {
      const f = db.prepare('SELECT type, data FROM files WHERE id = ?').get(id);
      return f ? send(res, 200, Buffer.from(f.data), { 'Content-Type': f.type || 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable' }) : send(res, 404, { error: 'Introuvable' });
    }
    if (m === 'PUT') {
      const data = await readBody(req, 30e6);
      db.prepare('INSERT OR REPLACE INTO files (id, type, size, data, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100), data.length, data, new Date().toISOString());
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { db.prepare('DELETE FROM files WHERE id = ?').run(id); return send(res, 200, { ok: true }); }
  }

  if (p === '/api/history' && m === 'GET') {
    return send(res, 200, db.prepare('SELECT rev, saved_at, device, length(state) AS size FROM history ORDER BY rev DESC LIMIT 100').all());
  }
  const hm = p.match(/^\/api\/history\/(\d+)$/);
  if (hm && m === 'GET') {
    const h = db.prepare('SELECT rev, saved_at, state FROM history WHERE rev = ?').get(+hm[1]);
    return h ? send(res, 200, { rev: h.rev, savedAt: h.saved_at, state: JSON.parse(h.state) }) : send(res, 404, { error: 'Introuvable' });
  }

  if (p === '/api/backup.db' && m === 'GET') {
    const tmp = path.join(DATA_DIR, `export-${process.pid}-${Date.now()}.db`);
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const buf = fs.readFileSync(tmp);
    fs.rmSync(tmp, { force: true });
    return send(res, 200, buf, {
      'Content-Type': 'application/vnd.sqlite3',
      'Content-Disposition': `attachment; filename="tsedaka-${new Date().toISOString().slice(0, 10)}.db"`,
    });
  }

  return send(res, 404, { error: 'Introuvable' });
}

function serveStatic(req, res, p) {
  if (p === '/') p = '/index.html';
  if (!PUBLIC.test(p)) return send(res, 404, 'Not found');
  fs.readFile(path.join(ROOT, p), (err, data) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, data, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  });
}

http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(res, 400, 'Bad request'); }
  try {
    if (p.startsWith('/api/')) await api(req, res, p);
    else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, p);
    else send(res, 405, 'Method not allowed');
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Erreur serveur' });
  }
}).listen(PORT, () => console.log(`Tsédaka : http://localhost:${PORT} · base ${path.join(DATA_DIR, 'tsedaka.db')} · révision ${rev()}`));

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { db.close(); } catch {} process.exit(0); });
