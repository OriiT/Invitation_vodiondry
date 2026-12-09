// Budget du mariage : postes de dépense (forfaits et montants par personne), nombre de personnes et totaux,
// paiements (ce qui a été payé ou avancé pour chaque poste, quand et par qui).
// Montants en Ariary, nombres entiers. Le nombre de personnes vient de la liste d'invités (trois scénarios)
// plus les personnes « hors liste » (réglage budget_extra_people).

import { seatsOf, type GuestRow } from './db';

export type BudgetKind = 'forfait' | 'par_personne';
export const BUDGET_KINDS: BudgetKind[] = ['forfait', 'par_personne'];
export const KIND_LABEL: Record<BudgetKind, string> = { forfait: 'Forfait', par_personne: 'Par personne' };

export const LABEL_MAX = 100;
export const DETAIL_MAX = 300;
/** Montant maximal accepté (mille milliards d'Ariary : garde-fou contre une faute de frappe). */
export const AMOUNT_MAX = 1e12;
/** Personnes hors liste d'invités : nombre entier de 0 à EXTRA_PEOPLE_MAX. */
export const EXTRA_PEOPLE_MAX = 500;

export interface BudgetItem {
  id: number;
  label: string;
  detail: string;
  kind: BudgetKind;
  amount: number;
  sort_order: number;
  created_at: string;
}

export interface BudgetInput {
  label: string;
  detail: string;
  kind: BudgetKind;
  amount: number;
}

// ---------------------------------------------------------------- base de données

const ITEM_COLUMNS = 'id, label, detail, kind, amount, sort_order, created_at';

export async function listBudgetItems(db: D1Database): Promise<BudgetItem[]> {
  const { results } = await db.prepare(`SELECT ${ITEM_COLUMNS} FROM budget_items ORDER BY sort_order, id`).all<BudgetItem>();
  return results;
}

export async function getBudgetItem(db: D1Database, id: number): Promise<BudgetItem | null> {
  return db.prepare(`SELECT ${ITEM_COLUMNS} FROM budget_items WHERE id = ?1`).bind(id).first<BudgetItem>();
}

/** Ajoute un poste à la fin de la liste (ordre = dernier + 1). */
export async function createBudgetItem(db: D1Database, input: BudgetInput): Promise<BudgetItem> {
  const row = await db
    .prepare(
      `INSERT INTO budget_items (label, detail, kind, amount, sort_order)
       SELECT ?1, ?2, ?3, ?4, COALESCE(MAX(sort_order), 0) + 1 FROM budget_items
       RETURNING ${ITEM_COLUMNS}`,
    )
    .bind(input.label, input.detail, input.kind, input.amount)
    .first<BudgetItem>();
  return row!;
}

export async function updateBudgetItem(db: D1Database, id: number, input: BudgetInput): Promise<void> {
  await db
    .prepare('UPDATE budget_items SET label = ?2, detail = ?3, kind = ?4, amount = ?5 WHERE id = ?1')
    .bind(id, input.label, input.detail, input.kind, input.amount)
    .run();
}

/** Supprime un poste et ses paiements. */
export async function deleteBudgetItem(db: D1Database, id: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM budget_payments WHERE item_id = ?1').bind(id),
    db.prepare('DELETE FROM budget_items WHERE id = ?1').bind(id),
  ]);
}

// ---------------------------------------------------------------- montants

/**
 * Montant saisi → nombre entier d'Ariary (≥ 0), ou null s'il est vide ou invalide.
 * Acceptés : « 300000 », « 300 000 » (espaces ordinaires, insécables ou fines), « 300.000 », « 300 000 Ar ».
 * Refusés : nombres négatifs, décimales (« 12,5 », « 12.50 »), texte, montants au-delà de AMOUNT_MAX.
 */
export function parseAmount(input: string): number | null {
  // \s couvre aussi les espaces insécables (U+00A0) et fines insécables (U+202F) des nombres copiés depuis Excel.
  let s = input.replace(/\s+/g, ' ').trim();
  s = s.replace(/\s*(ar|ariary)\.?$/i, '');
  // Espaces entre les chiffres ignorés ; points acceptés seulement comme séparateurs de milliers (groupes de 3).
  s = s.replace(/(\d) (?=\d)/g, '$1');
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  if (!/^\d{1,13}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n <= AMOUNT_MAX ? n : null;
}

/** Chiffres groupés par milliers : 5149000 → « 5 149 000 » (séparateur au choix). */
export function groupDigits(n: number, sep = ' '): string {
  const v = Math.round(n);
  const digits = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  return v < 0 ? `-${digits}` : digits;
}

/**
 * Montant affiché à la française : « 5 149 000 Ar » (espaces fines insécables entre les milliers, comme
 * Intl.NumberFormat('fr-FR'), et espace insécable avant « Ar » : jamais coupé en fin de ligne).
 */
export function formatAr(n: number): string {
  return `${groupDigits(n)} Ar`;
}

// ---------------------------------------------------------------- personnes et totaux

export type ScenarioKey = 'prevu' | 'estimation' | 'confirme';
export const SCENARIOS: ScenarioKey[] = ['prevu', 'estimation', 'confirme'];
export const SCENARIO_LABEL: Record<ScenarioKey, string> = { prevu: 'Prévu', estimation: 'Estimation', confirme: 'Confirmé' };

export interface PeopleCounts {
  /** Personnes hors liste d'invités (réglage budget_extra_people). */
  extra: number;
  /** Liste d'invités : somme des nombres prévus. */
  listed: number;
  /** « Oui » : somme des nombres confirmés. */
  yes: number;
  /** Invités sans réponse : somme des nombres prévus. */
  pending: number;
  /** Liste d'invités (nombres prévus) + hors liste. */
  prevu: number;
  /** « Oui » confirmés + sans réponse (nombre prévu) + hors liste ; les « non » comptent 0. */
  estimation: number;
  /** « Oui » confirmés + hors liste. */
  confirme: number;
}

export function peopleCounts(guests: GuestRow[], extra: number): PeopleCounts {
  let listed = 0;
  let yes = 0;
  let pending = 0;
  let seats = 0;
  for (const g of guests) {
    listed += g.expected_count;
    seats += seatsOf(g);
    if (g.answer === 'oui') yes += g.confirmed_count ?? 0;
    else if (g.answer === null) pending += g.expected_count;
  }
  return { extra, listed, yes, pending, prevu: listed + extra, estimation: seats + extra, confirme: yes + extra };
}

/** Réglage budget_extra_people → nombre (0 si la valeur stockée est invalide). */
export function extraPeopleOf(value: string): number {
  const t = value.trim();
  return /^\d{1,3}$/.test(t) && Number(t) <= EXTRA_PEOPLE_MAX ? Number(t) : 0;
}

export interface ScenarioTotal {
  people: number;
  /** forfaits + montants par personne × people */
  total: number;
  /** Coût par personne, arrondi à l'Ariary (0 sans personne). */
  perGuest: number;
}

export interface BudgetTotals {
  /** Somme des forfaits. */
  forfaits: number;
  /** Somme des montants par personne. */
  perPerson: number;
  scenarios: Record<ScenarioKey, ScenarioTotal>;
}

export function computeBudget(items: Pick<BudgetItem, 'kind' | 'amount'>[], people: Record<ScenarioKey, number>): BudgetTotals {
  let forfaits = 0;
  let perPerson = 0;
  for (const it of items) {
    if (it.kind === 'forfait') forfaits += it.amount;
    else perPerson += it.amount;
  }
  const scenario = (n: number): ScenarioTotal => {
    const total = forfaits + perPerson * n;
    return { people: n, total, perGuest: n > 0 ? Math.round(total / n) : 0 };
  };
  return {
    forfaits,
    perPerson,
    scenarios: { prevu: scenario(people.prevu), estimation: scenario(people.estimation), confirme: scenario(people.confirme) },
  };
}

/** Total d'un poste pour un nombre de personnes : le montant pour un forfait, montant × personnes sinon. */
export function itemTotal(item: Pick<BudgetItem, 'kind' | 'amount'>, people: number): number {
  return item.kind === 'forfait' ? item.amount : item.amount * people;
}

// ---------------------------------------------------------------- paiements

/** Qui a payé (ou avancé) : Rojo ou Orimbato. */
export type Payer = 'rojo' | 'orimbato';
export const PAYERS: Payer[] = ['rojo', 'orimbato'];
export const PAYER_LABEL: Record<Payer, string> = { rojo: 'Rojo', orimbato: 'Orimbato' };

export const NOTE_MAX = 100;
/** Premier jour accepté pour la date d'un paiement (garde-fou contre une faute de frappe). */
export const PAYMENT_DATE_MIN = '2024-01-01';

export interface BudgetPayment {
  id: number;
  item_id: number;
  amount: number;
  /** AAAA-MM-JJ */
  paid_on: string;
  payer: Payer;
  note: string;
  created_at: string;
}

export interface PaymentInput {
  amount: number;
  paid_on: string;
  payer: Payer;
  note: string;
}

const PAYMENT_COLUMNS = 'id, item_id, amount, paid_on, payer, note, created_at';

/** Tous les paiements, du plus ancien au plus récent. */
export async function listBudgetPayments(db: D1Database): Promise<BudgetPayment[]> {
  const { results } = await db
    .prepare(`SELECT ${PAYMENT_COLUMNS} FROM budget_payments ORDER BY paid_on, id`)
    .all<BudgetPayment>();
  return results;
}

export async function getBudgetPayment(db: D1Database, id: number): Promise<BudgetPayment | null> {
  return db.prepare(`SELECT ${PAYMENT_COLUMNS} FROM budget_payments WHERE id = ?1`).bind(id).first<BudgetPayment>();
}

/**
 * Enregistre un paiement. `token` (jeton du formulaire, facultatif) : un second envoi du même formulaire
 * (double clic) n'ajoute rien et renvoie le paiement déjà enregistré.
 */
export async function createBudgetPayment(
  db: D1Database,
  itemId: number,
  input: PaymentInput,
  token: string | null = null,
): Promise<BudgetPayment> {
  const row = await db
    .prepare(
      `INSERT INTO budget_payments (item_id, amount, paid_on, payer, note, form_token)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(form_token) DO NOTHING
       RETURNING ${PAYMENT_COLUMNS}`,
    )
    .bind(itemId, input.amount, input.paid_on, input.payer, input.note, token)
    .first<BudgetPayment>();
  if (row) return row;
  const existing = await db
    .prepare(`SELECT ${PAYMENT_COLUMNS} FROM budget_payments WHERE form_token = ?1`)
    .bind(token)
    .first<BudgetPayment>();
  return existing!;
}

export async function deleteBudgetPayment(db: D1Database, id: number): Promise<void> {
  await db.prepare('DELETE FROM budget_payments WHERE id = ?1').bind(id).run();
}

/** État d'un poste : rien à payer, à payer, payé en partie, soldé, payé au-delà du montant prévu. */
export type PayState = 'none' | 'todo' | 'partial' | 'done' | 'over';

export interface ItemPayment {
  /** Montant à payer (forfait, ou montant par personne × personnes de l'estimation). */
  due: number;
  /** Total payé ou avancé. */
  paid: number;
  /** Reste à payer (0 si soldé ou dépassé). */
  rest: number;
  /** Payé au-delà du montant prévu (0 sinon). */
  over: number;
  byPayer: Record<Payer, number>;
  count: number;
  state: PayState;
}

export function itemPayment(due: number, payments: Pick<BudgetPayment, 'amount' | 'payer'>[]): ItemPayment {
  const byPayer: Record<Payer, number> = { rojo: 0, orimbato: 0 };
  let paid = 0;
  for (const p of payments) {
    paid += p.amount;
    byPayer[p.payer] += p.amount;
  }
  const rest = Math.max(due - paid, 0);
  const over = Math.max(paid - due, 0);
  let state: PayState;
  if (due === 0 && paid === 0) state = 'none';
  else if (paid === 0) state = 'todo';
  else if (over > 0) state = 'over';
  else if (rest > 0) state = 'partial';
  else state = 'done';
  return { due, paid, rest, over, byPayer, count: payments.length, state };
}

export interface PaymentSummary {
  /** Total à payer (somme des postes, estimation). */
  due: number;
  /** Total payé ou avancé. */
  paid: number;
  /** Reste à payer : somme des restes de chaque poste (un poste payé en trop ne réduit pas le reste des autres). */
  rest: number;
  /** Déjà réglé sur le total à payer, en % arrondi à l'unité inférieure (100 seulement si tout est soldé). */
  percent: number;
  byPayer: Record<Payer, number>;
  countByPayer: Record<Payer, number>;
  /** Postes qui restent à payer, entièrement ou en partie. */
  openItems: number;
}

export function paymentSummary(rows: ItemPayment[], payments: Pick<BudgetPayment, 'payer'>[]): PaymentSummary {
  const byPayer: Record<Payer, number> = { rojo: 0, orimbato: 0 };
  const countByPayer: Record<Payer, number> = { rojo: 0, orimbato: 0 };
  let due = 0;
  let paid = 0;
  let rest = 0;
  let openItems = 0;
  for (const r of rows) {
    due += r.due;
    paid += r.paid;
    rest += r.rest;
    if (r.rest > 0) openItems++;
    for (const k of PAYERS) byPayer[k] += r.byPayer[k];
  }
  for (const p of payments) countByPayer[p.payer]++;
  const settled = due - rest;
  const percent = due > 0 ? Math.floor((settled / due) * 100) : 0;
  return { due, paid, rest, percent, byPayer, countByPayer, openItems };
}

const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

/** « 2026-11-03 » → « 3 nov. 2026 » ; sans l'année si elle vaut `omitYear` (« 3 nov. »). */
export function formatDay(date: string, omitYear?: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const day = `${Number(m[3])}\u00a0${MONTHS[Number(m[2]) - 1] ?? m[2]}`;
  return m[1] === omitYear ? day : `${day} ${m[1]}`;
}

/** Lendemain d'une date AAAA-MM-JJ. */
export function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Date saisie → AAAA-MM-JJ, ou null si invalide. Acceptés : « 2026-11-03 » (champ date du navigateur),
 * « 03/11/2026 », « 3/11/2026 », « 3.11.2026 », « 3-11-2026 ».
 */
export function parseDay(input: string): string | null {
  const s = input.trim();
  let y: string, mo: string, d: string;
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) [, y, mo, d] = m;
  else {
    m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
    if (!m) return null;
    [, d, mo, y] = m;
  }
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(iso) ? iso : null;
}
