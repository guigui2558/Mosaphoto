/* Mosaphoto — installation comme application (PWA) et fonctionnement hors ligne. */
(function () {
  'use strict';
  if (location.protocol === 'file:') return;

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker :', e));
    });
  }

  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone()) document.documentElement.classList.add('standalone');

  // Bouton "Installer", affiché seulement quand Chrome / Edge propose l'installation.
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn ghost installbtn';
  btn.hidden = true;
  btn.title = 'Installer Mosaphoto comme une application';
  btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M5 17v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2"/></svg><span>Installer</span>';
  const bar = document.querySelector('.topbar');
  if (bar) bar.appendChild(btn);

  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    btn.hidden = false;
    document.documentElement.classList.add('has-install');
  });
  btn.addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    try { await deferred.userChoice; } catch (e) { /* ignoré */ }
    deferred = null;
    btn.hidden = true;
    document.documentElement.classList.remove('has-install');
  });
  window.addEventListener('appinstalled', () => {
    deferred = null; btn.hidden = true;
    document.documentElement.classList.remove('has-install');
  });
})();
