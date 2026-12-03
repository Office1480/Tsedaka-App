// Stockage des reçus (PDF, photos) dans IndexedDB — trop volumineux pour localStorage.

const DB = 'tsedaka-files';
const STORE = 'files';
let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(r && 'result' in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
  });
}

// Copie distante (serveur Tsédaka), branchée par sync.js quand l'app tourne avec le serveur.
let remote = null;
export const setRemote = (r) => { remote = r; };

export const getLocalFile = (id) => tx('readonly', (s) => s.get(id));
export async function putFile(id, blob) {
  await tx('readwrite', (s) => s.put(blob, id));
  remote?.put(id);
}
export async function getFile(id) {
  let blob = await getLocalFile(id);
  if (!blob && remote) {
    blob = await remote.get(id);
    if (blob) await tx('readwrite', (s) => s.put(blob, id)).catch(() => {});
  }
  return blob;
}
export async function deleteFile(id) {
  await tx('readwrite', (s) => s.delete(id));
  remote?.del(id);
}
export const allFileIds = () => tx('readonly', (s) => s.getAllKeys());
// Vide les reçus de cet appareil uniquement (changement de compte, déconnexion).
export const clearLocalFiles = () => tx('readwrite', (s) => s.clear());

// Réduit les photos (scan caméra) pour économiser l'espace ; les PDF sont gardés tels quels.
export async function prepareFile(file) {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return file;
  try {
    const bmp = await createImageBitmap(file);
    const max = 1800;
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

export const blobToDataURL = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

export async function dataURLToBlob(url) {
  return (await fetch(url)).blob();
}
