-- 010: telefone celular sempre com o 9 (55 + DDD + 9 dígitos)
--
-- Contas antigas de WhatsApp chegam pelo webhook SEM o 9 (557193022817), mas no site a
-- cliente digita COM o 9 (5571993022817). A API agora completa o 9 (normalizeBRPhone);
-- esta migration acerta o que já foi gravado sem ele.
--
-- Celular = primeiro dígito do número local entre 6 e 9 (fixo começa com 2–5, fica igual).
-- Se a mesma pessoa existe nos dois formatos, junta tudo no registro COM o 9.
--
-- Rodar: psql "$DATABASE_URL" -f server/migrations/010_phone_nono_digito.sql
-- Rodar ANTES de subir o código que depende dela. Idempotente.

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.com9(p TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN length(p) = 12 AND p LIKE '55%' AND substr(p, 5, 1) IN ('6','7','8','9')
              THEN substr(p, 1, 4) || '9' || substr(p, 5) ELSE p END
$$;

-- 1) mesma pessoa nos dois formatos → junta no registro com o 9
CREATE TEMP TABLE pares ON COMMIT DROP AS
  SELECT o.id AS velho, n.id AS novo
    FROM customers o JOIN customers n ON n.phone = pg_temp.com9(o.phone)
   WHERE pg_temp.com9(o.phone) <> o.phone;

UPDATE appointments a SET customer_id = p.novo FROM pares p WHERE a.customer_id = p.velho;
UPDATE messages     m SET customer_id = p.novo FROM pares p WHERE m.customer_id = p.velho;
UPDATE customers n
   SET tenant_ids = ARRAY(SELECT DISTINCT unnest(n.tenant_ids || o.tenant_ids) ORDER BY 1),
       broadcast_opt_out = n.broadcast_opt_out OR o.broadcast_opt_out
  FROM pares p JOIN customers o ON o.id = p.velho
 WHERE n.id = p.novo;
DELETE FROM customers c USING pares p WHERE c.id = p.velho;

-- 2) o resto: só acrescenta o 9
UPDATE customers SET phone = pg_temp.com9(phone) WHERE pg_temp.com9(phone) <> phone;

-- 3) conversa do bot (chave tenant+phone): se já existe com o 9, descarta a antiga
DELETE FROM bot_sessions s
 WHERE pg_temp.com9(s.phone) <> s.phone
   AND EXISTS (SELECT 1 FROM bot_sessions x WHERE x.tenant_id = s.tenant_id AND x.phone = pg_temp.com9(s.phone));
UPDATE bot_sessions SET phone = pg_temp.com9(phone) WHERE pg_temp.com9(phone) <> phone;

-- 4) histórico (sem unicidade por telefone)
UPDATE messages SET phone = pg_temp.com9(phone) WHERE pg_temp.com9(phone) <> phone;
UPDATE handoffs SET phone = pg_temp.com9(phone) WHERE pg_temp.com9(phone) <> phone;

COMMIT;
