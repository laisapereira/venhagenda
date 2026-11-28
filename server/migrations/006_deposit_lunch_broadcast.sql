-- Migration 006 — Sinal via PIX, almoço, remarcação opcional, transmissão semanal
-- Rodar DEPOIS da 005:
--   psql "$DATABASE_URL" -f server/migrations/006_deposit_lunch_broadcast.sql
--
-- O que muda:
--   1. tenants: horário de almoço, remarcação on/off, % de sinal + prazo de
--      pagamento, credenciais Mercado Pago (cifradas pela API), transmissão.
--   2. payments: cobrança PIX por agendamento (idempotência do webhook).
--   3. appointments.deposit_amount; status 'pending' = aguardando sinal.
--   4. customers.broadcast_opt_out (cliente respondeu SAIR).
--   5. messages: kind 'broadcast' + broadcast_runs (1 envio por semana).
--   6. bot_sessions.studio_id → tenant_id: o fluxo n8n novo não faz mais SQL
--      direto, só chama /api/bot/*, então a exceção de nomenclatura acabou.
--   7. Lembrete passa a ser 1 dia antes (default e agendamentos futuros).
--   8. available_slots respeita almoço e não oferece horário que já passou.

BEGIN;

-- ── 1. tenants ────────────────────────────────────────────────────────────────
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS lunch_start           TIME,
  ADD COLUMN IF NOT EXISTS lunch_end             TIME,
  ADD COLUMN IF NOT EXISTS allow_reschedule      BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deposit_percent       INT     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_timeout_min   INT     NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS mp_access_token_enc   TEXT,
  ADD COLUMN IF NOT EXISTS mp_webhook_secret_enc TEXT,
  ADD COLUMN IF NOT EXISTS broadcast_enabled     BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS broadcast_note        TEXT;

ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_lunch_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_lunch_check CHECK (
  (lunch_start IS NULL AND lunch_end IS NULL)
  OR (lunch_start IS NOT NULL AND lunch_end IS NOT NULL AND lunch_start < lunch_end)
);
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_deposit_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_deposit_check CHECK (deposit_percent BETWEEN 0 AND 100);
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_payment_timeout_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_payment_timeout_check CHECK (payment_timeout_min BETWEEN 5 AND 30);

-- ── 2. payments ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS payments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      INT  NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  appointment_id UUID NOT NULL UNIQUE REFERENCES appointments(id) ON DELETE CASCADE,
  provider       TEXT NOT NULL DEFAULT 'mercadopago',
  external_id    TEXT,
  amount         NUMERIC(10,2) NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','approved','expired','cancelled','refund_needed','failed')),
  pix_qr_code    TEXT,
  pix_qr_base64  TEXT,
  ticket_url     TEXT,
  expires_at     TIMESTAMPTZ NOT NULL,
  paid_at        TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_external ON payments (provider, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_pending ON payments (expires_at) WHERE status = 'pending';

DROP TRIGGER IF EXISTS payments_updated_at ON payments;
CREATE TRIGGER payments_updated_at BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rls_payments ON payments;
CREATE POLICY rls_payments ON payments USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);

-- ── 3. appointments ───────────────────────────────────────────────────────────
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS deposit_amount NUMERIC(10,2) NOT NULL DEFAULT 0;

-- ── 4. customers ──────────────────────────────────────────────────────────────
ALTER TABLE customers ADD COLUMN IF NOT EXISTS broadcast_opt_out BOOLEAN NOT NULL DEFAULT false;

-- ── 5. messages + broadcast_runs ──────────────────────────────────────────────
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_kind_check;
ALTER TABLE messages ADD CONSTRAINT messages_kind_check
  CHECK (kind IN ('bot', 'notification', 'reminder', 'summary', 'broadcast'));

CREATE TABLE IF NOT EXISTS broadcast_runs (
  tenant_id  INT  NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  week_start DATE NOT NULL,
  recipients INT  NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, week_start)
);

-- ── 6. bot_sessions.studio_id → tenant_id ─────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'bot_sessions' AND column_name = 'studio_id') THEN
    ALTER TABLE bot_sessions RENAME COLUMN studio_id TO tenant_id;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_sessions_studio_id_fkey') THEN
    ALTER TABLE bot_sessions RENAME CONSTRAINT bot_sessions_studio_id_fkey TO bot_sessions_tenant_id_fkey;
  END IF;
END $$;

-- ── 7. Lembrete 1 dia antes ───────────────────────────────────────────────────
ALTER TABLE services ALTER COLUMN reminder_days_before SET DEFAULT 1;
UPDATE services SET reminder_days_before = 1 WHERE reminder_days_before = 2;
UPDATE appointments SET reminder_date = date - 1
 WHERE NOT reminder_sent AND date >= CURRENT_DATE AND reminder_date < date - 1;

-- ── 8. available_slots: almoço + horários passados ────────────────────────────
CREATE OR REPLACE FUNCTION available_slots(p_date DATE, p_service_id INT, p_tenant_id INT, p_duration INT DEFAULT NULL)
RETURNS TABLE(slot_time TIME)
LANGUAGE plpgsql AS $$
DECLARE
  v_duration INT; v_dow INT; v_work_days TEXT;
  v_work_start TIME; v_work_end TIME; v_lunch_start TIME; v_lunch_end TIME;
  v_now TIMESTAMP; v_slot TIME; v_end TIME;
BEGIN
  v_now := NOW() AT TIME ZONE 'America/Sao_Paulo';
  IF p_date < v_now::DATE THEN RETURN; END IF;

  v_dow := EXTRACT(ISODOW FROM p_date);

  SELECT work_days, work_start, work_end, lunch_start, lunch_end
    INTO v_work_days, v_work_start, v_work_end, v_lunch_start, v_lunch_end
  FROM tenants WHERE id = p_tenant_id;
  IF NOT FOUND THEN RETURN; END IF;

  IF NOT (v_dow::TEXT = ANY(string_to_array(v_work_days, ','))) THEN RETURN; END IF;

  IF p_duration IS NOT NULL THEN
    v_duration := p_duration;
  ELSE
    SELECT duration INTO v_duration FROM services
      WHERE id = p_service_id AND tenant_id = p_tenant_id AND active = true;
    IF v_duration IS NULL THEN RETURN; END IF;
  END IF;

  v_slot := v_work_start;
  LOOP
    v_end := v_slot + (v_duration || ' minutes')::INTERVAL;
    EXIT WHEN v_end > v_work_end OR v_end <= v_slot;  -- <= protege contra virada da meia-noite

    IF NOT (p_date = v_now::DATE AND v_slot <= v_now::TIME)
       AND NOT (v_lunch_start IS NOT NULL AND v_slot < v_lunch_end AND v_end > v_lunch_start)
       AND NOT EXISTS (
         SELECT 1 FROM appointments
         WHERE date = p_date AND tenant_id = p_tenant_id
           AND status <> 'cancelled'
           AND start_time < v_end AND end_time > v_slot
       ) AND NOT EXISTS (
         SELECT 1 FROM time_blocks
         WHERE p_date BETWEEN start_date AND end_date
           AND tenant_id = p_tenant_id
           AND start_time < v_end AND end_time > v_slot
       ) THEN
      slot_time := v_slot; RETURN NEXT;
    END IF;

    v_slot := v_slot + '30 minutes'::INTERVAL;
  END LOOP;
END;
$$;

-- appointments_full ganha deposit_amount (usado nos resumos)
CREATE OR REPLACE VIEW appointments_full AS
SELECT
  a.id, a.tenant_id, a.date, a.start_time, a.end_time, a.status,
  a.reminder_sent, a.reminder_date, a.created_via, a.created_at, a.notes,
  c.name  AS client_name,
  c.phone AS client_phone,
  a.services, a.total_price, a.total_duration,
  (a.services->0->>'id')::INT AS service_id,
  a.services->0->>'name'      AS service_name,
  a.services->0->>'color'     AS service_color,
  a.services->0->>'emoji'     AS service_emoji,
  (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
     FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS all_service_names,
  a.deposit_amount
FROM appointments a
JOIN customers c ON c.id = a.customer_id;

COMMIT;
