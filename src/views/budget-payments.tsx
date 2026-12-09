// Budget → Paiements : pour chaque poste, ce qui a été payé ou avancé, quand, par qui (Rojo ou Orimbato), et ce qui
// reste à payer. Chaque poste est une ligne repliée ; on l'ouvre pour voir ses paiements et en ajouter un :
// montant, puis un clic sur « Rojo » ou « Orimbato » (la date du jour est déjà remplie).
// Sans JavaScript, tout fonctionne avec des formulaires classiques ; public/vd/budget.js enregistre sans recharger
// la page ni perdre sa position.

import type { FC } from 'hono/jsx';
import {
  formatAr,
  formatDay,
  NOTE_MAX,
  PAYER_LABEL,
  PAYERS,
  PAYMENT_DATE_MIN,
  type BudgetItem,
  type BudgetPayment,
  type ItemPayment,
  type Payer,
  type PayState,
  type PaymentSummary,
} from '../lib/budget';
import { BudgetTabs } from './budget';
import { plural } from './guests-ui';
import { Csrf, Layout } from './layout';

type Flash = { kind: 'ok' | 'err'; text: string } | null | undefined;

export interface PaymentRow {
  item: BudgetItem;
  pay: ItemPayment;
  /** Paiements du poste, du plus ancien au plus récent. */
  payments: BudgetPayment[];
}

/** Saisie d'un paiement telle qu'envoyée (réaffichée en cas d'erreur). */
export interface PaymentFormValues {
  amount: string;
  paid_on: string;
  note: string;
  payer: string;
}

export type PaymentFormErrors = Partial<Record<keyof PaymentFormValues, string>>;

export interface JournalEntry extends BudgetPayment {
  label: string;
}

const STATE_LABEL: Record<PayState, string> = {
  none: 'Rien à payer',
  todo: 'À payer',
  partial: 'En partie',
  done: 'Soldé',
  over: 'Payé en trop',
};

const STATE_BADGE: Record<PayState, string> = {
  none: 'badge',
  todo: 'badge badge-none',
  partial: 'badge py-badge-partial',
  done: 'badge badge-oui',
  over: 'badge badge-non',
};

/** Part payée (0 à 100) pour la barre de progression. */
function pct(paid: number, due: number): number {
  if (due <= 0) return paid > 0 ? 100 : 0;
  return Math.min(100, Math.floor((Math.min(paid, due) / due) * 100));
}

const Bar: FC<{ value: number; big?: boolean }> = ({ value, big }) => (
  <span class={`py-bar${big ? ' py-bar-lg' : ''}${value >= 100 ? ' is-full' : ''}`} aria-hidden="true">
    <span style={`width:${value}%`}></span>
  </span>
);

const PayerBadge: FC<{ payer: Payer }> = ({ payer }) => <span class={`badge badge-${payer}`}>{PAYER_LABEL[payer]}</span>;

// ---------------------------------------------------------------- en-tête : totaux

const Summary: FC<{ s: PaymentSummary; people: number }> = ({ s, people }) => {
  const gap = s.byPayer.rojo - s.byPayer.orimbato;
  return (
    <>
      <div class="py-tiles">
        <section class="bg-tile is-main" aria-labelledby="py-paid-t">
          <h2 class="bg-tile-t" id="py-paid-t">
            Déjà payé
          </h2>
          <p class="bg-total" data-sum="paid">
            {formatAr(s.paid)}
          </p>
          <Bar value={s.percent} big />
          <p class="hint">
            {s.percent} % des {formatAr(s.due)} à payer ({plural(people, 'personne', 'personnes')}) · acomptes et avances
            compris
          </p>
        </section>
        <section class="bg-tile" aria-labelledby="py-rest-t">
          <h2 class="bg-tile-t" id="py-rest-t">
            Reste à payer
          </h2>
          <p class={`bg-total${s.rest === 0 ? ' py-zero' : ''}`} data-sum="rest">
            {formatAr(s.rest)}
          </p>
          <p class="hint">
            {s.openItems ? `${plural(s.openItems, 'poste', 'postes')} à solder` : s.due > 0 ? 'Tout est soldé.' : 'Rien à payer.'}
          </p>
        </section>
        {PAYERS.map((k) => (
          <section class={`bg-tile py-tile-${k}`} aria-labelledby={`py-${k}-t`}>
            <h2 class="bg-tile-t" id={`py-${k}-t`}>
              Payé par {PAYER_LABEL[k]}
            </h2>
            <p class="bg-total" data-sum={k}>
              {formatAr(s.byPayer[k])}
            </p>
            <p class="hint">{s.countByPayer[k] ? plural(s.countByPayer[k], 'paiement', 'paiements') : 'Aucun paiement'}</p>
          </section>
        ))}
      </div>
      {gap !== 0 ? (
        <p class="py-gap muted small" data-gap>
          {gap > 0 ? 'Rojo' : 'Orimbato'} a payé {formatAr(Math.abs(gap))} de plus {gap > 0 ? 'qu’Orimbato' : 'que Rojo'}.
        </p>
      ) : null}
    </>
  );
};

// ---------------------------------------------------------------- un poste

const PaymentLine: FC<{ p: BudgetPayment; csrf: string; year: string; isNew: boolean }> = ({ p, csrf, year, isNew }) => {
  const day = formatDay(p.paid_on, year);
  const what = `${formatAr(p.amount)} du ${day} (${PAYER_LABEL[p.payer]})`;
  return (
    <li class={`py-pay${isNew ? ' is-new' : ''}`} id={`paiement-${p.id}`}>
      <time class="py-pay-date" datetime={p.paid_on}>
        {day}
      </time>
      <span class="py-pay-amount">{formatAr(p.amount)}</span>
      <PayerBadge payer={p.payer} />
      <span class="py-pay-note">{p.note}</span>
      {isNew ? (
        <span class="py-saved" role="status">
          Enregistré ✓
        </span>
      ) : null}
      <form
        method="post"
        action={`/admin/budget/paiements/${p.id}/delete`}
        class="py-pay-del"
        data-inplace
        data-confirm={`Supprimer le paiement de ${what} ?`}
      >
        <Csrf token={csrf} />
        <button type="submit" class="py-x" title="Supprimer ce paiement" aria-label={`Supprimer le paiement de ${what}`}>
          ✕
        </button>
      </form>
    </li>
  );
};

interface AddFormProps {
  item: BudgetItem;
  pay: ItemPayment;
  csrf: string;
  today: string;
  v?: PaymentFormValues;
  e?: PaymentFormErrors;
}

const AddForm: FC<AddFormProps> = ({ item, pay, csrf, today, v, e = {} }) => {
  const id = `py-${item.id}`;
  const errors = (['amount', 'paid_on', 'payer', 'note'] as const).filter((k) => e[k]);
  const first = errors[0];
  return (
    <form method="post" action={`/admin/budget/${item.id}/paiements`} class="py-add" data-inplace>
      <Csrf token={csrf} />
      <input type="hidden" name="token" value={crypto.randomUUID()} />
      {/* Bouton par défaut désactivé : la touche Entrée n'enregistre rien tant qu'on n'a pas choisi qui a payé. */}
      <button type="submit" disabled hidden tabindex={-1}></button>
      <div class="py-add-t">Ajouter un paiement</div>
      <div class="py-add-row">
        <input
          type="text"
          name="amount"
          id={`${id}-amount`}
          class="py-amount"
          value={v?.amount ?? ''}
          inputmode="numeric"
          autocomplete="off"
          maxlength={30}
          placeholder="Montant (Ar)"
          aria-label={`Montant payé pour « ${item.label} », en Ariary`}
          aria-invalid={e.amount ? 'true' : undefined}
          autofocus={first === 'amount' ? true : undefined}
        />
        <input
          type="date"
          name="paid_on"
          id={`${id}-date`}
          class="py-date"
          value={v?.paid_on ?? today}
          min={PAYMENT_DATE_MIN}
          aria-label="Date du paiement"
          aria-invalid={e.paid_on ? 'true' : undefined}
          autofocus={first === 'paid_on' ? true : undefined}
        />
        <input
          type="text"
          name="note"
          id={`${id}-note`}
          class="py-note"
          value={v?.note ?? ''}
          maxlength={NOTE_MAX}
          autocomplete="off"
          placeholder="Note (facultatif)"
          aria-label="Note (facultatif)"
          aria-invalid={e.note ? 'true' : undefined}
          autofocus={first === 'note' ? true : undefined}
        />
        <div class={`py-who${e.payer ? ' is-invalid' : ''}`} role="group" aria-label="Payé par">
          <span class="py-who-l">Payé par</span>
          {PAYERS.map((k, i) => (
            <button
              type="submit"
              name="payer"
              value={k}
              class={`btn py-btn py-btn-${k}`}
              autofocus={first === 'payer' && i === 0 ? true : undefined}
            >
              {PAYER_LABEL[k]}
            </button>
          ))}
        </div>
      </div>
      {pay.rest > 0 ? (
        <p class="py-fill-wrap">
          <button type="button" class="py-fill" data-fill={String(pay.rest)} data-target={`${id}-amount`}>
            Reste à payer : {formatAr(pay.rest)}
          </button>
        </p>
      ) : null}
      {errors.length ? (
        <p class="field-error py-err" role="alert">
          {errors.map((k) => e[k]).join(' ')}
        </p>
      ) : null}
    </form>
  );
};

function subLine(item: BudgetItem, people: number): string {
  if (item.kind === 'par_personne') return `${formatAr(item.amount)} × ${people} pers.`;
  return item.detail;
}

interface ItemProps {
  row: PaymentRow;
  csrf: string;
  people: number;
  today: string;
  open: boolean;
  newId: number | null;
  failed: { v: PaymentFormValues; e: PaymentFormErrors } | null;
}

const PaymentItem: FC<ItemProps> = ({ row, csrf, people, today, open, newId, failed }) => {
  const { item, pay, payments } = row;
  const year = today.slice(0, 4);
  const sub = subLine(item, people);
  return (
    <details class={`py-item is-${pay.state}`} id={`poste-${item.id}`} open={open || undefined} data-poste={item.id}>
      <summary class="py-sum">
        <span class="py-name">
          <span class="py-label">{item.label}</span>
          {sub ? <span class="py-sub">{sub}</span> : null}
        </span>
        <span class="py-nums">
          <span class="py-col py-due">
            <span class="py-col-l">À payer</span>
            <span class={pay.due === 0 ? 'muted' : undefined}>{formatAr(pay.due)}</span>
          </span>
          <span class="py-col py-paid">
            <span class="py-col-l">Payé</span>
            <span class={pay.paid === 0 ? 'muted' : undefined}>{formatAr(pay.paid)}</span>
            {pay.due > 0 ? <Bar value={pct(pay.paid, pay.due)} /> : null}
          </span>
          <span class="py-col py-rest">
            <span class="py-col-l">Reste</span>
            <span class={pay.rest === 0 ? 'muted' : undefined}>{formatAr(pay.rest)}</span>
          </span>
        </span>
        <span class="py-state">
          <span class={STATE_BADGE[pay.state]}>{STATE_LABEL[pay.state]}</span>
        </span>
      </summary>
      <div class="py-body">
        {item.kind === 'par_personne' ? (
          <p class="py-info muted small">
            {formatAr(item.amount)} par personne × {plural(people, 'personne', 'personnes')} (estimation) ={' '}
            {formatAr(pay.due)}.{item.detail ? ` ${item.detail}` : ''}
          </p>
        ) : item.detail && sub !== item.detail ? (
          <p class="py-info muted small">{item.detail}</p>
        ) : null}
        {pay.over > 0 ? (
          <p class="py-info py-over small">
            Payé {formatAr(pay.over)} de plus que le montant prévu ({formatAr(pay.due)}).
          </p>
        ) : null}
        {payments.length ? (
          <>
            <ul class="py-pays">
              {payments.map((p) => (
                <PaymentLine p={p} csrf={csrf} year={year} isNew={p.id === newId} />
              ))}
            </ul>
            {pay.byPayer.rojo > 0 && pay.byPayer.orimbato > 0 ? (
              <p class="py-split small muted">
                Rojo {formatAr(pay.byPayer.rojo)} · Orimbato {formatAr(pay.byPayer.orimbato)}
              </p>
            ) : null}
          </>
        ) : (
          <p class="py-none muted small">Aucun paiement pour l’instant.</p>
        )}
        <AddForm item={item} pay={pay} csrf={csrf} today={today} v={failed?.v} e={failed?.e} />
      </div>
    </details>
  );
};

// ---------------------------------------------------------------- historique

const Journal: FC<{ entries: JournalEntry[]; today: string }> = ({ entries, today }) => (
  <section class="bg-section" id="historique" aria-labelledby="historique-t">
    <h2 class="bg-section-t" id="historique-t">
      Historique <span class="muted bg-section-sub">tous les paiements, du plus récent au plus ancien</span>
    </h2>
    <div class="table-wrap">
      <table class="data py-journal">
        <thead>
          <tr>
            <th>Date</th>
            <th>Poste</th>
            <th class="num">Montant</th>
            <th>Payé par</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((p) => (
            <tr>
              <td data-label="Date" class="nowrap">
                <time datetime={p.paid_on}>{formatDay(p.paid_on, today.slice(0, 4))}</time>
              </td>
              <td data-label="Poste" class="py-j-label">
                <a href={`/admin/budget/paiements?open=${p.item_id}#poste-${p.item_id}`}>{p.label}</a>
              </td>
              <td data-label="Montant" class="num">
                {formatAr(p.amount)}
              </td>
              <td data-label="Payé par">
                <PayerBadge payer={p.payer} />
              </td>
              <td data-label="Note" class={p.note ? 'msg' : 'empty-m'}>
                {p.note}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </section>
);

// ---------------------------------------------------------------- page

export interface PaymentsPageProps {
  csrf: string;
  flash?: Flash;
  rows: PaymentRow[];
  summary: PaymentSummary;
  /** Nombre de personnes de l'estimation (montants par personne). */
  people: number;
  /** Date du jour à Madagascar (AAAA-MM-JJ). */
  today: string;
  /** Poste ouvert à l'affichage (après un ajout, une suppression, une erreur ou un lien de l'historique). */
  openId?: number | null;
  /** Paiement qui vient d'être enregistré (mis en évidence). */
  newId?: number | null;
  /** Saisie refusée : poste concerné, valeurs saisies et erreurs. */
  failed?: { itemId: number; v: PaymentFormValues; e: PaymentFormErrors } | null;
  journal: JournalEntry[];
}

export const PaymentsPage: FC<PaymentsPageProps> = ({ csrf, flash, rows, summary, people, today, openId, newId, failed, journal }) => (
  <Layout title="Paiements · Budget" active="budget" csrf={csrf} flash={flash} styles={['/vd/budget.css']} scripts={['/vd/budget.js']}>
    <div class="page-head">
      <h1>Budget</h1>
      <div class="actions">
        <a class="btn btn-sm" href="/admin/budget/paiements.csv">
          Exporter les paiements (CSV)
        </a>
      </div>
    </div>
    <BudgetTabs active="paiements" />

    <Summary s={summary} people={people} />

    <section class="bg-section" id="postes" aria-labelledby="postes-t" data-payments>
      <h2 class="bg-section-t" id="postes-t">
        Par poste{' '}
        <span class="muted bg-section-sub">ouvrez un poste pour voir ses paiements ou en ajouter un</span>
      </h2>
      {rows.length ? (
        <div class="py-list">
          <div class="py-head" aria-hidden="true">
            <span>Poste</span>
            <span>À payer</span>
            <span>Payé</span>
            <span>Reste</span>
            <span></span>
          </div>
          {rows.map((row) => (
            <PaymentItem
              row={row}
              csrf={csrf}
              people={people}
              today={today}
              open={row.item.id === openId || row.item.id === failed?.itemId}
              newId={newId ?? null}
              failed={failed && failed.itemId === row.item.id ? failed : null}
            />
          ))}
        </div>
      ) : (
        <p class="card muted">
          Aucun poste dans le budget. Ajoutez-en dans <a href="/admin/budget#ajouter">Prévisions</a>.
        </p>
      )}
      <p class="hint py-howto">
        Pour enregistrer un paiement : ouvrez le poste, indiquez le montant (la date du jour est déjà remplie), puis
        cliquez sur <b>Rojo</b> ou <b>Orimbato</b> selon qui a payé. Les montants par personne sont calculés avec
        l’estimation ({plural(people, 'personne', 'personnes')}). Une erreur ? Supprimez le paiement (✕) et saisissez-le
        à nouveau.
      </p>
    </section>

    {journal.length ? <Journal entries={journal} today={today} /> : null}
  </Layout>
);
