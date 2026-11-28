-- Migration 007 — "Chamar a dona": o bot passa a conversa pra ela
-- Rodar DEPOIS da 006:
--   psql "$DATABASE_URL" -f server/migrations/007_handoff.sql
--
-- Quando a cliente pede pra falar com a dona, ou pergunta algo que o bot não
-- resolve, a API avisa a dona no WhatsApp (com link pra responder direto) e o
-- bot fica em silêncio SÓ naquela conversa por um tempo (paused_until). As
-- outras clientes continuam sendo atendidas. handoffs alimenta o fechamento
-- das 19h ("perguntas de clientes hoje").

BEGIN;

ALTER TABLE bot_sessions ADD COLUMN IF NOT EXISTS paused_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS handoffs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   INT  NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone       TEXT NOT NULL,
  client_name TEXT,
  question    TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_handoffs_tenant_created ON handoffs (tenant_id, created_at);

ALTER TABLE handoffs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rls_handoffs ON handoffs;
CREATE POLICY rls_handoffs ON handoffs USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);

COMMIT;
