-- Migration 009 — Banco onde a dona recebe o PIX (conferência do comprovante)
-- Rodar DEPOIS da 008:
--   psql -v ON_ERROR_STOP=1 -f server/migrations/009_pix_bank.sql -d "$DATABASE_URL"
--
-- O comprovante é gerado pelo banco de quem paga, mas todo banco mostra o
-- destino: nome, instituição e (às vezes mascarada) a chave. A API passa a
-- conferir a instituição e a chave lidas além do nome, valor, data e ID E2E.

BEGIN;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS pix_bank TEXT;   -- ex: "Nubank" (aceita "Nu Pagamentos S.A.")

COMMIT;
