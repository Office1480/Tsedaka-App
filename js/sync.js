// Compte utilisateur + synchronisation avec le serveur Tsédaka (base SQLite).
// Servie sans serveur (fichier statique), l'app reste 100 % locale comme avant.
// Hors-ligne : on continue en local, la synchro reprend au retour du réseau.
import { store, onSave } from './store.js';
import { setRemote, getLocalFile, allFileIds, clearLocalFiles } from './files.js';
import { showAuth, hideAuth } from './landing.js';

const K = 'tsedaka.sync';
const FQ = 'tsedaka.fileq';
const COLLECTIONS = ['donations', 'incomes', 'beneficiaries', 'pledges'];
const OBJECTS = ['settings', 'tzedaka'];
const clone = (x) => JSON.parse(JSON.stringify(x ?? null));

const readLS = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) ?? def; } catch { return def; } };
const writeLS = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.error(e); } };
const freshMeta = () => ({ uid: null, user: null, rev: null, base: null, dirty: false, lastSync: 0 });

let meta = { ...freshMeta(), ...readLS(K, {}) };
let fileq = readLS(FQ, {});
let mode = 'unknown'; // local | login | online | offline
let busy = false;
let error = '';
let applying = false;
let edits = 0;
let timer = 0;
let signupOpen = false;
const listeners = new Set();

const persist = () => writeLS(K, meta);
const emit = () => listeners.forEach((f) => f());
export const onSyncChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const status = () => ({ mode, busy, error, dirty: meta.dirty || Object.keys(fileq).length > 0, rev: meta.rev, lastSync: meta.lastSync });
export const active = () => mode !== 'local' && mode !== 'unknown';
export const user = () => meta.user;
export const canInvite = () => !!meta.user?.isAdmin;
export const isSignupOpen = () => signupOpen;

async function call(path, opts = {}) {
  const r = await fetch('/api/' + path, {
    credentials: 'same-origin', cache: 'no-store', ...opts,
    headers: { 'X-Tsedaka': '1', ...(opts.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
    body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
  });
  if (r.status === 401 && !opts.auth) { setMode('login'); throw Object.assign(new Error('Connexion requise'), { status: 401 }); }
  return r;
}
const errorOf = async (r, def) => (await r.json().catch(() => ({}))).error || def;

function setMode(m) {
  if (mode === m) return;
  mode = m;
  document.documentElement.classList.toggle('locked', m === 'login');
  if (m === 'login') showAuth({ login, signup, config: authConfig });
  else hideAuth();
  emit();
}

// ---------- Fusion à trois voies (base commune, local, serveur) ----------
function merge3(base, local, remote) {
  const out = { ...clone(remote) };
  for (const k of Object.keys(local)) if (!(k in out)) out[k] = clone(local[k]);
  for (const k of OBJECTS) if (JSON.stringify(local[k]) !== JSON.stringify(base?.[k])) out[k] = clone(local[k]);
  for (const k of COLLECTIONS) {
    const b = new Map((base?.[k] || []).map((x) => [x.id, JSON.stringify(x)]));
    const l = new Map((local[k] || []).map((x) => [x.id, x]));
    const list = [];
    const seen = new Set();
    for (const r of remote?.[k] || []) {
      seen.add(r.id);
      const li = l.get(r.id);
      if (!li) { if (!b.has(r.id)) list.push(r); continue; } // supprimé ici → retiré
      list.push(b.get(r.id) !== JSON.stringify(li) ? li : r); // modifié ici → la version locale gagne
    }
    for (const [id, li] of l) if (!seen.has(id) && !b.has(id)) list.push(li); // ajouté ici
    out[k] = clone(list);
  }
  return out;
}

const replaceQuiet = (s) => { applying = true; try { store.replace(s); } finally { applying = false; } };

function applyRemote(state, rev) {
  replaceQuiet(state);
  meta.rev = rev;
  meta.base = clone(store.get());
  meta.dirty = false;
  meta.lastSync = Date.now();
  persist();
}

const hasData = (s) => COLLECTIONS.some((k) => (s?.[k] || []).length > (k === 'beneficiaries' ? 1 : 0));

async function pull() {
  const r = await call('state');
  if (!r.ok) throw new Error('Serveur indisponible');
  const remote = await r.json();
  const local = store.get();
  if (meta.rev === null) {
    // Premier contact de cet appareil avec ce compte : on garde ce qu'il contient déjà, fusionné avec le compte.
    if (!hasData(local)) return applyRemote(remote.state, remote.rev);
    replaceQuiet(merge3(null, local, remote.state));
    meta.rev = remote.rev;
    meta.base = clone(remote.state);
    meta.dirty = true;
    persist();
    return push();
  }
  if (!meta.dirty) {
    if (remote.rev !== meta.rev) applyRemote(remote.state, remote.rev);
    else { meta.lastSync = Date.now(); persist(); }
    return;
  }
  if (remote.rev === meta.rev) return push();
  replaceQuiet(merge3(meta.base, local, remote.state));
  meta.rev = remote.rev;
  meta.base = clone(remote.state);
  persist();
  return push();
}

async function push(tries = 0) {
  const sent = clone(store.get());
  const at = edits;
  const r = await call('state', { method: 'PUT', json: { baseRev: meta.rev ?? 0, state: sent } });
  if (r.status === 409) {
    if (tries > 3) throw new Error('Conflit de synchronisation');
    const remote = await r.json();
    replaceQuiet(merge3(meta.base, store.get(), remote.state));
    meta.rev = remote.rev;
    meta.base = clone(remote.state);
    persist();
    return push(tries + 1);
  }
  if (!r.ok) throw new Error(await errorOf(r, 'Enregistrement refusé'));
  meta.rev = (await r.json()).rev;
  meta.base = sent;
  meta.dirty = edits !== at;
  meta.lastSync = Date.now();
  persist();
}

// ---------- Reçus (fichiers) ----------
async function flushFiles() {
  for (const [id, op] of Object.entries(fileq)) {
    const url = 'files/' + encodeURIComponent(id);
    if (op === 'put') {
      const blob = await getLocalFile(id);
      if (blob) {
        const r = await call(url, { method: 'PUT', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' } });
        if (!r.ok) throw new Error('Envoi du reçu impossible');
      }
    } else {
      const r = await call(url, { method: 'DELETE' });
      if (!r.ok && r.status !== 404) throw new Error('Suppression du reçu impossible');
    }
    delete fileq[id];
    writeLS(FQ, fileq);
  }
}
const queueFile = (id, op) => { fileq[id] = op; writeLS(FQ, fileq); schedule(); };

setRemote({
  put: (id) => { if (active()) queueFile(id, 'put'); },
  del: (id) => { if (active()) queueFile(id, 'del'); },
  get: async (id) => {
    if (!active()) return null;
    try { const r = await call('files/' + encodeURIComponent(id)); return r.ok ? await r.blob() : null; } catch { return null; }
  },
});

async function reconcileFiles() {
  const r = await call('files');
  if (!r.ok) return;
  const remote = new Set(await r.json());
  const wanted = new Set(store.get().donations.flatMap((d) => (d.attachments || []).map((a) => a.id)));
  for (const id of await allFileIds()) if (!remote.has(id) && wanted.has(id) && !fileq[id]) fileq[id] = 'put';
  writeLS(FQ, fileq);
}

// ---------- Boucle de synchro ----------
export async function syncNow() {
  if (busy || mode === 'login' || mode === 'local' || mode === 'unknown') return;
  busy = true; error = ''; emit();
  try {
    await pull();
    await flushFiles();
    mode = 'online';
  } catch (e) {
    if (e.status !== 401) {
      const net = navigator.onLine === false || e instanceof TypeError;
      error = net ? '' : e.message;
      if (mode !== 'login') mode = net ? 'offline' : 'online';
    }
  } finally {
    busy = false;
    emit();
  }
}

function schedule(ms = 700) {
  clearTimeout(timer);
  timer = setTimeout(syncNow, ms);
}

onSave(() => {
  if (applying) return;
  edits++;
  meta.dirty = true;
  persist();
  emit();
  if (active()) schedule();
});

// Efface les données de cet appareil (les données du compte restent sur le serveur).
async function wipeDevice() {
  replaceQuiet(null);
  try { await clearLocalFiles(); } catch {}
  fileq = {};
  writeLS(FQ, fileq);
  meta = freshMeta();
  persist();
}

// Associe l'appareil au compte connecté ; si un autre compte l'utilisait, on repart d'un appareil vide.
async function bindUser(u) {
  if (meta.uid !== null && meta.uid !== u.id) await wipeDevice();
  meta.uid = u.id;
  meta.user = u;
  persist();
}

async function authConfig() {
  try {
    const r = await call('auth-config', { auth: true });
    const c = await r.json();
    signupOpen = !!c.signupOpen;
    return c;
  } catch { return { signupOpen: false, firstUser: false }; }
}

async function login(email, password) {
  const r = await call('login', { method: 'POST', json: { email, password }, auth: true });
  if (!r.ok) throw new Error(await errorOf(r, 'Connexion impossible'));
  await bindUser((await r.json()).user);
  await start();
}
async function signup(name, email, password) {
  const r = await call('signup', { method: 'POST', json: { name, email, password }, auth: true });
  if (!r.ok) throw new Error(await errorOf(r, 'Création du compte impossible'));
  await bindUser((await r.json()).user);
  await start();
}

async function start() {
  mode = 'unknown';
  setMode('online');
  try { await reconcileFiles(); } catch {}
  await syncNow();
}

export async function init() {
  let r;
  try {
    r = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Tsedaka': '1' } });
  } catch {
    // Pas de réseau : si l'appareil est lié à un compte, on reste en mode compte (hors-ligne).
    return setMode(meta.uid !== null ? 'offline' : 'local');
  }
  if (r.status === 401) return setMode('login');
  const isApi = (r.headers.get('content-type') || '').includes('application/json');
  if (!r.ok || !isApi) return setMode(meta.uid !== null && r.status >= 500 ? 'offline' : 'local');
  const me = await r.json();
  signupOpen = !!me.signupOpen;
  await bindUser(me.user);
  await start();
}

window.addEventListener('online', () => { if (active()) { if (mode === 'offline') mode = 'online'; schedule(100); } });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && active()) schedule(100); });
setInterval(() => { if (document.visibilityState === 'visible' && active() && !meta.dirty) syncNow(); }, 30e3);

export async function logout() {
  await syncNow();
  if (status().dirty && !confirm('Certaines modifications ne sont pas encore envoyées au serveur (pas de réseau ?). Se déconnecter quand même et les perdre ?')) return false;
  await call('logout', { method: 'POST', auth: true }).catch(() => {});
  await wipeDevice();
  setMode('login');
  return true;
}

export async function changePassword(current, next) {
  const r = await call('password', { method: 'POST', json: { current, next } });
  if (!r.ok) throw new Error(await errorOf(r, 'Changement impossible'));
}
export async function updateName(name) {
  const r = await call('profile', { method: 'POST', json: { name } });
  if (!r.ok) throw new Error(await errorOf(r, 'Enregistrement impossible'));
  meta.user = { ...meta.user, name };
  persist();
  emit();
}
export async function setSignupOpen(open) {
  const r = await call('admin/signup', { method: 'POST', json: { open } });
  if (!r.ok) throw new Error(await errorOf(r, 'Réglage impossible'));
  signupOpen = (await r.json()).signupOpen;
  emit();
}
export const exportUrl = () => '/api/export';
