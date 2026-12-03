// Page d'accueil publique du site : présentation + connexion / création de compte.

const FEATURES = [
  ['Tous vos dons au même endroit', 'Associations, particuliers, dons ponctuels ou mensuels : saisissez en quelques secondes, ou dictez d’une phrase.',
    '<path d="M5 6h14M5 12h14M5 18h9"/>'],
  ['Reçus Sif 46', 'Suivez les reçus à recevoir, joignez le PDF ou la photo, et voyez ce que l’État vous rembourse.',
    '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5M9 14l2 2 4-4"/>'],
  ['Maasser calculé pour vous', 'Revenus, dons, parts exclues : votre maasser de l’année est toujours à jour.',
    '<circle cx="7" cy="7" r="2.5"/><circle cx="17" cy="17" r="2.5"/><path d="M19 5L5 19"/>'],
  ['Synchronisé partout', 'Téléphone, tablette, ordinateur : un seul compte, les mêmes données, même hors-ligne.',
    '<rect x="2" y="4" width="14" height="10" rx="2"/><rect x="15" y="9" width="7" height="11" rx="1.5"/><path d="M6 18h6"/>'],
];

let root = null;

export function hideAuth() {
  root?.remove();
  root = null;
}

export async function showAuth({ login, signup, config }) {
  if (root) return;
  root = document.createElement('div');
  root.id = 'auth-page';
  root.innerHTML = `
    <header class="lp-nav">
      <div class="lp-wrap lp-nav-in">
        <div class="brand"><span class="brand-mark" lang="he" aria-hidden="true">צ</span>
          <div><h1>Tsédaka</h1><p class="brand-sub">Dons · Sif 46 · Maasser</p></div></div>
        <button class="btn ghost sm" data-goto="login">Se connecter</button>
      </div>
    </header>
    <main class="lp-wrap lp-hero">
      <section class="lp-pitch">
        <p class="lp-kicker" lang="he">צְדָקָה תַּצִּיל מִמָּוֶת</p>
        <h2>Vos dons, votre maasser et vos reçus Sif&nbsp;46, <span>enfin en ordre.</span></h2>
        <p class="lp-lead">Un espace personnel et sécurisé pour noter chaque don, suivre vos reçus et savoir où vous en êtes de votre maasser — depuis votre téléphone comme depuis votre ordinateur.</p>
      </section>
      <section class="lp-card" id="lp-auth">
        <div class="tabs2" role="tablist">
          <button class="tab2 on" data-mode="login" role="tab">Connexion</button>
          <button class="tab2" data-mode="signup" role="tab">Créer un compte</button>
        </div>
        <form class="form" novalidate autocomplete="on">
          <p class="lp-first hidden">Bienvenue&nbsp;! Aucun compte n’existe encore. Créez le vôtre ici (votre e-mail + un nouveau mot de passe de votre choix) : il sera administrateur de ce site. L’ancien mot de passe unique ne sert plus.</p>
          <label class="field" data-only="signup"><span>Votre nom</span><input name="name" autocomplete="name" placeholder="Prénom Nom"></label>
          <label class="field"><span>E-mail</span><input name="email" type="email" autocomplete="email" inputmode="email" placeholder="vous@exemple.com" required></label>
          <label class="field"><span>Mot de passe</span><input name="password" type="password" autocomplete="current-password" placeholder="8 caractères minimum" required minlength="8"></label>
          <label class="field" data-only="signup"><span>Confirmer le mot de passe</span><input name="password2" type="password" autocomplete="new-password"></label>
          <p class="login-err" role="alert"></p>
          <button class="btn gold big full" type="submit"><span data-label>Se connecter</span></button>
          <p class="lp-note" data-closed hidden>Les inscriptions sont fermées sur ce site. Demandez à l’administrateur de les ouvrir.</p>
        </form>
        <p class="lp-secure"><svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>Connexion chiffrée · vos données ne sont visibles que par vous</p>
      </section>
      <ul class="lp-features">${FEATURES.map(([t, d, ic]) => `<li><span class="lp-ic"><svg viewBox="0 0 24 24">${ic}</svg></span><div><b>${t}</b><span>${d}</span></div></li>`).join('')}</ul>
    </main>
    <footer class="lp-foot lp-wrap"><span lang="he">נ נח נחמ נחמן מאומן</span></footer>`;
  document.body.append(root);

  const f = root.querySelector('form');
  const err = root.querySelector('.login-err');
  let mode = 'login';
  let cfg = { signupOpen: false, firstUser: false };

  const setMode = (m) => {
    mode = m;
    root.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
    root.querySelectorAll('[data-only=signup]').forEach((el) => el.classList.toggle('hidden', m !== 'signup'));
    const closed = m === 'signup' && !cfg.signupOpen;
    root.querySelector('[data-closed]').hidden = !closed;
    f.querySelector('[type=submit]').disabled = closed;
    root.querySelector('[data-label]').textContent = m === 'signup' ? 'Créer mon compte' : 'Se connecter';
    f.elements.password.autocomplete = m === 'signup' ? 'new-password' : 'current-password';
    root.querySelector('.lp-first').classList.toggle('hidden', !(m === 'signup' && cfg.firstUser));
    err.textContent = '';
  };
  root.addEventListener('click', (e) => {
    const t = e.target.closest('[data-mode]');
    if (t) setMode(t.dataset.mode);
    if (e.target.closest('[data-goto]')) {
      setMode('login');
      root.querySelector('#lp-auth').scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => f.elements.email.focus(), 300);
    }
  });

  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const email = f.elements.email.value.trim();
    const pw = f.elements.password.value;
    if (!email) return (err.textContent = 'Indiquez votre e-mail'), f.elements.email.focus();
    if (pw.length < 8) return (err.textContent = 'Le mot de passe doit faire au moins 8 caractères'), f.elements.password.focus();
    if (mode === 'signup' && pw !== f.elements.password2.value) return (err.textContent = 'Les deux mots de passe ne correspondent pas'), f.elements.password2.focus();
    const btn = f.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      if (mode === 'signup') await signup(f.elements.name.value.trim(), email, pw);
      else await login(email, pw);
    } catch (ex) {
      if (mode === 'login' && cfg.firstUser) { setMode('signup'); f.elements.name.focus(); }
      err.textContent = ex instanceof TypeError ? 'Serveur injoignable. Vérifiez votre connexion.' : ex.message;
    } finally {
      if (root) btn.disabled = false;
    }
  });

  cfg = await config();
  if (!root) return;
  setMode(cfg.firstUser ? 'signup' : 'login');
  if (window.matchMedia('(min-width: 900px)').matches) (cfg.firstUser ? f.elements.name : f.elements.email).focus();
}
