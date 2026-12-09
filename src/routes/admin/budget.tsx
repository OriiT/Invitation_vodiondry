// Administration : budget du mariage (/admin/budget).
//   GET  /             page : trois scénarios, personnes hors liste, postes par personne et forfaits
//   POST /             ajouter un poste
//   GET  /:id/edit     modifier un poste (formulaire)
//   POST /:id          enregistrer un poste
//   POST /:id/delete   supprimer un poste
//   POST /personnes    personnes hors liste d'invités (réglage budget_extra_people)
//   GET  /export.csv   export CSV
//   GET  /paiements                  suivi des paiements : par poste, payé / reste, par qui (Rojo, Orimbato)
//   POST /:id/paiements              enregistrer un paiement (montant, date, note, payé par)
//   POST /paiements/:pid/delete      supprimer un paiement
//   GET  /paiements.csv              export CSV des paiements
// Session et jeton CSRF sont vérifiés en amont (routes/admin/index.tsx).

import { Hono, type Context } from 'hono';
import type { AppEnv } from '../../env';
import {
  BUDGET_KINDS,
  computeBudget,
  createBudgetItem,
  createBudgetPayment,
  deleteBudgetItem,
  deleteBudgetPayment,
  DETAIL_MAX,
  EXTRA_PEOPLE_MAX,
  extraPeopleOf,
  getBudgetItem,
  getBudgetPayment,
  groupDigits,
  itemPayment,
  itemTotal,
  KIND_LABEL,
  LABEL_MAX,
  listBudgetItems,
  listBudgetPayments,
  nextDay,
  NOTE_MAX,
  PAYER_LABEL,
  PAYERS,
  PAYMENT_DATE_MIN,
  parseAmount,
  parseDay,
  paymentSummary,
  peopleCounts,
  SCENARIOS,
  updateBudgetItem,
  type BudgetInput,
  type BudgetItem,
  type BudgetKind,
  type BudgetPayment,
  type Payer,
  type PaymentInput,
  type PeopleCounts,
} from '../../lib/budget';
import { listGuests } from '../../lib/db';
import { toCsv } from '../../lib/import';
import { formatDateFr, getSettings, setSettings, todayMadagascar } from '../../lib/settings';
import {
  BudgetEditPage,
  BudgetPage,
  EMPTY_BUDGET_FORM,
  type BudgetFormErrors,
  type BudgetFormValues,
  type ItemPaid,
} from '../../views/budget';
import {
  PaymentsPage,
  type JournalEntry,
  type PaymentFormErrors,
  type PaymentFormValues,
  type PaymentRow,
} from '../../views/budget-payments';
import { NotFoundPage } from '../../views/guests-ui';

const app = new Hono<AppEnv>();
type Ctx = Context<AppEnv>;
type Flash = { kind: 'ok' | 'err'; text: string } | null;
type FormBody = Record<string, string | File>;

const OK_MESSAGES: Record<string, string> = {
  created: 'Poste ajouté.',
  updated: 'Poste enregistré.',
  deleted: 'Poste supprimé.',
  personnes: 'Nombre de personnes hors liste enregistré.',
};

function str(body: FormBody, key: string): string {
  const v = body[key];
  return typeof v === 'string' ? v : '';
}

function parseId(s: string | undefined): number | null {
  return s && /^[1-9]\d{0,9}$/.test(s) ? Number(s) : null;
}

function notFound(c: Ctx) {
  return c.html(
    <NotFoundPage
      csrf={c.get('csrf')}
      title="Poste introuvable"
      active="budget"
      text="Ce poste n’existe pas ou a été supprimé."
      backHref="/admin/budget"
      backLabel="Retour au budget"
    />,
    404,
  );
}

/** Message d'erreur global : l'erreur elle-même s'il n'y en a qu'une, sinon un résumé. */
function errorFlash(errors: BudgetFormErrors): Flash {
  const msgs = Object.values(errors).filter((v): v is string => typeof v === 'string');
  return { kind: 'err', text: msgs.length === 1 ? msgs[0] : 'Le formulaire contient des erreurs : vérifiez les champs signalés.' };
}

// ---------------------------------------------------------------- validation

function readBudgetForm(body: FormBody): BudgetFormValues {
  return { label: str(body, 'label'), detail: str(body, 'detail'), kind: str(body, 'kind'), amount: str(body, 'amount') };
}

function validateBudget(v: BudgetFormValues): { input: BudgetInput | null; errors: BudgetFormErrors } {
  const errors: BudgetFormErrors = {};
  const label = v.label.replace(/\s+/g, ' ').trim();
  if (!label) errors.label = 'Indiquez le nom du poste (ex. Photographe).';
  else if ([...label].length > LABEL_MAX) errors.label = `Nom du poste trop long (${LABEL_MAX} caractères maximum).`;

  const detail = v.detail.replace(/\s+/g, ' ').trim();
  if ([...detail].length > DETAIL_MAX) errors.detail = `Détail trop long (${DETAIL_MAX} caractères maximum).`;

  const kind = BUDGET_KINDS.includes(v.kind as BudgetKind) ? (v.kind as BudgetKind) : null;
  if (!kind) errors.kind = 'Choisissez le type : forfait (montant fixe) ou par personne.';

  const amount = parseAmount(v.amount);
  if (!v.amount.trim()) errors.amount = 'Indiquez le montant en Ariary (0 si le poste est compris ailleurs).';
  else if (amount === null) {
    errors.amount = 'Montant invalide : indiquez un nombre entier d’Ariary, sans virgule ni signe moins (ex. 400\u00a0000).';
  }

  if (Object.keys(errors).length || !kind || amount === null) return { input: null, errors };
  return { input: { label, detail, kind, amount }, errors };
}

function itemValues(item: BudgetItem): BudgetFormValues {
  return { label: item.label, detail: item.detail, kind: item.kind, amount: groupDigits(item.amount, ' ') };
}

// ---------------------------------------------------------------- données de la page

async function loadBudget(db: D1Database) {
  const [items, guests, settings, payments] = await Promise.all([
    listBudgetItems(db),
    listGuests(db),
    getSettings(db),
    listBudgetPayments(db),
  ]);
  const extra = extraPeopleOf(settings.budget_extra_people);
  const people = peopleCounts(guests, extra);
  return { items, people, totals: computeBudget(items, people), extra, payments };
}

/**
 * Une ligne par poste (par personne d'abord, puis forfaits, comme sur la page Prévisions) avec ses paiements.
 * Montant à payer : forfait, ou montant par personne × personnes de l'estimation.
 */
function paymentRows(items: BudgetItem[], payments: BudgetPayment[], people: PeopleCounts): PaymentRow[] {
  const byItem = new Map<number, BudgetPayment[]>();
  for (const p of payments) {
    const list = byItem.get(p.item_id);
    if (list) list.push(p);
    else byItem.set(p.item_id, [p]);
  }
  const ordered = [...items.filter((it) => it.kind === 'par_personne'), ...items.filter((it) => it.kind === 'forfait')];
  return ordered.map((item) => {
    const list = byItem.get(item.id) ?? [];
    return { item, payments: list, pay: itemPayment(itemTotal(item, people.estimation), list) };
  });
}

function paidByItem(payments: BudgetPayment[]): Map<number, ItemPaid> {
  const out = new Map<number, ItemPaid>();
  for (const p of payments) {
    const cur = out.get(p.item_id) ?? { count: 0, paid: 0 };
    out.set(p.item_id, { count: cur.count + 1, paid: cur.paid + p.amount });
  }
  return out;
}

interface RenderOptions {
  status?: 200 | 400;
  flash?: Flash;
  v?: BudgetFormValues;
  e?: BudgetFormErrors;
  extraValue?: string;
  extraError?: string;
}

async function renderPage(c: Ctx, o: RenderOptions = {}) {
  const { items, people, totals, extra, payments } = await loadBudget(c.env.DB);
  const summary = paymentSummary(
    paymentRows(items, payments, people).map((r) => r.pay),
    payments,
  );
  let flash = o.flash ?? null;
  if (!flash && !o.status) {
    const ok = c.req.query('ok');
    if (ok && OK_MESSAGES[ok]) flash = { kind: 'ok', text: OK_MESSAGES[ok] };
  }
  return c.html(
    <BudgetPage
      csrf={c.get('csrf')}
      flash={flash}
      items={items}
      people={people}
      totals={totals}
      v={o.v ?? EMPTY_BUDGET_FORM}
      e={o.e ?? {}}
      extraValue={o.extraValue ?? String(extra)}
      extraError={o.extraError}
      paid={paidByItem(payments)}
      overview={{ paid: summary.paid, rest: summary.rest, due: summary.due }}
    />,
    o.status ?? 200,
  );
}

// ---------------------------------------------------------------- page, ajout

app.get('/', (c) => renderPage(c));

app.post('/', async (c) => {
  const v = readBudgetForm(await c.req.parseBody());
  const { input, errors } = validateBudget(v);
  if (!input) return renderPage(c, { status: 400, flash: errorFlash(errors), v, e: errors });
  const item = await createBudgetItem(c.env.DB, input);
  return c.redirect(`/admin/budget?ok=created#frais-${item.id}`, 303);
});

// ---------------------------------------------------------------- personnes hors liste

app.post('/personnes', async (c) => {
  const raw = str(await c.req.parseBody(), 'extra_people').trim();
  if (!/^\d{1,3}$/.test(raw) || Number(raw) > EXTRA_PEOPLE_MAX) {
    const extraError = `Nombre de personnes invalide (nombre entier de 0 à ${EXTRA_PEOPLE_MAX}).`;
    return renderPage(c, { status: 400, flash: { kind: 'err', text: extraError }, extraValue: raw, extraError });
  }
  await setSettings(c.env.DB, { budget_extra_people: String(Number(raw)) });
  return c.redirect('/admin/budget?ok=personnes', 303);
});

// ---------------------------------------------------------------- modification, suppression

async function loadItem(c: Ctx): Promise<BudgetItem | null> {
  const id = parseId(c.req.param('id'));
  return id ? getBudgetItem(c.env.DB, id) : null;
}

async function itemPaid(db: D1Database, id: number): Promise<ItemPaid> {
  const row = await db
    .prepare('SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS paid FROM budget_payments WHERE item_id = ?1')
    .bind(id)
    .first<ItemPaid>();
  return row ?? { count: 0, paid: 0 };
}

app.get('/:id{[0-9]+}/edit', async (c) => {
  const item = await loadItem(c);
  if (!item) return notFound(c);
  const paid = await itemPaid(c.env.DB, item.id);
  return c.html(<BudgetEditPage csrf={c.get('csrf')} item={item} v={itemValues(item)} e={{}} paid={paid} />);
});

app.get('/:id{[0-9]+}', async (c) => {
  const item = await loadItem(c);
  return item ? c.redirect(`/admin/budget/${item.id}/edit`, 302) : notFound(c);
});

app.post('/:id{[0-9]+}', async (c) => {
  const item = await loadItem(c);
  if (!item) return notFound(c);
  const v = readBudgetForm(await c.req.parseBody());
  const { input, errors } = validateBudget(v);
  if (!input) {
    const paid = await itemPaid(c.env.DB, item.id);
    return c.html(<BudgetEditPage csrf={c.get('csrf')} flash={errorFlash(errors)} item={item} v={v} e={errors} paid={paid} />, 400);
  }
  await updateBudgetItem(c.env.DB, item.id, input);
  return c.redirect(`/admin/budget?ok=updated#frais-${item.id}`, 303);
});

app.post('/:id{[0-9]+}/delete', async (c) => {
  const item = await loadItem(c);
  if (!item) return notFound(c);
  await deleteBudgetItem(c.env.DB, item.id);
  // Sans ancre, comme les autres pages : le message « Poste supprimé. » reste visible en haut.
  return c.redirect('/admin/budget?ok=deleted', 303);
});

// ---------------------------------------------------------------- export

export const BUDGET_EXPORT_HEADER = ['Poste', 'Détail', 'Type', 'Montant', 'Total prévu', 'Total estimation', 'Total confirmé'];

app.get('/export.csv', async (c) => {
  const { items, people, totals } = await loadBudget(c.env.DB);
  const sc = totals.scenarios;
  const ordered = [...items.filter((it) => it.kind === 'par_personne'), ...items.filter((it) => it.kind === 'forfait')];
  const rows: unknown[][] = [BUDGET_EXPORT_HEADER];
  for (const it of ordered) {
    rows.push([it.label, it.detail, KIND_LABEL[it.kind], it.amount, ...SCENARIOS.map((k) => itemTotal(it, sc[k].people))]);
  }
  rows.push([]);
  rows.push(['Sous-total par personne', '', 'Par personne', totals.perPerson, ...SCENARIOS.map((k) => totals.perPerson * sc[k].people)]);
  rows.push(['Sous-total forfaits', '', 'Forfait', totals.forfaits, ...SCENARIOS.map(() => totals.forfaits)]);
  rows.push(['Nombre de personnes', 'dont hors liste d’invités : ' + people.extra, '', '', ...SCENARIOS.map((k) => sc[k].people)]);
  rows.push(['Total', 'forfaits + par personne × nombre de personnes', '', '', ...SCENARIOS.map((k) => sc[k].total)]);
  rows.push(['Coût par personne', 'total ÷ nombre de personnes, arrondi', '', '', ...SCENARIOS.map((k) => sc[k].perGuest)]);
  return c.body(toCsv(rows), 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="budget-vodiondry-${todayMadagascar()}.csv"`,
  });
});


// ---------------------------------------------------------------- paiements

/** Saisie d'un paiement → valeurs (réaffichées telles quelles en cas d'erreur). */
function readPaymentForm(body: FormBody): PaymentFormValues {
  return { amount: str(body, 'amount'), paid_on: str(body, 'paid_on'), note: str(body, 'note'), payer: str(body, 'payer') };
}

export function validatePayment(
  v: PaymentFormValues,
  today: string,
): { input: PaymentInput | null; errors: PaymentFormErrors } {
  const errors: PaymentFormErrors = {};

  const amount = parseAmount(v.amount);
  if (!v.amount.trim()) errors.amount = 'Indiquez le montant payé (ex. 150\u00a0000).';
  else if (amount === null) errors.amount = 'Montant invalide : nombre entier d’Ariary, sans virgule (ex. 150\u00a0000).';
  else if (amount === 0) errors.amount = 'Le montant doit être supérieur à 0.';

  // Date vide : aujourd'hui (le champ est prérempli ; un navigateur sans calendrier peut l'avoir laissé vide).
  const paidOn = v.paid_on.trim() ? parseDay(v.paid_on) : today;
  if (paidOn === null) errors.paid_on = 'Date invalide (ex. 03/11/2026).';
  else if (paidOn < PAYMENT_DATE_MIN) errors.paid_on = `Date trop ancienne (avant le ${formatDateFr(PAYMENT_DATE_MIN)}).`;
  // Demain accepté : décalage horaire entre Madagascar et le téléphone de la personne qui saisit.
  else if (paidOn > nextDay(today)) errors.paid_on = 'Date dans le futur : indiquez le jour où le paiement a été fait.';

  const payer = PAYERS.includes(v.payer as Payer) ? (v.payer as Payer) : null;
  if (!payer) errors.payer = 'Choisissez qui a payé : Rojo ou Orimbato.';

  const note = v.note.replace(/\s+/g, ' ').trim();
  if ([...note].length > NOTE_MAX) errors.note = `Note trop longue (${NOTE_MAX} caractères maximum).`;

  if (Object.keys(errors).length || amount === null || paidOn === null || !payer) return { input: null, errors };
  return { input: { amount, paid_on: paidOn, payer, note }, errors };
}

/** Jeton du formulaire de saisie (UUID) ; autre chose est ignoré. */
function formToken(body: FormBody): string | null {
  const t = str(body, 'token');
  return /^[0-9a-f-]{36}$/i.test(t) ? t : null;
}

interface PaymentsRenderOptions {
  status?: 200 | 400;
  flash?: Flash;
  failed?: { itemId: number; v: PaymentFormValues; e: PaymentFormErrors };
}

async function renderPayments(c: Ctx, o: PaymentsRenderOptions = {}) {
  const { items, people, payments } = await loadBudget(c.env.DB);
  const rows = paymentRows(items, payments, people);
  const labels = new Map(items.map((it) => [it.id, it.label]));
  const journal: JournalEntry[] = [...payments].reverse().map((p) => ({ ...p, label: labels.get(p.item_id) ?? '' }));
  let flash = o.flash ?? null;
  if (!flash && c.req.query('gone') === '1') flash = { kind: 'ok', text: 'Ce paiement avait déjà été supprimé.' };
  return c.html(
    <PaymentsPage
      csrf={c.get('csrf')}
      flash={flash}
      rows={rows}
      summary={paymentSummary(
        rows.map((r) => r.pay),
        payments,
      )}
      people={people.estimation}
      today={todayMadagascar()}
      openId={parseId(c.req.query('open'))}
      newId={parseId(c.req.query('new'))}
      failed={o.failed ?? null}
      journal={journal}
    />,
    o.status ?? 200,
  );
}

app.get('/paiements', (c) => renderPayments(c));

app.post('/:id{[0-9]+}/paiements', async (c) => {
  const item = await loadItem(c);
  if (!item) return notFound(c);
  const body = await c.req.parseBody();
  const v = readPaymentForm(body);
  const { input, errors } = validatePayment(v, todayMadagascar());
  if (!input) {
    const flash: Flash = { kind: 'err', text: `Paiement non enregistré (« ${item.label} ») : ${Object.values(errors).join(' ')}` };
    return renderPayments(c, { status: 400, flash, failed: { itemId: item.id, v, e: errors } });
  }
  const payment = await createBudgetPayment(c.env.DB, item.id, input, formToken(body));
  return c.redirect(`/admin/budget/paiements?open=${item.id}&new=${payment.id}#poste-${item.id}`, 303);
});

app.post('/paiements/:pid{[0-9]+}/delete', async (c) => {
  const id = parseId(c.req.param('pid'));
  const payment = id ? await getBudgetPayment(c.env.DB, id) : null;
  // Déjà supprimé (double clic, autre onglet) : retour à la page plutôt qu'une erreur.
  if (!payment) return c.redirect('/admin/budget/paiements?gone=1', 303);
  await deleteBudgetPayment(c.env.DB, payment.id);
  return c.redirect(`/admin/budget/paiements?open=${payment.item_id}#poste-${payment.item_id}`, 303);
});

export const PAYMENTS_EXPORT_HEADER = ['Date', 'Poste', 'Montant', 'Payé par', 'Note'];
export const PAYMENTS_ITEMS_HEADER = ['Poste', 'À payer (estimation)', 'Payé', 'Reste', 'Payé par Rojo', 'Payé par Orimbato'];

app.get('/paiements.csv', async (c) => {
  const { items, people, payments } = await loadBudget(c.env.DB);
  const rows = paymentRows(items, payments, people);
  const labels = new Map(items.map((it) => [it.id, it.label]));
  const s = paymentSummary(
    rows.map((r) => r.pay),
    payments,
  );
  const out: unknown[][] = [PAYMENTS_EXPORT_HEADER];
  for (const p of payments) {
    out.push([formatDateFr(p.paid_on), labels.get(p.item_id) ?? '', p.amount, PAYER_LABEL[p.payer], p.note]);
  }
  out.push([]);
  out.push(PAYMENTS_ITEMS_HEADER);
  for (const r of rows) {
    out.push([r.item.label, r.pay.due, r.pay.paid, r.pay.rest, r.pay.byPayer.rojo, r.pay.byPayer.orimbato]);
  }
  out.push(['Total', s.due, s.paid, s.rest, s.byPayer.rojo, s.byPayer.orimbato]);
  return c.body(toCsv(out), 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="paiements-vodiondry-${todayMadagascar()}.csv"`,
  });
});

export default app;
