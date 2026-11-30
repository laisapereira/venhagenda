-- Migration 008 — Sinal por PIX manual (chave do banco da dona) + comprovante
-- Rodar DEPOIS da 007:
--   psql "$DATABASE_URL" -f server/migrations/008_pix_manual_receipt.sql
--
-- Pra quem não pode usar Mercado Pago: a cliente faz PIX pra chave da dona e
-- manda o comprovante pro bot. Um modelo de visão (n8n) lê o comprovante e a
-- API confere recebedor, valor, data e o ID da transação (E2E) — que não pode
-- ser reaproveitado. Sem API do banco não dá pra provar que o PIX caiu, então a
-- dona recebe cada confirmação pra conferir no extrato.
--
-- De carona: colunas do "esqueci minha senha" em users (código pelo WhatsApp).

BEGIN;

-- ── tenants: modo do sinal ────────────────────────────────────────────────────
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS payment_mode      TEXT NOT NULL DEFAULT 'mercadopago',
  ADD COLUMN IF NOT EXISTS pix_key           TEXT,
  ADD COLUMN IF NOT EXISTS pix_receiver_name TEXT;   -- como aparece no comprovante

ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_payment_mode_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_payment_mode_check
  CHECK (payment_mode IN ('mercadopago', 'pix_manual'));

-- Manual depende da dona conferir: prazo pode ir até 4h (Mercado Pago segue 5–30 na API)
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_payment_timeout_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_payment_timeout_check
  CHECK (payment_timeout_min BETWEEN 5 AND 240);

-- ── payments: dados do comprovante ────────────────────────────────────────────
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS verified_by    TEXT,          -- webhook | receipt | owner
  ADD COLUMN IF NOT EXISTS receipt_e2e    TEXT,          -- ID da transação PIX (E2E)
  ADD COLUMN IF NOT EXISTS receipt_payer  TEXT,
  ADD COLUMN IF NOT EXISTS receipt_amount NUMERIC(10,2),
  ADD COLUMN IF NOT EXISTS receipt_paid_at TIMESTAMPTZ;

-- Um comprovante vale uma vez só, em qualquer estúdio
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_receipt_e2e ON payments (upper(receipt_e2e))
  WHERE receipt_e2e IS NOT NULL;

-- ── users: "esqueci minha senha" (código de 6 dígitos no WhatsApp de avisos) ──
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS reset_code_hash  TEXT,
  ADD COLUMN IF NOT EXISTS reset_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reset_attempts   INT NOT NULL DEFAULT 0;

COMMIT;
