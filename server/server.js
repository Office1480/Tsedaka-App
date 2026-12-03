// Serveur Tsédaka : site web + API, comptes utilisateurs, base SQLite (node:sqlite, aucune dépendance).
//   PORT (8080) · DATA_DIR (/data) · BACKUP_KEEP (30) · SESSION_DAYS (180)
//   SIGNUP : « first » (défaut : seul le premier compte peut s'inscrire, puis l'admin ouvre/ferme) ou « open »
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = +(process.env.PORT || 8080);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = +(process.env.BACKUP_KEEP || 30);
const SESSION_DAYS = +(process.env.SESSION_DAYS || 180);
const SIGNUP = process.env.SIGNUP || 'first';
const HISTORY_KEEP = 300;
const scrypt = promisify(crypto.scrypt);

fs.mkdirSync(BACKUP_DIR, { recursive: true });

// ---------- Base de données ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'tsedaka.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');

// Ancien schéma (un seul utilisateur, avant les comptes) : on le met de côté, il sera repris par le premier compte.
const hasCol = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((r) => r.name === c);
const hasTable = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
for (const t of ['beneficiaries', 'donations', 'incomes', 'pledges', 'files', 'history']) {
  if (hasTable(t) && !hasCol(t, 'user_id')) db.exec(`ALTER TABLE ${t} RENAME TO legacy_${t}`);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL DEFAULT '',
    pw_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_login TEXT);
  CREATE TABLE IF NOT EXISTS user_meta (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (user_id, key));
  CREATE TABLE IF NOT EXISTS beneficiaries (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, pos INTEGER,
    name TEXT NOT NULL, type TEXT, data TEXT NOT NULL, PRIMARY KEY (user_id, id));
  CREATE TABLE IF NOT EXISTS donations (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, pos INTEGER,
    date TEXT, amount REAL, beneficiary_id TEXT, beneficiary_name TEXT, payment TEXT, sif46 TEXT,
    maaser_excluded REAL NOT NULL DEFAULT 0, remark TEXT, data TEXT NOT NULL, PRIMARY KEY (user_id, id));
  CREATE TABLE IF NOT EXISTS incomes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, pos INTEGER,
    date TEXT, amount REAL, remark TEXT, data TEXT NOT NULL, PRIMARY KEY (user_id, id));
  CREATE TABLE IF NOT EXISTS pledges (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, pos INTEGER,
    date TEXT, amount REAL, beneficiary_id TEXT, beneficiary_name TEXT, motif TEXT,
    no_maaser INTEGER NOT NULL DEFAULT 0, paid_donation_id TEXT, data TEXT NOT NULL, PRIMARY KEY (user_id, id));
  CREATE TABLE IF NOT EXISTS files (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL,
    type TEXT, size INTEGER, data BLOB NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (user_id, id));
  CREATE TABLE IF NOT EXISTS history (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, rev INTEGER NOT NULL,
    saved_at TEXT NOT NULL, device TEXT, state TEXT NOT NULL, PRIMARY KEY (user_id, rev));
  CREATE INDEX IF NOT EXISTS donations_date ON donations(user_id, date);
`);

const getMeta = (k, def = null) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value ?? def;
const setMeta = (k, v) => db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
const getUM = (u, k, def = null) => db.prepare('SELECT value FROM user_meta WHERE user_id = ? AND key = ?').get(u, k)?.value ?? def;
const setUM = (u, k, v) => db.prepare('INSERT INTO user_meta(user_id, key, value) VALUES (?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value').run(u, k, String(v));

if (!getMeta('secret')) setMeta('secret', crypto.randomBytes(32).toString('hex'));
const SECRET = getMeta('secret');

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

function readState(u) {
  const state = JSON.parse(getUM(u, 'extra', '{}'));
  for (const k of OBJECTS) { const v = getUM(u, k); if (v) state[k] = JSON.parse(v); }
  for (const t of Object.keys(COLS)) state[t] = db.prepare(`SELECT data FROM ${t} WHERE user_id = ? ORDER BY pos`).all(u).map((r) => JSON.parse(r.data));
  return state;
}
const rev = (u) => +getUM(u, 'rev', 0);

function writeState(u, state, device) {
  const next = rev(u) + 1;
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const extra = {};
    for (const [k, v] of Object.entries(state)) if (!COLS[k] && !OBJECTS.includes(k)) extra[k] = v;
    setUM(u, 'extra', JSON.stringify(extra));
    for (const k of OBJECTS) setUM(u, k, JSON.stringify(state[k] ?? {}));
    for (const [t, cols] of Object.entries(COLS)) {
      db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(u);
      const items = Array.isArray(state[t]) ? state[t] : [];
      if (!items.length) continue;
      const names = ['user_id', 'id', 'pos', ...Object.keys(cols({})), 'data'];
      const ins = db.prepare(`INSERT OR REPLACE INTO ${t} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
      items.forEach((x, i) => { if (x && x.id != null) ins.run(u, String(x.id), i, ...Object.values(cols(x)), JSON.stringify(x)); });
    }
    setUM(u, 'rev', next);
    setUM(u, 'updated_at', now);
    db.prepare('INSERT INTO history (user_id, rev, saved_at, device, state) VALUES (?, ?, ?, ?, ?)').run(u, next, now, device, JSON.stringify(state));
    db.prepare('DELETE FROM history WHERE user_id = ? AND rev <= ?').run(u, next - HISTORY_KEEP);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return next;
}

// Reprise des données de l'ancienne version (un seul utilisateur) par le premier compte créé.
function claimLegacy(u) {
  if (!hasTable('legacy_donations')) return;
  try {
    const st = {};
    for (const k of OBJECTS) { const v = db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value; if (v) st[k] = JSON.parse(v); }
    for (const t of Object.keys(COLS)) st[t] = hasTable(`legacy_${t}`) ? db.prepare(`SELECT data FROM legacy_${t} ORDER BY pos`).all().map((r) => JSON.parse(r.data)) : [];
    if (st.donations.length || st.incomes.length || st.pledges.length) writeState(u, st, 'reprise ancienne version');
    if (hasTable('legacy_files')) {
      db.prepare('INSERT OR IGNORE INTO files (user_id, id, type, size, data, created_at) SELECT ?, id, type, size, data, created_at FROM legacy_files').run(u);
    }
    for (const t of ['beneficiaries', 'donations', 'incomes', 'pledges', 'files', 'history']) db.exec(`DROP TABLE IF EXISTS legacy_${t}`);
    console.log(`Anciennes données reprises par le compte ${u}`);
  } catch (e) {
    console.error('Reprise des anciennes données impossible :', e.message);
  }
}

// ---------- Sauvegardes (copie complète de la base) ----------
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
setInterval(backup, 6 * 3600e3).unref();

// ---------- Comptes & sessions ----------
async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(String(pw).normalize('NFC'), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
async function checkPw(pw, stored) {
  const [, salt, hash] = String(stored || 'scrypt$AAAA$AAAA').split('$');
  const h = await scrypt(String(pw).normalize('NFC'), Buffer.from(salt, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const ref = Buffer.from(hash, 'base64');
  return ref.length === h.length && crypto.timingSafeEqual(ref, h);
}
const DUMMY_HASH = await hashPw(crypto.randomBytes(8).toString('hex'));

// Le jeton dépend du hachage du mot de passe : en changer déconnecte les autres appareils.
const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const pwTag = (user) => crypto.createHash('sha256').update(user.pw_hash).digest('base64url').slice(0, 10);
const makeToken = (user) => { const body = `${user.id}.${Date.now() + SESSION_DAYS * 864e5}.${pwTag(user)}`; return `${body}.${sign(body)}`; };
function userFromToken(t) {
  const parts = String(t || '').split('.');
  if (parts.length !== 4) return null;
  const [id, exp, tag, sig] = parts;
  const body = `${id}.${exp}.${tag}`;
  const a = Buffer.from(sig), b = Buffer.from(sign(body));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || +exp < Date.now()) return null;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(+id);
  return user && pwTag(user) === tag ? user : null;
}

const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const isHttps = (req) => req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const COOKIE = 'tsedaka_sid';
const sessionCookie = (req, token, maxAge) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
const signupOpen = () => userCount() === 0 || SIGNUP === 'open' || getMeta('signup_open') === '1';
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, isAdmin: !!u.is_admin });

// Limitation des tentatives (par adresse + globale).
const attempts = new Map();
let globalFails = { n: 0, until: 0 };
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress;
function limited(req) {
  const a = attempts.get(clientIp(req));
  return (a && a.n >= 8 && a.until > Date.now()) || (globalFails.n >= 60 && globalFails.until > Date.now());
}
function fail(req) {
  const ip = clientIp(req), a = attempts.get(ip), now = Date.now();
  attempts.set(ip, { n: (a && a.until > now ? a.n : 0) + 1, until: now + 15 * 60e3 });
  globalFails = { n: (globalFails.until > now ? globalFails.n : 0) + 1, until: now + 15 * 60e3 };
}
setInterval(() => { const now = Date.now(); for (const [k, v] of attempts) if (v.until < now) attempts.delete(k); }, 600e3).unref();

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const err = (status, message) => Object.assign(new Error(message), { status });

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
      if (size > limit) { reject(err(413, 'Trop volumineux')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const readJSON = async (req, limit = 20e6) => {
  try { return JSON.parse((await readBody(req, limit)).toString('utf8')) || {}; } catch (e) { throw e.status ? e : err(400, 'Requête invalide'); }
};

async function api(req, res, p) {
  const m = req.method;
  if (p === '/api/health') return send(res, 200, { ok: true });
  // Protection CSRF : toutes les écritures doivent venir de l'app elle-même.
  if (m !== 'GET' && req.headers['x-tsedaka'] !== '1') return send(res, 403, { error: 'Requête refusée' });

  if (p === '/api/auth-config' && m === 'GET') return send(res, 200, { signupOpen: signupOpen(), firstUser: userCount() === 0 });

  if (p === '/api/signup' && m === 'POST') {
    if (limited(req)) throw err(429, 'Trop de tentatives. Réessayez dans quelques minutes.');
    if (!signupOpen()) throw err(403, 'Les inscriptions sont fermées. Demandez une invitation à l’administrateur.');
    const { email, password, name } = await readJSON(req, 10e3);
    const em = String(email || '').trim().toLowerCase();
    if (!EMAIL.test(em) || em.length > 200) throw err(400, 'Adresse e-mail invalide');
    if (String(password || '').length < 8) throw err(400, 'Le mot de passe doit faire au moins 8 caractères');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(em)) { fail(req); throw err(409, 'Un compte existe déjà avec cette adresse'); }
    const first = userCount() === 0;
    const hash = await hashPw(password);
    const now = new Date().toISOString();
    const { lastInsertRowid } = db.prepare('INSERT INTO users (email, name, pw_hash, is_admin, created_at, last_login) VALUES (?, ?, ?, ?, ?, ?)')
      .run(em, String(name || '').trim().slice(0, 80), hash, first ? 1 : 0, now, now);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(lastInsertRowid));
    if (first) claimLegacy(user.id);
    return send(res, 200, { ok: true, user: publicUser(user) }, { 'Set-Cookie': sessionCookie(req, makeToken(user), SESSION_DAYS * 86400) });
  }

  if (p === '/api/login' && m === 'POST') {
    if (limited(req)) throw err(429, 'Trop de tentatives. Réessayez dans quelques minutes.');
    const { email, password } = await readJSON(req, 10e3);
    if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) throw err(404, 'Aucun compte n’existe encore sur ce site : créez le vôtre avec « Créer un compte ».');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase());
    const ok = await checkPw(password, user?.pw_hash || DUMMY_HASH);
    if (!user || !ok) { fail(req); throw err(401, 'E-mail ou mot de passe incorrect'); }
    attempts.delete(clientIp(req));
    db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(new Date().toISOString(), user.id);
    return send(res, 200, { ok: true, user: publicUser(user) }, { 'Set-Cookie': sessionCookie(req, makeToken(user), SESSION_DAYS * 86400) });
  }
  if (p === '/api/logout' && m === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });

  const user = userFromToken(cookies(req)[COOKIE]);
  if (!user) return send(res, 401, { error: 'Connexion requise' });
  const u = user.id;

  if (p === '/api/me' && m === 'GET') {
    return send(res, 200, { user: publicUser(user), rev: rev(u), updatedAt: getUM(u, 'updated_at'), signupOpen: signupOpen() });
  }

  if (p === '/api/password' && m === 'POST') {
    const { current, next } = await readJSON(req, 10e3);
    if (!(await checkPw(current, user.pw_hash))) throw err(401, 'Mot de passe actuel incorrect');
    if (String(next || '').length < 8) throw err(400, 'Le nouveau mot de passe doit faire au moins 8 caractères');
    db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(await hashPw(next), u);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(u);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, makeToken(fresh), SESSION_DAYS * 86400) });
  }
  if (p === '/api/profile' && m === 'POST') {
    const { name } = await readJSON(req, 10e3);
    db.prepare('UPDATE users SET name = ? WHERE id = ?').run(String(name || '').trim().slice(0, 80), u);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/admin/signup' && m === 'POST') {
    if (!user.is_admin) throw err(403, 'Réservé à l’administrateur');
    const { open } = await readJSON(req, 1e3);
    setMeta('signup_open', open ? '1' : '0');
    return send(res, 200, { ok: true, signupOpen: signupOpen() });
  }

  if (p === '/api/state') {
    if (m === 'GET') return send(res, 200, { rev: rev(u), state: readState(u) });
    if (m === 'PUT') {
      const { baseRev, state } = await readJSON(req);
      if (!state || typeof state !== 'object' || !Array.isArray(state.donations)) throw err(400, 'Données invalides');
      if (+baseRev !== rev(u)) return send(res, 409, { rev: rev(u), state: readState(u) });
      return send(res, 200, { rev: writeState(u, state, String(req.headers['user-agent'] || '').slice(0, 160)) });
    }
  }

  if (p === '/api/files' && m === 'GET') return send(res, 200, db.prepare('SELECT id FROM files WHERE user_id = ?').all(u).map((r) => r.id));
  const fm = p.match(/^\/api\/files\/([\w.-]{1,100})$/);
  if (fm) {
    const id = fm[1];
    if (m === 'GET') {
      const f = db.prepare('SELECT type, data FROM files WHERE user_id = ? AND id = ?').get(u, id);
      return f ? send(res, 200, Buffer.from(f.data), { 'Content-Type': f.type || 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable' }) : send(res, 404, { error: 'Introuvable' });
    }
    if (m === 'PUT') {
      const data = await readBody(req, 30e6);
      db.prepare('INSERT OR REPLACE INTO files (user_id, id, type, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(u, id, String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100), data.length, data, new Date().toISOString());
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { db.prepare('DELETE FROM files WHERE user_id = ? AND id = ?').run(u, id); return send(res, 200, { ok: true }); }
  }

  if (p === '/api/history' && m === 'GET') {
    return send(res, 200, db.prepare('SELECT rev, saved_at, device, length(state) AS size FROM history WHERE user_id = ? ORDER BY rev DESC LIMIT 100').all(u));
  }
  const hm = p.match(/^\/api\/history\/(\d+)$/);
  if (hm && m === 'GET') {
    const h = db.prepare('SELECT rev, saved_at, state FROM history WHERE user_id = ? AND rev = ?').get(u, +hm[1]);
    return h ? send(res, 200, { rev: h.rev, savedAt: h.saved_at, state: JSON.parse(h.state) }) : send(res, 404, { error: 'Introuvable' });
  }

  // Export complet de MES données (JSON, reçus inclus).
  if (p === '/api/export' && m === 'GET') {
    const files = {};
    for (const f of db.prepare('SELECT id, type, data FROM files WHERE user_id = ?').all(u)) {
      files[f.id] = `data:${f.type || 'application/octet-stream'};base64,${Buffer.from(f.data).toString('base64')}`;
    }
    const body = JSON.stringify({ app: 'tsedaka', exportedAt: new Date().toISOString(), state: readState(u), files });
    return send(res, 200, body, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="tsedaka-${new Date().toISOString().slice(0, 10)}.json"`,
    });
  }

  return send(res, 404, { error: 'Introuvable' });
}

function serveStatic(req, res, p) {
  if (p === '/' || !path.extname(p)) p = '/index.html'; // adresses du site (/dons, /synthese…) → l'application
  if (!PUBLIC.test(p)) return send(res, 404, 'Not found');
  fs.readFile(path.join(ROOT, p), (e, data) => {
    if (e) return send(res, 404, 'Not found');
    send(res, 200, data, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  });
}

http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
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
}).listen(PORT, () => console.log(`Tsédaka : http://localhost:${PORT} · base ${path.join(DATA_DIR, 'tsedaka.db')} · ${userCount()} compte(s)`));

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { db.close(); } catch {} process.exit(0); });
