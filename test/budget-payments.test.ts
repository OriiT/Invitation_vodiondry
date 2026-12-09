// Budget → Paiements : pour chaque poste, ce qui a été payé ou avancé, quand, par qui (Rojo ou Orimbato), et ce qui
// reste ; saisie, validation, double clic, suppression, export CSV, accès.

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  formatAr,
  formatDay,
  itemPayment,
  nextDay,
  parseDay,
  paymentSummary,
  type BudgetItem,
  type BudgetPayment,
} from '../src/lib/budget';
import { createGuests, type GuestInput } from '../src/lib/db';
import { parseCsv } from '../src/lib/import';
import { setSettings, todayMadagascar } from '../src/lib/settings';
import { BASE, adminGet, adminPost, call, login, type AdminSession } from './helpers';

const PAGE = '/admin/budget/paiements';
const TOTAL_83 = 5_149_000; // total « OPTION RETENUE » du fichier Excel, 83 personnes

async function reseed(): Promise<void> {
  const m = env.TEST_MIGRATIONS.find((x) => x.name === '0003_budget.sql')!;
  const inserts = m.queries.filter((q) => /INSERT\s+INTO\s+budget_items/i.test(q));
  await env.DB.batch([env.DB.prepare('DELETE FROM budget_payments'), env.DB.prepare('DELETE FROM budget_items'), ...inserts.map((q) => env.DB.prepare(q))]);
}

async function item(label: string): Promise<BudgetItem> {
  const it = await env.DB.prepare('SELECT * FROM budget_items WHERE label = ?1').bind(label).first<BudgetItem>();
  expect(it, label).toBeTruthy();
  return it!;
}

async function payments(): Promise<BudgetPayment[]> {
  const { results } = await env.DB.prepare('SELECT * FROM budget_payments ORDER BY id').all<BudgetPayment>();
  return results;
}

/** 76 personnes prévues, comme la liste du fichier Excel (+ 7 hors liste = 83). */
async function seedGuests76(): Promise<void> {
  const inputs: GuestInput[] = [{ name: 'Tante Lala', side: 'rojo', expected_count: 4 }];
  for (let i = 1; i <= 18; i++) inputs.push({ name: `Famille Koto ${i}`, side: i % 2 ? 'rojo' : 'orimbato', expected_count: 4 });
  await createGuests(env.DB, inputs);
}

async function page(s: AdminSession, path = PAGE): Promise<string> {
  const res = await adminGet(s, path);
  expect(res.status, path).toBe(200);
  return res.text();
}

/** Total affiché dans une tuile du haut (data-sum="paid" | "rest" | "rojo" | "orimbato"). */
function sum(html: string, key: string): string {
  const m = new RegExp(`data-sum="${key}">([^<]*)<`).exec(html);
  expect(m, key).toBeTruthy();
  return m![1];
}

/** Bloc HTML d'un poste (<details id="poste-…">…</details>). */
function poste(html: string, id: number): string {
  const m = new RegExp(`<details[^>]*id="poste-${id}"[\\s\\S]*?</details>`).exec(html);
  expect(m, `poste-${id}`).toBeTruthy();
  return m![0];
}

function pay(s: AdminSession, itemId: number, form: Record<string, string>): Promise<Response> {
  return adminPost(s, `/admin/budget/${itemId}/paiements`, { paid_on: todayMadagascar(), ...form });
}

beforeEach(async () => {
  await reseed();
  await setSettings(env.DB, { budget_extra_people: '7' });
  await seedGuests76();
});

describe('paiements : calculs', () => {
  it('itemPayment : à payer, en partie, soldé, payé en trop, rien à payer', () => {
    expect(itemPayment(300_000, [])).toMatchObject({ paid: 0, rest: 300_000, over: 0, state: 'todo', count: 0 });
    const part = itemPayment(300_000, [{ amount: 100_000, payer: 'rojo' }, { amount: 50_000, payer: 'orimbato' }]);
    expect(part).toMatchObject({ paid: 150_000, rest: 150_000, over: 0, state: 'partial', count: 2 });
    expect(part.byPayer).toEqual({ rojo: 100_000, orimbato: 50_000 });
    expect(itemPayment(300_000, [{ amount: 300_000, payer: 'rojo' }])).toMatchObject({ rest: 0, over: 0, state: 'done' });
    expect(itemPayment(300_000, [{ amount: 350_000, payer: 'rojo' }])).toMatchObject({ rest: 0, over: 50_000, state: 'over' });
    expect(itemPayment(0, [])).toMatchObject({ rest: 0, state: 'none' });
    expect(itemPayment(0, [{ amount: 20_000, payer: 'orimbato' }])).toMatchObject({ rest: 0, over: 20_000, state: 'over' });
  });

  it('paymentSummary : un poste payé en trop ne réduit pas le reste des autres', () => {
    const rows = [
      itemPayment(300_000, [{ amount: 400_000, payer: 'rojo' }]),
      itemPayment(200_000, [{ amount: 50_000, payer: 'orimbato' }]),
      itemPayment(0, []),
    ];
    const s = paymentSummary(rows, [{ payer: 'rojo' }, { payer: 'orimbato' }]);
    expect(s).toMatchObject({ due: 500_000, paid: 450_000, rest: 150_000, percent: 70, openItems: 1 });
    expect(s.byPayer).toEqual({ rojo: 400_000, orimbato: 50_000 });
    expect(s.countByPayer).toEqual({ rojo: 1, orimbato: 1 });
    // 100 % seulement quand tout est soldé.
    expect(paymentSummary([itemPayment(1000, [{ amount: 999, payer: 'rojo' }])], []).percent).toBe(99);
    expect(paymentSummary([], []).percent).toBe(0);
  });

  it('dates : saisie, affichage, lendemain', () => {
    expect(parseDay('2026-11-03')).toBe('2026-11-03');
    expect(parseDay('03/11/2026')).toBe('2026-11-03');
    expect(parseDay(' 3/11/2026 ')).toBe('2026-11-03');
    expect(parseDay('3.11.2026')).toBe('2026-11-03');
    for (const bad of ['', '2026-02-30', '31/02/2026', '2026/11/03', '11-2026', 'hier', '03/13/2026']) {
      expect(parseDay(bad), bad).toBeNull();
    }
    expect(formatDay('2026-11-03')).toBe('3\u00a0nov. 2026');
    expect(formatDay('2026-11-03', '2026')).toBe('3\u00a0nov.');
    expect(formatDay('2025-02-14', '2026')).toBe('14\u00a0févr. 2025');
    expect(nextDay('2026-12-31')).toBe('2027-01-01');
    expect(nextDay('2028-02-28')).toBe('2028-02-29');
  });
});

describe('paiements : page', () => {
  it('sans paiement : tout reste à payer (estimation, 83 personnes), onglets Prévisions / Paiements', async () => {
    const s = await login();
    const html = await page(s);
    expect(sum(html, 'paid')).toBe(formatAr(0));
    expect(sum(html, 'rest')).toBe(formatAr(TOTAL_83));
    expect(sum(html, 'rojo')).toBe(formatAr(0));
    expect(sum(html, 'orimbato')).toBe(formatAr(0));
    expect(html).toContain(`0 % des ${formatAr(TOTAL_83)} à payer (83 personnes)`);
    expect(html).toMatch(/<a href="\/admin\/budget\/paiements" class="active" aria-current="page">Paiements<\/a>/);
    expect(html).toMatch(/<a href="\/admin\/budget" class="active" aria-current="page">Budget<\/a>/);
    expect(html).toContain('src="/vd/budget.js"');
    // Chaque poste, replié, avec son montant à payer ; par personne : montant × personnes de l'estimation.
    const menu = await item('Menu Parasoly 3');
    const m = poste(html, menu.id);
    expect(m).not.toMatch(/<details[^>]*\sopen/);
    expect(m).toContain(`${formatAr(45_000)} × 83 pers.`);
    expect(m).toContain(formatAr(45_000 * 83));
    expect(m).toContain('À payer');
    expect(m).toContain('Aucun paiement pour l’instant.');
    expect(m).toContain(`data-fill="${45_000 * 83}"`);
    // Poste à 0 Ar sans paiement : rien à payer.
    expect(poste(html, (await item('Gâteau')).id)).toContain('Rien à payer');
    // Pas d'historique tant qu'il n'y a pas de paiement.
    expect(html).not.toContain('id="historique"');
    // Saisie : date du jour préremplie, bouton par défaut désactivé (Entrée n'enregistre rien), Rojo et Orimbato.
    expect(m).toContain(`name="paid_on" id="py-${menu.id}-date" class="py-date" value="${todayMadagascar()}"`);
    expect(m).toMatch(/<button type="submit" disabled="" hidden="" tabindex="-1"><\/button>/);
    expect(m).toContain('name="payer" value="rojo"');
    expect(m).toContain('name="payer" value="orimbato"');
    expect(m).toMatch(/name="token" value="[0-9a-f-]{36}"/);
  });

  it('Prévisions : résumé des paiements et lien vers le suivi', async () => {
    const s = await login();
    const salle = await item('Location salle La Rizière');
    await pay(s, salle.id, { amount: '100000', payer: 'rojo' });
    const html = await page(s, '/admin/budget');
    expect(html).toMatch(/<a href="\/admin\/budget" class="active" aria-current="page">Prévisions<\/a>/);
    expect(html).toContain(`<b>Paiements</b> : ${formatAr(100_000)} déjà payés · reste ${formatAr(TOTAL_83 - 100_000)} à`);
  });
});

describe('paiements : enregistrer', () => {
  it('acompte de Rojo puis solde d’Orimbato : payé, reste, par qui, quand', async () => {
    const s = await login();
    const salle = await item('Location salle La Rizière');
    const res = await pay(s, salle.id, { amount: '150 000', paid_on: '2026-11-03', payer: 'rojo', note: 'acompte' });
    expect(res.status).toBe(303);
    const [p1] = await payments();
    expect(p1).toMatchObject({ item_id: salle.id, amount: 150_000, paid_on: '2026-11-03', payer: 'rojo', note: 'acompte' });
    expect(res.headers.get('location')).toBe(`${PAGE}?open=${salle.id}&new=${p1.id}#poste-${salle.id}`);

    let html = await page(s, res.headers.get('location')!.replace(/#.*/, ''));
    expect(sum(html, 'paid')).toBe(formatAr(150_000));
    expect(sum(html, 'rest')).toBe(formatAr(TOTAL_83 - 150_000));
    expect(sum(html, 'rojo')).toBe(formatAr(150_000));
    expect(html).toContain(`Rojo a payé ${formatAr(150_000)} de plus qu’Orimbato.`);
    let block = poste(html, salle.id);
    expect(block).toMatch(/<details[^>]*\sopen/); // poste ouvert après l'ajout
    expect(block).toContain('En partie');
    expect(block).toContain(`class="py-pay is-new" id="paiement-${p1.id}"`);
    expect(block).toContain('Enregistré ✓');
    expect(block).toContain('<time class="py-pay-date" datetime="2026-11-03">');
    expect(block).toContain('3\u00a0nov.');
    expect(block).toContain('<span class="badge badge-rojo">Rojo</span>');
    expect(block).toContain('acompte');
    expect(block).toContain(`Reste à payer : ${formatAr(150_000)}`);
    expect(block).toContain('style="width:50%"');
    // Historique : une ligne, lien vers le poste.
    expect(html).toContain('id="historique"');
    expect(html).toContain(`href="${PAGE}?open=${salle.id}#poste-${salle.id}"`);

    expect((await pay(s, salle.id, { amount: '150000', paid_on: '05/12/2026', payer: 'orimbato' })).status).toBe(303);
    html = await page(s);
    block = poste(html, salle.id);
    expect(block).not.toMatch(/<details[^>]*\sopen/);
    expect(block).toContain('Soldé');
    expect(block).toContain(`Rojo ${formatAr(150_000)} · Orimbato ${formatAr(150_000)}`);
    expect(block).not.toContain('Reste à payer :');
    expect(block).toContain('is-full');
    expect(sum(html, 'orimbato')).toBe(formatAr(150_000));
    expect(html).not.toContain('de plus qu');
    expect(html).toContain('1 paiement');
    // Historique : du plus récent au plus ancien.
    const journal = html.slice(html.indexOf('id="historique"'));
    expect(journal.indexOf('datetime="2026-12-05"')).toBeLessThan(journal.indexOf('datetime="2026-11-03"'));
  });

  it('montant par personne : à payer = montant × personnes de l’estimation ; payé en trop', async () => {
    const s = await login();
    const couverts = await item('Couverts');
    const html0 = await page(s);
    expect(poste(html0, couverts.id)).toContain(formatAr(3000 * 83));
    await pay(s, couverts.id, { amount: '300 000', payer: 'orimbato' });
    const html = await page(s);
    const block = poste(html, couverts.id);
    expect(block).toContain('Payé en trop');
    expect(block).toContain(`Payé ${formatAr(300_000 - 249_000)} de plus que le montant prévu (${formatAr(249_000)}).`);
    // Le trop-payé ne diminue pas le reste des autres postes.
    expect(sum(html, 'rest')).toBe(formatAr(TOTAL_83 - 249_000));
    expect(sum(html, 'paid')).toBe(formatAr(300_000));
  });

  it('un poste à 0 Ar (« Divers ») accepte un paiement', async () => {
    const s = await login();
    const divers = await item('Divers');
    expect((await pay(s, divers.id, { amount: '20000', payer: 'rojo', note: 'taxi' })).status).toBe(303);
    expect(poste(await page(s), divers.id)).toContain('Payé en trop');
  });

  it('double clic : le même formulaire (même jeton) n’enregistre qu’un paiement', async () => {
    const s = await login();
    const deco = await item('Décoration salle');
    const token = crypto.randomUUID();
    const a = await pay(s, deco.id, { amount: '200000', payer: 'orimbato', token });
    const b = await pay(s, deco.id, { amount: '200000', payer: 'orimbato', token });
    expect(a.status).toBe(303);
    expect(b.status).toBe(303);
    expect(b.headers.get('location')).toBe(a.headers.get('location'));
    expect((await payments()).length).toBe(1);
    // Autre formulaire (nouveau jeton) : second paiement.
    await pay(s, deco.id, { amount: '200000', payer: 'orimbato', token: crypto.randomUUID() });
    expect((await payments()).length).toBe(2);
  });

  it('date vide : aujourd’hui ; formats JJ/MM/AAAA acceptés ; demain accepté (décalage horaire)', async () => {
    const s = await login();
    const nappes = await item('Nappes');
    await pay(s, nappes.id, { amount: '1000', payer: 'rojo', paid_on: '' });
    await pay(s, nappes.id, { amount: '1000', payer: 'rojo', paid_on: '1/2/2026' });
    await pay(s, nappes.id, { amount: '1000', payer: 'rojo', paid_on: nextDay(todayMadagascar()) });
    expect((await payments()).map((p) => p.paid_on)).toEqual([todayMadagascar(), '2026-02-01', nextDay(todayMadagascar())]);
  });

  it('valide la saisie (400), réaffiche les valeurs dans le poste ouvert, n’enregistre rien', async () => {
    const s = await login();
    const salle = await item('Location salle La Rizière');
    const cases: [Record<string, string>, string][] = [
      [{ amount: '', payer: 'rojo' }, 'Indiquez le montant payé'],
      [{ amount: '0', payer: 'rojo' }, 'Le montant doit être supérieur à 0.'],
      [{ amount: '12,5', payer: 'rojo' }, 'Montant invalide'],
      [{ amount: '-5', payer: 'rojo' }, 'Montant invalide'],
      [{ amount: '1000', payer: '' }, 'Choisissez qui a payé : Rojo ou Orimbato.'],
      [{ amount: '1000', payer: 'maman' }, 'Choisissez qui a payé : Rojo ou Orimbato.'],
      [{ amount: '1000', payer: 'rojo', paid_on: '2026-02-30' }, 'Date invalide'],
      [{ amount: '1000', payer: 'rojo', paid_on: '2023-12-31' }, 'Date trop ancienne'],
      [{ amount: '1000', payer: 'rojo', paid_on: nextDay(nextDay(todayMadagascar())) }, 'Date dans le futur'],
      [{ amount: '1000', payer: 'rojo', note: 'x'.repeat(101) }, 'Note trop longue (100 caractères maximum).'],
    ];
    for (const [form, msg] of cases) {
      const res = await pay(s, salle.id, form);
      expect(res.status, JSON.stringify(form)).toBe(400);
      const html = await res.text();
      expect(html, JSON.stringify(form)).toContain(msg);
      const block = poste(html, salle.id);
      expect(block).toMatch(/<details[^>]*\sopen/);
      expect(block).toContain('class="field-error py-err" role="alert"');
      expect(block).toMatch(/autofocus/);
      if (form.amount) expect(block).toContain(`value="${form.amount}"`);
      expect(html).toContain('Paiement non enregistré (« Location salle La Rizière »)');
    }
    expect((await payments()).length).toBe(0);
  });

  it('poste inconnu : 404', async () => {
    const s = await login();
    const res = await pay(s, 999999, { amount: '1000', payer: 'rojo' });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Poste introuvable');
    expect((await payments()).length).toBe(0);
  });
});

describe('paiements : supprimer', () => {
  it('supprime un paiement (avec confirmation) ; déjà supprimé : retour à la page', async () => {
    const s = await login();
    const salle = await item('Location salle La Rizière');
    await pay(s, salle.id, { amount: '150000', paid_on: '2026-11-03', payer: 'rojo' });
    const [p] = await payments();
    const html = await page(s);
    expect(html).toContain(`action="/admin/budget/paiements/${p.id}/delete"`);
    expect(html).toContain(`data-confirm="Supprimer le paiement de ${formatAr(150_000)} du 3\u00a0nov. (Rojo) ?"`);
    const res = await adminPost(s, `/admin/budget/paiements/${p.id}/delete`);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${PAGE}?open=${salle.id}#poste-${salle.id}`);
    expect((await payments()).length).toBe(0);
    const again = await adminPost(s, `/admin/budget/paiements/${p.id}/delete`);
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toBe(`${PAGE}?gone=1`);
    expect(await page(s, `${PAGE}?gone=1`)).toContain('Ce paiement avait déjà été supprimé.');
  });

  it('supprimer un poste supprime ses paiements (la confirmation le dit)', async () => {
    const s = await login();
    const deco = await item('Décoration salle');
    const salle = await item('Location salle La Rizière');
    await pay(s, deco.id, { amount: '100000', payer: 'rojo' });
    await pay(s, deco.id, { amount: '50000', payer: 'orimbato' });
    await pay(s, salle.id, { amount: '1000', payer: 'orimbato' });
    expect(await page(s, '/admin/budget')).toContain(
      `data-confirm="Supprimer « Décoration salle » du budget, avec ses 2 paiements (${formatAr(150_000)}) ?"`,
    );
    expect(await page(s, '/admin/budget')).toContain('data-confirm="Supprimer « Fono tseza » du budget ?"');
    const edit = await page(s, `/admin/budget/${deco.id}/edit`);
    expect(edit).toContain(`disparaîtra du budget et des totaux, avec ses 2 paiements (${formatAr(150_000)}).`);
    expect((await adminPost(s, `/admin/budget/${deco.id}/delete`)).status).toBe(303);
    expect((await payments()).map((p) => p.item_id)).toEqual([salle.id]);
  });
});

describe('paiements : export CSV, échappement, accès', () => {
  it('export : un paiement par ligne, puis payé / reste par poste et le total', async () => {
    const s = await login();
    const salle = await item('Location salle La Rizière');
    const menu = await item('Menu Parasoly 3');
    await pay(s, salle.id, { amount: '150000', paid_on: '2026-11-03', payer: 'rojo', note: '=acompte' });
    await pay(s, menu.id, { amount: '1000000', paid_on: '2026-12-01', payer: 'orimbato' });
    const res = await adminGet(s, '/admin/budget/paiements.csv');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/csv/);
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="paiements-vodiondry-${todayMadagascar()}.csv"`);
    const text = await res.text();
    expect(text).not.toMatch(/(^|,)=acompte/m); // formule Excel neutralisée
    const rows = parseCsv(text);
    expect(rows[0]).toEqual(['Date', 'Poste', 'Montant', 'Payé par', 'Note']);
    expect(rows[1].slice(0, 4)).toEqual(['03/11/2026', 'Location salle La Rizière', '150000', 'Rojo']);
    expect(rows[2]).toEqual(['01/12/2026', 'Menu Parasoly 3', '1000000', 'Orimbato', '']);
    const head = rows.findIndex((r) => r[0] === 'Poste');
    expect(rows[head]).toEqual(['Poste', 'À payer (estimation)', 'Payé', 'Reste', 'Payé par Rojo', 'Payé par Orimbato']);
    expect(rows.find((r) => r[0] === 'Location salle La Rizière' && r.length === 6)).toEqual([
      'Location salle La Rizière', '300000', '150000', '150000', '150000', '0',
    ]);
    expect(rows.find((r) => r[0] === 'Menu Parasoly 3' && r.length === 6)).toEqual([
      'Menu Parasoly 3', String(45_000 * 83), '1000000', String(45_000 * 83 - 1_000_000), '0', '1000000',
    ]);
    expect(rows.at(-1)).toEqual(['Total', String(TOTAL_83), '1150000', String(TOTAL_83 - 1_150_000), '150000', '1000000']);
  });

  it('échappe le nom du poste et la note', async () => {
    const s = await login();
    const hostile = '<script>alert(1)</script>';
    await adminPost(s, '/admin/budget', { label: hostile, kind: 'forfait', amount: '1000' });
    const it = await item(hostile);
    await pay(s, it.id, { amount: '1000', payer: 'rojo', note: '<b>gras</b> "x"' });
    const html = await page(s);
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<b>gras</b>');
    expect(html).toContain('&lt;b&gt;gras&lt;/b&gt;');
    // Erreur de saisie : valeurs réaffichées échappées.
    const bad = await (await pay(s, it.id, { amount: '"><script>x</script>', payer: 'rojo' })).text();
    expect(bad).not.toContain('<script>x');
  });

  it('exige une session et le jeton CSRF', async () => {
    const s = await login();
    const salle = await item('Location salle La Rizière');
    await pay(s, salle.id, { amount: '1000', payer: 'rojo' });
    const [p] = await payments();
    for (const path of [PAGE, '/admin/budget/paiements.csv']) {
      const res = await call(path);
      expect(res.status, path).toBe(302);
    }
    const form = new URLSearchParams({ amount: '1000', payer: 'rojo' }).toString();
    for (const path of [`/admin/budget/${salle.id}/paiements`, `/admin/budget/paiements/${p.id}/delete`]) {
      const anon = await call(path, { method: 'POST', headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' }, body: form });
      expect(anon.status, path).toBe(401);
      const noCsrf = await call(path, {
        method: 'POST',
        headers: { cookie: s.cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
        body: form,
      });
      expect(noCsrf.status, path).toBe(403);
    }
    expect((await payments()).map((x) => x.id)).toEqual([p.id]);
  });
});
