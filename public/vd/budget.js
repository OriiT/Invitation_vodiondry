// Budget → Paiements : enregistrer ou supprimer un paiement sans recharger la page ni perdre sa position.
//   form[data-inplace]   → envoyé en arrière-plan ; la page renvoyée par le serveur remplace le contenu actuel
//                          (totaux, poste, historique), les postes ouverts restent ouverts
//   button[data-fill]    → « Reste à payer : … » : remplit le montant avec le reste du poste
//   Entrée dans la saisie → rien n'est envoyé tant qu'on n'a pas cliqué sur « Rojo » ou « Orimbato » (rappel visuel)
// Sans JavaScript, les mêmes formulaires fonctionnent normalement (rechargement de la page).
(() => {
  'use strict';

  if (!document.querySelector('[data-payments]')) return;
  document.documentElement.classList.add('py-js');

  const PAGE = '/admin/budget/paiements';
  let busy = false;

  /** Postes ouverts (identifiants). */
  function openPostes() {
    return Array.from(document.querySelectorAll('details.py-item[open]')).map((d) => d.id);
  }

  /** Remplace <main> par celui de la page reçue, sans faire bouger le poste `anchorId` à l'écran. */
  function swap(html, anchorId, keepOpen) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const next = doc.querySelector('main');
    const cur = document.querySelector('main');
    if (!next || !cur) return false;
    // Les messages en haut de page ne seraient pas vus : le retour se fait dans le poste lui-même.
    next.querySelectorAll('.flash').forEach((el) => el.remove());
    const before = anchorId ? document.getElementById(anchorId) : null;
    const top = before ? before.getBoundingClientRect().top : null;
    cur.replaceWith(document.adoptNode(next));
    for (const id of keepOpen) {
      const d = document.getElementById(id);
      if (d instanceof HTMLDetailsElement) d.open = true;
    }
    const after = anchorId ? document.getElementById(anchorId) : null;
    if (after && top !== null) window.scrollBy(0, after.getBoundingClientRect().top - top);
    // Erreur de saisie : le serveur a marqué le champ à corriger.
    const invalid = next.querySelector('[autofocus]');
    if (invalid instanceof HTMLElement) invalid.focus({ preventScroll: true });
    return true;
  }

  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute('data-inplace')) return;
    // Confirmation refusée (admin.js, data-confirm) : rien à faire.
    if (e.defaultPrevented) return;
    e.preventDefault();
    if (busy) return; // double clic : un seul envoi
    busy = true;

    const data = new FormData(form);
    const submitter = e.submitter;
    if (submitter instanceof HTMLButtonElement && submitter.name) data.append(submitter.name, submitter.value);
    const poste = form.closest('details.py-item');
    const anchorId = poste ? poste.id : null;
    const keepOpen = openPostes();
    const buttons = Array.from(form.querySelectorAll('button[type="submit"]:not([hidden])'));
    buttons.forEach((b) => { b.disabled = true; });

    try {
      const res = await fetch(form.action, {
        method: 'POST',
        body: new URLSearchParams(data),
        credentials: 'same-origin',
        headers: { accept: 'text/html' },
      });
      const type = res.headers.get('content-type') || '';
      if (type.includes('text/html')) {
        if (swap(await res.text(), anchorId, keepOpen)) {
          if (res.ok) history.replaceState(null, '', PAGE);
          return;
        }
      }
      if (res.status === 401) {
        window.location.reload(); // session expirée : page de connexion
        return;
      }
      const text = type.includes('text/plain') ? await res.text() : '';
      window.alert(text || 'Enregistrement impossible. Rechargez la page et réessayez.');
    } catch (err) {
      window.alert('Pas de connexion : rien n’a été enregistré. Réessayez.');
    } finally {
      busy = false;
      buttons.forEach((b) => { if (b.isConnected) b.disabled = false; });
    }
  });

  // « Reste à payer : 150 000 Ar » → montant rempli.
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('button[data-fill]') : null;
    if (!btn) return;
    const input = document.getElementById(btn.getAttribute('data-target') || '');
    if (!(input instanceof HTMLInputElement)) return;
    input.value = String(Number(btn.getAttribute('data-fill')) || '').replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    input.focus();
  });

  // Entrée dans un champ de saisie : rappeler qu'il faut choisir qui a payé.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return;
    const form = e.target.closest('form.py-add');
    const who = form && form.querySelector('.py-who');
    if (!who) return;
    e.preventDefault();
    who.classList.remove('is-asking');
    void who.offsetWidth; // relance l'effet
    who.classList.add('is-asking');
    setTimeout(() => who.classList.remove('is-asking'), 1600);
  });
})();
