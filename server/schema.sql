-- venhagenda — Schema PostgreSQL (instalações novas)
-- Execute: psql "postgresql://user:pass@localhost:5434/evolution" -f server/schema.sql
-- Em produção: montado em /docker-entrypoint-initdb.d/ para rodar automaticamente
-- Bancos existentes: usar server/migrations/ (001..009), nunca este arquivo.
--
-- Nomenclatura B2B2C:
--   tenants   = o B  (a empreendedora/estúdio, dona da agenda)
--   users     = login administrativo da dona do estúdio
--   customers = o C  (cliente final que agenda) — GLOBAL, vinculada a N tenants

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ── tenants ──────────────────────────────────────────────────
-- plan: 'free'    = trial (5 agendamentos ou 30 dias, o que vier primeiro;
--                   limite de agendamentos é derivado por COUNT em appointments)
--       'basic'   = plano de entrada, número central compartilhado (instância via env)
--       'premium' = whatsapp_instance própria (número dedicado)
-- trial_ends_at NULL = sem trial ativo (plano pago ou trial encerrado)
CREATE TABLE IF NOT EXISTS tenants (
  id                 SERIAL PRIMARY KEY,
  name               TEXT NOT NULL,
  slug               TEXT NOT NULL UNIQUE,
  address            TEXT,
  plan               TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'basic', 'premium')),
  trial_ends_at      TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '30 days'),
  whatsapp_instance  TEXT UNIQUE,
  work_days          TEXT NOT NULL DEFAULT '1,2,3,4,5',  -- ISO dow CSV (1=seg..7=dom)
  work_start         TIME NOT NULL DEFAULT '09:00',
  work_end           TIME NOT NULL DEFAULT '18:00',
  notification_phone TEXT,                               -- avisos pra dona (55+DDD+numero)
  lunch_start        TIME,                               -- almoço: some dos horários livres
  lunch_end          TIME,
  allow_reschedule   BOOLEAN NOT NULL DEFAULT false,     -- cliente pode remarcar sozinha?
  deposit_percent    INT     NOT NULL DEFAULT 0,         -- sinal via PIX (0 = sem sinal)
  payment_timeout_min INT    NOT NULL DEFAULT 30,        -- prazo pra pagar o sinal (MP 5–30, manual até 240)
  payment_mode       TEXT    NOT NULL DEFAULT 'mercadopago',  -- mercadopago | pix_manual
  pix_key            TEXT,                               -- pix_manual: chave do banco da dona
  pix_receiver_name  TEXT,                               -- pix_manual: nome como sai no comprovante
  pix_bank           TEXT,                               -- pix_manual: banco onde recebe (opcional, conferido no comprovante)
  mp_access_token_enc   TEXT,                            -- Mercado Pago, cifrado (lib/secrets.ts)
  mp_webhook_secret_enc TEXT,
  broadcast_enabled  BOOLEAN NOT NULL DEFAULT false,     -- transmissão semanal (segunda)
  broadcast_note     TEXT,                               -- recado opcional da dona
  created_at         TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT tenants_lunch_check CHECK (
    (lunch_start IS NULL AND lunch_end IS NULL)
    OR (lunch_start IS NOT NULL AND lunch_end IS NOT NULL AND lunch_start < lunch_end)),
  CONSTRAINT tenants_deposit_check CHECK (deposit_percent BETWEEN 0 AND 100),
  CONSTRAINT tenants_payment_timeout_check CHECK (payment_timeout_min BETWEEN 5 AND 240),
  CONSTRAINT tenants_payment_mode_check CHECK (payment_mode IN ('mercadopago', 'pix_manual'))
);

-- ── users (login admin da dona do estúdio) ───────────────────
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  tenant_id     INT          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email         VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT         NOT NULL,
  -- "esqueci minha senha": código de 6 dígitos enviado ao notification_phone do tenant
  reset_code_hash  TEXT,
  reset_expires_at TIMESTAMPTZ,
  reset_attempts   INT         NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ  DEFAULT NOW()
);

-- ── services ─────────────────────────────────────────────────
-- Seed feito pelo endpoint /api/auth/setup após criar o tenant
-- reminder_days_before: quantos dias antes do horário a cliente recebe lembrete
CREATE TABLE IF NOT EXISTS services (
  id                   SERIAL PRIMARY KEY,
  tenant_id            INT           NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                 TEXT          NOT NULL,
  duration             INT           NOT NULL,
  price                NUMERIC(10,2) NOT NULL,
  color                TEXT          NOT NULL DEFAULT '#C4956A',
  emoji                TEXT          NOT NULL DEFAULT '💅',
  slug                 TEXT,
  active               BOOLEAN       NOT NULL DEFAULT true,
  reminder_days_before INT           NOT NULL DEFAULT 1 CHECK (reminder_days_before >= 0),
  created_at           TIMESTAMPTZ   DEFAULT NOW()
);

-- ── customers (globais — a mesma pessoa em N tenants) ────────
-- Zero login, zero senha (posicionamento do produto): identificação é
-- sempre pelo telefone (lookup sempre retorna 200, anti-enumeração)
CREATE TABLE IF NOT EXISTS customers (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT  NOT NULL,
  phone      TEXT  NOT NULL UNIQUE,
  tenant_ids INT[] NOT NULL,
  broadcast_opt_out BOOLEAN NOT NULL DEFAULT false,  -- respondeu SAIR na transmissão
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_customers_tenant_ids ON customers USING GIN (tenant_ids);

-- ── appointments ─────────────────────────────────────────────
-- services: snapshot JSONB [{id, name, price, duration, emoji, color}] congelado
-- no momento do booking — histórico não muda se o serviço mudar depois.
-- reminder_date = date - max(reminder_days_before dos serviços escolhidos)
-- status 'pending' = aguardando o sinal via PIX (ver payments); ocupa o horário
-- até pagar ou o prazo vencer (cron cancela e libera)
CREATE TABLE IF NOT EXISTS appointments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      INT   NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id    UUID  NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  services       JSONB NOT NULL,
  total_price    NUMERIC(10,2) NOT NULL,
  total_duration INT   NOT NULL,
  date           DATE  NOT NULL,
  start_time     TIME  NOT NULL,
  end_time       TIME  NOT NULL,
  status         TEXT  NOT NULL DEFAULT 'confirmed'
                   CHECK (status IN ('pending','confirmed','cancelled','completed')),
  created_via    TEXT  NOT NULL DEFAULT 'panel'
                   CHECK (created_via IN ('panel','bot','api','website')),
  reminder_date  DATE  NOT NULL,
  reminder_sent  BOOLEAN NOT NULL DEFAULT false,
  notes          TEXT,
  deposit_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ DEFAULT NOW(),
  updated_at     TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_appointments_tenant_date ON appointments (tenant_id, date);
CREATE INDEX IF NOT EXISTS idx_appointments_reminder    ON appointments (reminder_date) WHERE NOT reminder_sent;

-- ── time_blocks (bloqueio manual de agenda, intervalo de datas) ──
CREATE TABLE IF NOT EXISTS time_blocks (
  id         SERIAL PRIMARY KEY,
  tenant_id  INT  NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  start_date DATE NOT NULL,
  end_date   DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time   TIME NOT NULL,
  reason     TEXT NOT NULL DEFAULT 'Bloqueado',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ── messages (tabela-fato: histórico completo WhatsApp) ──────
-- Outbound: gravadas por server/src/lib/whatsapp.ts a cada envio via UazAPI.
-- Inbound: gravadas por POST /api/bot/context (chamado pelo n8n) — external_id
-- + instance têm UNIQUE parcial para dedupe de webhook.
CREATE TABLE IF NOT EXISTS messages (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         INT  NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id       UUID REFERENCES customers(id)    ON DELETE SET NULL,
  appointment_id    UUID REFERENCES appointments(id) ON DELETE SET NULL,
  reply_to_id       UUID REFERENCES messages(id)     ON DELETE SET NULL,
  phone             TEXT NOT NULL,
  direction         TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  kind              TEXT NOT NULL DEFAULT 'bot'
                      CHECK (kind IN ('bot', 'notification', 'reminder', 'summary', 'broadcast')),
  body              TEXT NOT NULL,
  whatsapp_instance TEXT,
  external_id       TEXT,           -- id da mensagem no UazAPI
  status            TEXT NOT NULL DEFAULT 'sent'
                      CHECK (status IN ('queued', 'sent', 'delivered', 'read', 'failed')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_history ON messages (tenant_id, phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_appt    ON messages (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_external ON messages (whatsapp_instance, external_id)
  WHERE external_id IS NOT NULL;

-- ── bot_sessions ─────────────────────────────────────────────
-- Estado da conversa do bot. Só a API lê/escreve (rotas /api/bot/*);
-- o fluxo n8n não faz SQL direto.
CREATE TABLE IF NOT EXISTS bot_sessions (
  tenant_id  INT          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone      VARCHAR(20)  NOT NULL,
  push_name  VARCHAR(100) NOT NULL DEFAULT '',
  intent     VARCHAR(20)  NOT NULL DEFAULT 'none',
  step       VARCHAR(30)  NOT NULL DEFAULT 'INIT',
  data       JSONB        NOT NULL DEFAULT '{}',
  history    JSONB        NOT NULL DEFAULT '[]',
  paused_until TIMESTAMPTZ,                -- bot em silêncio nesta conversa (dona assumiu)
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (tenant_id, phone)
);

-- ── payments (sinal via PIX — Mercado Pago ou PIX manual) ────
-- 1 cobrança por agendamento. external_id UNIQUE = idempotência do webhook.
-- provider 'pix_manual': confirmado por comprovante (receipt_*) ou pela dona.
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
  verified_by    TEXT,                     -- webhook | receipt | owner
  receipt_e2e    TEXT,                     -- pix_manual: ID da transação lido do comprovante
  receipt_payer  TEXT,
  receipt_amount NUMERIC(10,2),
  receipt_paid_at TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Um comprovante vale uma vez só, em qualquer estúdio
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_receipt_e2e ON payments (upper(receipt_e2e)) WHERE receipt_e2e IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_external ON payments (provider, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_pending ON payments (expires_at) WHERE status = 'pending';

-- ── handoffs (perguntas que o bot passou pra dona responder) ──
CREATE TABLE IF NOT EXISTS handoffs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   INT  NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone       TEXT NOT NULL,
  client_name TEXT,
  question    TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_handoffs_tenant_created ON handoffs (tenant_id, created_at);

-- ── broadcast_runs (transmissão semanal: 1 envio por tenant/semana) ──
CREATE TABLE IF NOT EXISTS broadcast_runs (
  tenant_id  INT  NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  week_start DATE NOT NULL,
  recipients INT  NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, week_start)
);

-- ── trigger: updated_at ──────────────────────────────────────
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;

DROP TRIGGER IF EXISTS appointments_updated_at ON appointments;
CREATE TRIGGER appointments_updated_at
  BEFORE UPDATE ON appointments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS payments_updated_at ON payments;
CREATE TRIGGER payments_updated_at
  BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS bot_sessions_updated_at ON bot_sessions;
CREATE TRIGGER bot_sessions_updated_at
  BEFORE UPDATE ON bot_sessions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── view: appointments_full ──────────────────────────────────
-- service_* (singular) = derivados do 1º serviço do snapshot — contrato HTTP legado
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

-- ── function: available_slots ────────────────────────────────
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

-- ── Row Level Security (RLS) ──────────────────────────────────
-- Isola dados por tenant_id. A política é permissiva quando app.tenant_id
-- não está definido na sessão (rotas públicas/bot). Para rotas admin, o
-- middleware define: SET app.tenant_id = '<id>'

ALTER TABLE users         ENABLE ROW LEVEL SECURITY;
ALTER TABLE services      ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers     ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments  ENABLE ROW LEVEL SECURITY;
ALTER TABLE time_blocks   ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages      ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments      ENABLE ROW LEVEL SECURITY;
ALTER TABLE handoffs      ENABLE ROW LEVEL SECURITY;

CREATE POLICY rls_users         ON users         USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);
CREATE POLICY rls_services      ON services      USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);
CREATE POLICY rls_appointments  ON appointments  USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);
CREATE POLICY rls_time_blocks   ON time_blocks   USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);
CREATE POLICY rls_payments      ON payments      USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);
CREATE POLICY rls_handoffs      ON handoffs      USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);
CREATE POLICY rls_messages      ON messages      USING (current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)='' OR tenant_id=current_setting('app.tenant_id',TRUE)::INT);
CREATE POLICY rls_customers     ON customers     USING (
  current_setting('app.tenant_id',TRUE) IS NULL OR current_setting('app.tenant_id',TRUE)=''
  OR tenant_ids @> ARRAY[current_setting('app.tenant_id',TRUE)::INT]
);
