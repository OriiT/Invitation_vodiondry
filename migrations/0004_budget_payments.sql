-- Suivi des paiements du budget (Budget → Paiements) : pour chaque poste, ce qui a été payé ou avancé, quand,
-- et par qui (Rojo ou Orimbato). Montants en Ariary (nombres entiers > 0), date du paiement AAAA-MM-JJ.

CREATE TABLE budget_payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     INTEGER NOT NULL REFERENCES budget_items(id) ON DELETE CASCADE,
  amount      INTEGER NOT NULL CHECK (amount > 0),
  paid_on     TEXT    NOT NULL,
  payer       TEXT    NOT NULL CHECK (payer IN ('rojo', 'orimbato')),
  note        TEXT    NOT NULL DEFAULT '',
  -- Jeton du formulaire de saisie : un double clic sur « Rojo » ou « Orimbato » n'enregistre le paiement qu'une fois.
  form_token  TEXT    NULL UNIQUE,
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_budget_payments_item ON budget_payments (item_id, paid_on, id);
