// Synchronisation avec le serveur Tsédaka (base SQLite). Si l'app est servie sans serveur (fichier statique),
// tout reste local comme avant. Hors-ligne : on continue en local, la synchro reprend au retour du réseau.
import { store, onSave } from './store.js';
import { setRemote, getLocalFile, allFileIds } from './files.js';

const K = 'tsedaka.sync';
const FQ = 'tsedaka.fileq';
const COLLECTIONS = ['donations', 'incomes', 'beneficiaries', 'pledges'];
const OBJECTS = ['settings', 'tzedaka'];
const clone = (x) => JSON.parse(JSON.stringify(x ?? null));

const readLS = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) ?? def; } catch { return def; } };
const writeLS = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.error(e); } };

let meta = readLS(K, { rev: null, base: null, dirty: false, lastSync: 0 });
let fileq = readLS(FQ, {});
let mode = 'unknown'; // local | login | online | offline
let busy = false;
let error = '';
let applying = false;
let edits = 0;
let timer = 0;
const listeners = new Set();

const persist = () => writeLS(K, meta);
const emit = () => listeners.forEach((f) => f());
export const onSyncChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const status = () => ({ mode, busy, error, dirty: meta.dirty || Object.keys(fileq).length > 0, rev: meta.rev, lastSync: meta.lastSync });
export const active = () => mode !== 'local' && mode !== 'unknown';

async function call(path, opts = {}) {
  const r = await fetch('api/' + path, {
    credentials: 'same-origin', cache: 'no-store', ...opts,
    headers: { 'X-Tsedaka': '1', ...(opts.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
    body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
  });
  if (r.status === 401 && !path.startsWith('login')) { setMode('login'); throw Object.assign(new Error('Connexion requise'), { status: 401 }); }
  return r;
}

function setMode(m) {
  if (mode === m) return;
  mode = m;
  document.documentElement.classList.toggle('locked', m === 'login');
  if (m === 'login') showLogin();
  emit();
}

// ---------- Fusion à trois voies (base commune, local, serveur) ----------
function merge3(base, local, remote) {
  const out = { ...clone(remote) };
  for (const k of Object.keys(local)) if (!(k in out)) out[k] = clone(local[k]);
  for (const k of OBJECTS) {
    if (JSON.stringify(local[k]) !== JSON.stringify(base?.[k])) out[k] = clone(local[k]);
  }
  for (const k of COLLECTIONS) {
    const b = new Map((base?.[k] || []).map((x) => [x.id, JSON.stringify(x)]));
    const l = new Map((local[k] || []).map((x) => [x.id, x]));
    const list = [];
    const seen = new Set();
    for (const r of remote?.[k] || []) {
      seen.add(r.id);
      const li = l.get(r.id);
      if (!li) { if (!b.has(r.id)) list.push(r); continue; } // supprimé localement → on le retire
      list.push(b.get(r.id) !== JSON.stringify(li) ? li : r); // modifié localement → la version locale gagne
    }
    for (const [id, li] of l) if (!seen.has(id) && !b.has(id)) list.push(li); // ajouté localement
    out[k] = clone(list);
  }
  return out;
}

function applyRemote(state, rev) {
  applying = true;
  try { store.replace(state); } finally { applying = false; }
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
    // Premier contact de cet appareil : on fusionne ce qu'il a déjà avec la base du serveur.
    if (!hasData(local)) return applyRemote(remote.state, remote.rev);
    const merged = merge3(null, local, remote.state);
    applying = true; try { store.replace(merged); } finally { applying = false; }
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
  const merged = merge3(meta.base, local, remote.state);
  applying = true; try { store.replace(merged); } finally { applying = false; }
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
    const merged = merge3(meta.base, store.get(), remote.state);
    applying = true; try { store.replace(merged); } finally { applying = false; }
    meta.rev = remote.rev;
    meta.base = clone(remote.state);
    persist();
    return push(tries + 1);
  }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Enregistrement refusé');
  meta.rev = (await r.json()).rev;
  meta.base = sent;
  meta.dirty = edits !== at;
  meta.lastSync = Date.now();
  persist();
}

// ---------- Reçus (fichiers) ----------
async function flushFiles() {
  for (const [id, op] of Object.entries(fileq)) {
    if (op === 'put') {
      const blob = await getLocalFile(id);
      if (blob) {
        const r = await call('files/' + encodeURIComponent(id), { method: 'PUT', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' } });
        if (!r.ok) throw new Error('Envoi du reçu impossible');
      }
    } else {
      const r = await call('files/' + encodeURIComponent(id), { method: 'DELETE' });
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
    try {
      const r = await call('files/' + encodeURIComponent(id));
      return r.ok ? await r.blob() : null;
    } catch { return null; }
  },
});

// Envoie les reçus présents sur l'appareil mais absents du serveur.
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
  if (busy || mode === 'login' || mode === 'local') return;
  busy = true; error = ''; emit();
  try {
    await pull();
    await flushFiles();
    mode = 'online';
  } catch (e) {
    if (e.status !== 401) {
      error = navigator.onLine === false || e instanceof TypeError ? '' : e.message;
      if (mode !== 'login') mode = navigator.onLine === false || e instanceof TypeError ? 'offline' : 'online';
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

export async function init() {
  let r;
  try {
    r = await fetch('api/me', { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Tsedaka': '1' } });
  } catch {
    // Pas de réseau : si l'appareil a déjà été synchronisé, on reste en mode serveur (hors-ligne).
    setMode(meta.rev !== null ? 'offline' : 'local');
    return;
  }
  if (r.status === 401) return setMode('login');
  const isApi = (r.headers.get('content-type') || '').includes('application/json');
  if (!r.ok || !isApi) return setMode(meta.rev !== null && r.status >= 500 ? 'offline' : 'local');
  setMode('online');
  try { await reconcileFiles(); } catch {}
  await syncNow();
}

window.addEventListener('online', () => { if (active()) { if (mode === 'offline') mode = 'online'; schedule(100); } });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && active()) schedule(100); });
setInterval(() => { if (document.visibilityState === 'visible' && active() && !meta.dirty) syncNow(); }, 60e3);

export async function logout() {
  try { await syncNow(); } catch {}
  await call('logout', { method: 'POST' }).catch(() => {});
  setMode('login');
}

export const downloadDbUrl = () => 'api/backup.db';

// ---------- Écran de connexion ----------
function showLogin() {
  if (document.getElementById('login-wall')) return;
  const wall = document.createElement('div');
  wall.id = 'login-wall';
  wall.innerHTML = `<form class="login-card" autocomplete="on">
      <span class="brand-mark big" lang="he" aria-hidden="true">צ</span>
      <h2>Tsédaka</h2>
      <p>Connectez-vous pour accéder à vos dons.</p>
      <input type="text" name="username" value="tsedaka" autocomplete="username" hidden>
      <input type="password" name="password" placeholder="Mot de passe" autocomplete="current-password" required>
      <button class="btn gold full" type="submit">Se connecter</button>
      <p class="login-err" role="alert"></p>
    </form>`;
  document.body.append(wall);
  const f = wall.querySelector('form');
  const err = wall.querySelector('.login-err');
  setTimeout(() => f.elements.password.focus(), 50);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    f.querySelector('button').disabled = true;
    try {
      const r = await call('login', { method: 'POST', json: { password: f.elements.password.value } });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Connexion impossible');
      wall.remove();
      mode = 'unknown';
      document.documentElement.classList.remove('locked');
      await init();
    } catch (ex) {
      err.textContent = ex instanceof TypeError ? 'Serveur injoignable' : ex.message;
      f.elements.password.select();
    } finally {
      f.querySelector('button').disabled = false;
    }
  });
}
