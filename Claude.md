# CLAUDE.md — venhagenda · Handoff para Claude Code

> Este arquivo é lido automaticamente pelo Claude Code no início de cada sessão.
> Última atualização: reflete o estado real do código em 2026-11 (migration 006: sinal via PIX, almoço, remarcação opcional, transmissão semanal, bot híbrido n8n + API). Ver "Como isso diverge do plano original" no fim.

---

## Contexto do projeto

**venhagenda** é um sistema de agendamento multi-tenant (SaaS) para profissionais de estética (manicures, etc.), com três partes integradas:

1. **Página de agendamento pública** (`/book/:slug`) — cliente agenda sozinha
2. **Painel admin** (`/:slug/admin`) — cada estúdio vê sua própria agenda
3. **Bot do WhatsApp + notificações automáticas** — UazAPI; o n8n cuida do canal e da IA, a API das regras (ver "Arquitetura híbrida")

O primeiro cliente/piloto do sistema é uma **manicure**, mas a arquitetura já é multi-tenant: qualquer estúdio novo se cadastra em `/setup` e ganha seu próprio slug, serviços e configuração.

---

## Stack real (não é mais o plano original com Supabase)

| Camada | Tecnologia |
|---|---|
| Frontend | React 19 + Vite + TypeScript + react-router-dom v7 |
| Backend | **Express + TypeScript próprio** (`/server`), rodando com `tsx` |
| Banco de dados | **PostgreSQL self-hosted** via Docker (`pg` puro, sem ORM, sem Supabase) |
| Auth admin | JWT (`jsonwebtoken`) + bcrypt, emitido por `/api/auth/login` |
| Auth cliente | lookup só por telefone — **zero login, zero senha** (posicionamento do produto) |
| Bot WhatsApp | **UazAPI** (não é mais Evolution API) |
| Automação | n8n (self-hosted) — **só canal + IA** (webhook UazAPI, áudio → texto, LLM, transmissão). Fluxos em `/n8n/*.json`, chamam `/api/bot/*` |
| Pagamento | **Mercado Pago PIX** (sinal), token por estúdio cifrado (AES-256-GCM, `SECRETS_KEY`) — `server/src/lib/mercadopago.ts` |
| Testes | `server/test/integration.test.ts` (node:test + Postgres descartável; Mercado Pago e UazAPI simulados) |
| Lembretes/resumos | **cron nativo no backend** (`node-cron`, ver `server/src/lib/scheduledNotifs.ts`) — não depende do n8n |
| Deploy | Docker Compose (`docker-compose.yaml`): postgres, n8n, redis, studio-api, studio-frontend |

`@supabase/supabase-js` ainda está no `package.json` do frontend mas **não é mais usado** — o frontend fala com a API Express própria via `src/lib/api.ts` (`fetch('/api/...')`), não com Supabase diretamente.

---

## Multi-tenancy e nomenclatura B2B2C

Nomenclatura das tabelas (desde a migration 003):
- `tenants` (era `studios`) = o **B** — a empreendedora/estúdio dona da agenda. Tem `plan` (`free`/`basic`/`premium`) e `trial_ends_at`: tenant novo nasce `free` (trial de 5 agendamentos ou 30 dias, o que vier primeiro — o limite de agendamentos é derivado por COUNT); `basic` = plano de entrada com número WhatsApp central compartilhado; `premium` = número dedicado (`whatsapp_instance` própria, setup pago + sustentação mensal).
- `users` (era `admins`) = login administrativo da dona do estúdio.
- `customers` (era `clients`) = o **C** — cliente final. É **global** (phone UNIQUE) com `tenant_ids INT[]` — a mesma pessoa não duplica entre estúdios; agendar num estúdio novo faz `array_append` do tenant.
- `studio_config`/`tenant_config` **não existe mais** (migration 005): as 4 configs viraram colunas tipadas em `tenants` (`work_days`, `work_start`, `work_end`, `notification_phone`).
- `bot_sessions` usa `tenant_id` desde a migration 006 (antes era `studio_id`, porque o fluxo n8n antigo fazia SQL direto nela). Hoje só a API lê/escreve essa tabela.
- **Contrato HTTP não mudou**: paths `/api/...`, bodies (`studio`, `studio_name`) e chaves JSON de resposta (`studio_name`, `service_id`, `all_services`...) continuam com os nomes antigos — n8n e frontend dependem deles. Só o interno (SQL, variáveis TS, claims JWT `tenant_id`/`tenant_slug`) foi renomeado.

- **RLS no Postgres** isola dados por `tenant_id`. O middleware `requireAuth` (`server/src/middleware/auth.ts`) faz `SET app.tenant_id` na sessão do pool logo após validar o JWT (aceita claims legados `studio_id` de tokens antigos). Em `customers` a policy usa `tenant_ids @> ARRAY[...]`.
- Onboarding de estúdio novo: `POST /api/auth/setup` (rota `/setup` no frontend) — cria `tenants` (horário de trabalho vem dos DEFAULTs das colunas) + `users` + os 5 serviços padrão (seed).
- Rotas do admin são sempre prefixadas por slug: `/:slug/admin`, `/:slug/admin/services`.
- Rota pública de agendamento: `/book/:slug`.

---

## Regras de negócio — serviços padrão (seed no setup)

| id | Serviço | Duração | Preço |
|----|---------|---------|-------|
| 1 | Esmaltação Completa | 90 min | R$ 40 |
| 2 | Pé Normal | 40 min | R$ 25 |
| 3 | Mão Normal | 45 min | R$ 20 |
| 4 | Banho de Gel | 150 min (2h30) | R$ 80 |
| 5 | Alongamento em Gel | 180 min (3h) | R$ 120 |

Cada estúdio pode editar/adicionar serviços depois via `/:slug/admin/services` — isso não é mais fixo globalmente, é só o seed inicial.

### Horários de funcionamento
- Configurável por estúdio nas colunas `tenants.work_days` (ISO: 1=seg … 7=dom), `work_start`/`work_end` (DEFAULT: seg–sex, 09:00–18:00), slots de 30 min.
- **Almoço**: `tenants.lunch_start`/`lunch_end` (ambos NULL = sem almoço).
- A function `available_slots(p_date, p_service_id, p_tenant_id, p_duration)` no Postgres (`server/schema.sql`) respeita dias/horário, almoço, `time_blocks` (bloqueios manuais), conflitos e **não oferece horário que já passou** (fuso America/Sao_Paulo).
- **Todas as regras de agendamento ficam em `server/src/lib/booking.ts`** (`createBooking`), usado pelo site, painel, API e bot. Fora do painel, o horário precisa estar em `available_slots`. `created_via: 'panel'` só vale com JWT da dona (encaixe fora da grade, sem sinal) — middleware `optionalAdmin`.
- Um agendamento pode ter **múltiplos serviços**: coluna `appointments.services JSONB` — snapshot `[{id, name, price, duration, emoji, color}]` **congelado no momento do booking** (mudar o preço do serviço depois não altera o histórico). `total_price` e `total_duration` são persistidos. Não existe mais `appointments.service_id` nem a tabela `appointment_services`; o `service_id` do JSON de resposta é derivado do 1º item do snapshot.
- Cada serviço tem `reminder_days_before` (**default 1** desde a migration 006): quantos dias antes a cliente recebe o lembrete. No booking, `appointments.reminder_date = date - max(reminder_days_before dos serviços escolhidos)`.

### Sinal via PIX (Mercado Pago)
- Por estúdio: `tenants.deposit_percent` (0 = sem sinal) e `payment_timeout_min` (5–30). Só cobra se o Mercado Pago estiver conectado (`mp_access_token_enc`).
- Com sinal, o agendamento nasce `status = 'pending'` (ocupa o horário) + linha em `payments` com o PIX copia e cola. A dona só é avisada quando o sinal cai.
- Webhook: `POST /api/payments/mercadopago/webhook?tenant=SLUG`. O corpo **nunca** é confiado: a API busca o pagamento no MP com o token do estúdio; valida `x-signature` se o estúdio cadastrou a assinatura secreta. Idempotente (`applyProviderPayment`).
- Cron a cada minuto (`expireOverduePayments`): prazo vencido → consulta o MP mais uma vez (webhook perdido) → senão cancela o agendamento, cancela a cobrança no MP e avisa a cliente. Pagou depois do prazo: reconfirma se o horário ainda está livre; se não, `payments.status = 'refund_needed'` e a dona é avisada pra devolver.

### Sinal por PIX manual + comprovante (migration 008)
- Pra quem não usa Mercado Pago (a piloto não quer MP): `tenants.payment_mode = 'pix_manual'` + `pix_key` + `pix_receiver_name` (+ `pix_bank`, migration 009). Prazo até 240 min (MP: 5–30). Painel: ⚙️ → Sinal via PIX → "PIX na minha chave".
- **Sem API do banco, ninguém prova que o PIX caiu** — comprovante é imagem. A IA confere consistência; a dona fica de reserva. Dois modos, escolhidos por `OPENAI_API_KEY` (`receiptReaderEnabled()`):
  - **Com a chave (padrão):** a mensagem do PIX pede pra cliente **responder a própria conversa do bot com o comprovante** (muitas clientes são idosas: "Compartilhar → WhatsApp" é o que sabem fazer) → n8n baixa → `/api/bot/receipt` lê. No site/página `/pagar/:id` há também **"Anexar comprovante"** (print/PDF → `POST /api/appointments/:id/receipt`, público pelo UUID, rate limit 8/10 min). `receiptReader.ts` (gpt-4o-mini; PDF como `file`, imagem como `image_url`) só **lê**; `confirmDepositByReceipt` confere valor ≥ sinal, recebedor (1º nome + outro/inicial), banco (`bankMatches`), chave mascarada (`keyMatches`), data entre a reserva e agora e **ID E2E único** (`idx_payments_receipt_e2e`). Bateu → `settleDeposit` confirma e avisa as duas (dona: "confira no extrato"). Não bateu/repetido → `followUpReceipt` avisa a dona com o link do agendamento. **Data:** comprovante de antes da reserva é barrado (pode ser de outro pagamento); **PIX agendado** (`is_scheduled` lido pela IA, ou data futura) não confirma — motivo `scheduled`, pede PIX na hora. Quando vai pra dona conferir (`mismatch`/`scheduled`), `holdForOwnerReview` estende o prazo do sinal pra +2 h (sem passar de 30 min antes do atendimento) e avisa até quando segurou. A página também tem "mande pro WhatsApp da dona" como alternativa.
  - **Sem a chave:** a cliente recebe o **wa.me da dona com texto pronto** (`ownerChatUrl`, de `notification_phone`); o bot, se receber imagem, só indica esse link.
- Em ambos: a dona recebe "⏳ Reserva aguardando sinal" com link de um toque `/:slug/admin?appt=ID` (volta pro link depois do login) → "Sinal recebido ✅" (`PATCH /api/appointments/:id/deposit-paid`); ~15 min antes do prazo, se ainda `pending`, "⌛ Sinal ainda não confirmado" (`warnExpiringDeposits`, cron de minuto, 1 aviso por reserva). Prazo vencido → libera como no MP.

### Remarcação
- `tenants.allow_reschedule` (**default false**). Desligado: API recusa `reschedule_id` (403), o bot oferece cancelar, e o site/área da cliente escondem "Remarcar". Sinal já pago acompanha o horário remarcado.

### Bloqueio manual de agenda
- Tabela `time_blocks` agora usa **intervalo de datas** (`start_date`, `end_date`), não só um dia — dá pra bloquear "de 20/07 a 25/07" de uma vez (feriado, viagem, etc.).

---

## Notificações WhatsApp (via UazAPI, `server/src/lib/whatsapp.ts`)

Duas famílias de mensagem:
- **`notifyAppt`** → avisa a **dona do estúdio** (número em `tenants.notification_phone`): novo agendamento, remarcação (mostra horário antigo vs novo), cancelamento (diferencia se foi a própria cliente que cancelou ou o studio).
- **`notifyClient`** → avisa a **cliente**: confirmação, remarcação, lembrete (2 dias antes), cancelamento.

Cron jobs automáticos (`server/src/lib/scheduledNotifs.ts`, roda dentro do próprio processo Express, `America/Sao_Paulo`):
| Horário | O que faz |
|---|---|
| 07:00 | Resumo do dia pra dona: clientes + **receita prevista**, sinais recebidos, pendentes de sinal |
| 10:00 | Quantos clientes ainda faltam hoje |
| 17:30 | Quem é a última cliente do dia |
| 19:00 | **Fechamento**: atendidas, receita do dia, a receber no local, quantas amanhã |
| 08:00 todo dia | Lembrete pra clientes ("é amanhã"): `reminder_date <= hoje AND date >= hoje AND NOT reminder_sent AND status = 'confirmed'` — marca `reminder_sent = true` após envio com sucesso |
| a cada minuto | Sinal PIX vencido → libera o horário (ver "Sinal via PIX") |

Os avisos da dona (07:00/10:00/17:30/19:00) saem só nos `work_days` de cada estúdio. `DISABLE_CRON=1` desliga tudo (útil em réplicas).

### Tabela `messages` (histórico WhatsApp)
- Toda mensagem outbound enviada por `sendText()` é gravada em `messages` (tenant_id, customer_id, appointment_id, phone, direction, kind `bot|notification|reminder|summary|broadcast`, body, whatsapp_instance, external_id do UazAPI, status). Inbound é gravada em `POST /api/bot/context`; o UNIQUE parcial `(whatsapp_instance, external_id)` descarta webhook repetido.
- `sendText(toPhone, text, meta)` recebe `meta.instance`: tenant **premium** envia pela `tenants.whatsapp_instance` própria; **basic** cai no número central (`UAZAPI_INSTANCE` do env).

### Arquitetura híbrida do bot (n8n = canal + IA, API = regras)
- `n8n/venhagenda-bot.json`: webhook UazAPI → áudio vira texto (gpt-4o-mini-transcribe) → `POST /api/bot/context` → LLM devolve **só JSON** `{action, data}` → `POST /api/bot/turn`. O LLM nunca marca horário.
- `/api/bot/turn` (`server/src/routes/bot.ts`) executa a ação com `createBooking`/`cancelByClient`, monta a resposta (horários numerados, PIX, etc.), envia pela UazAPI e salva `bot_sessions`.
- `n8n/venhagenda-transmissao-semanal.json`: segunda 09:00 → `POST /api/bot/broadcast/weekly` (horários livres da semana + `tenants.broadcast_note`; 1 rodada por semana via `broadcast_runs`) → `/api/bot/send` uma a uma com intervalo. "SAIR" marca `customers.broadcast_opt_out`.
- **Chamar a dona (handoff)**: ação `handoff` (o LLM escolhe, ou a cliente pede "falar com alguém/atendente/com a <1º nome do estúdio>"). A API grava em `handoffs`, avisa a dona no `notification_phone` com link `wa.me` pra responder do celular dela e põe `bot_sessions.paused_until = agora + 12h` **só naquela conversa** — mensagens dela nesse período são repassadas pra dona, as outras clientes seguem com o bot. O fechamento das 19h lista as perguntas do dia.
- **Modelo de números (piloto)**: só o número do bot fica na UazAPI. A dona usa a saudação automática do WhatsApp Business com o link `wa.me/<bot>?text=…#slug` (o painel mostra pronto, via `BOT_WHATSAPP_NUMBER`). O texto do link cita o nome do estúdio e o bot reconhece por ele. Ordem de resolução em `resolveBotTenant`: instância própria → `#slug` → nome do estúdio na mensagem → conversa das últimas 24h → último agendamento → `BOT_DEFAULT_TENANT`.
- Todas as rotas `/api/bot/*` exigem `x-api-key: BOT_API_KEY`. O n8n **não** faz SQL direto. Fluxos antigos ficam em `n8n/legacy/` só como histórico. Detalhes: `n8n/README.md`.

---

## Área da cliente (`/meus-agendamentos`)

- Lookup só por telefone (`POST /api/client/appointments`) — **sempre retorna 200**, mesmo se o telefone não existir, para não permitir enumeração de números.
- 3 seções: **próximos / passados / cancelados**.
- Cliente pode cancelar o próprio agendamento — dispara `client_cancel`, diferenciado do cancelamento feito pela dona. Remarcar (popup com horário antigo vs novo) só se o estúdio tiver `allow_reschedule`. Agendamento aguardando sinal mostra o PIX copia e cola.
- **Não existe (nem existirá) login com senha para a cliente final** — decisão de posicionamento "100% WhatsApp, zero login, zero senha". As colunas `email`/`password_hash` que sobraram em `customers` foram removidas na migration 004; `client_accounts` já tinha caído na 003. Se aparecer pedido de "conta da cliente", questionar antes de modelar.

---

## Segurança já implementada

- CORS restrito por `ALLOWED_ORIGINS` (não é `*`).
- Rate limiting: `/api/auth` (20 req/15min) e `/api/client` (10 req/min) via `express-rate-limit`.
- JWT obrigatório nas rotas admin (`requireAuth`), com fallback pra bot via header `apikey`/`x-api-key` == `BOT_API_KEY`.
- RLS no Postgres por `tenant_id` (ver seção Multi-tenancy).
- `app.set('trust proxy', 1)` pro rate limiting funcionar certo atrás do proxy do Railway.
- Servidor recusa subir sem `JWT_SECRET` definido (`process.exit(1)` no boot).
- **Esqueci minha senha** (`/esqueci-senha`, migration 008): `POST /api/auth/forgot-password` manda código de 6 dígitos (15 min, 5 tentativas, 1/min) pro `tenants.notification_phone` pelo número central — resposta sempre igual (não revela e-mail) e o código não é gravado em `messages` (só o HMAC em `users.reset_code_hash`). `POST /api/auth/reset-password` troca a senha e já devolve o JWT. Sem `notification_phone`, sobra o script `server/scripts/reset-password.ts`.
- Credenciais de terceiros por estúdio (token/assinatura do Mercado Pago) cifradas com AES-256-GCM (`server/src/lib/secrets.ts`, chave `SECRETS_KEY`); o painel só vê `••••1234`. Sem `SECRETS_KEY` a API se recusa a salvar.
- Webhook de pagamento: assinatura HMAC (`x-signature`, anti-replay de 10 min) + revalidação na API do MP com o token do estúdio.

---

## Estrutura real de pastas

```
studio-nails/
├── src/
│   ├── lib/
│   │   ├── supabase.js         # não usado mais em runtime — pode ser removido
│   │   └── api.ts              # cliente HTTP pra API Express própria (fetch('/api/...'))
│   ├── pages/
│   │   ├── Booking.tsx         # agendamento público (/book/:slug)
│   │   ├── Admin.tsx           # painel da dona do estúdio (/:slug/admin)
│   │   ├── Services.tsx        # CRUD de serviços (/:slug/admin/services)
│   │   ├── Login.tsx           # login admin
│   │   ├── Setup.tsx           # onboarding de novo estúdio (/setup)
│   │   └── MyAppointments.tsx  # área da cliente (/meus-agendamentos)
│   ├── theme/terra.ts
│   └── App.tsx
├── server/
│   ├── schema.sql              # schema Postgres (instalações novas — via docker-entrypoint-initdb.d)
│   ├── migrations/             # migrations manuais p/ bancos existentes (001..010)
│   ├── test/integration.test.ts # testes de integração (TEST_DATABASE_URL = banco descartável)
│   └── src/
│       ├── index.ts            # valida env, sobe o app + crons
│       ├── app.ts              # app Express (CORS, rate limit, rotas) — usado também pelos testes
│       ├── db.ts                # pool pg
│       ├── utils.ts             # resolveTenant(slug)
│       ├── middleware/auth.ts   # requireAuth, botAuth
│       ├── lib/
│       │   ├── whatsapp.ts          # sendText/notifyAppt/notifyClient via UazAPI + grava em messages
│       │   ├── booking.ts           # regras de agendamento, sinal PIX, expiração, cancelamento
│       │   ├── mercadopago.ts       # PIX + consulta/cancelamento + assinatura do webhook
│       │   ├── secrets.ts           # AES-256-GCM pras credenciais por estúdio
│       │   └── scheduledNotifs.ts   # cron jobs (resumos com receita, fechamento, lembrete D-1, sinal vencido)
│       └── routes/
│           ├── auth.ts          # setup, login, change-password
│           ├── appointments.ts
│           ├── services.ts
│           ├── slots.ts         # wrapper de available_slots()
│           ├── config.ts        # config do tenant: work_days/horários/notification_phone
│           ├── blocks.ts        # time_blocks
│           ├── clientAuth.ts    # lookup da cliente por telefone
│           ├── payments.ts      # webhook Mercado Pago
│           ├── bot.ts           # /api/bot/* — contrato com o n8n
│           └── dashboard.ts
├── n8n/                         # fluxos híbridos (bot, transmissão) + README; legacy/ = histórico
├── docker-compose.yaml         # postgres + n8n + redis + studio-api + studio-frontend
└── Claude.md                   # este arquivo
```

---

## Convenções de código

- Componentes React: PascalCase, `.tsx`
- Datas no banco: `YYYY-MM-DD` (`DATE`); horários: `HH:MM:SS` (`TIME`)
- Telefones armazenados sem formatação, com `55` + DDD + número (ex: `5571999990001`); exibidos com máscara `(71) 99999-0001`
- **Celular sempre com o 9** (`normalizeBRPhone`, migration 010): contas antigas de WhatsApp chegam no webhook sem o 9 (`557193022817`) e a cliente digita com ele no site. Toda entrada de telefone passa por `normalizeBRPhone`, senão a mesma pessoa vira duas.
- Toda query ao Postgres via `pool.query` dentro de `server/src/`; erros tratados com try/catch por rota
- Slugs de estúdio: só minúsculas, números e hífen (`/^[a-z0-9-]+$/`)

---

## Variáveis de ambiente (nomes — valores reais em `.env`/`server/.env`, gitignorados)

```bash
# server/.env
DATABASE_URL=
API_PORT=
JWT_SECRET=
BOT_API_KEY=
ALLOWED_ORIGINS=
SITE_BASE_URL=
UAZAPI_URL=
UAZAPI_TOKEN=
UAZAPI_INSTANCE=
SECRETS_KEY=          # cifra credenciais Mercado Pago dos estúdios
API_PUBLIC_URL=       # URL pública da API (notification_url do PIX)
BOT_WHATSAPP_NUMBER=  # número do bot (link wa.me no painel)
BOT_DEFAULT_TENANT=   # slug do estúdio de quem escreve pro bot sem pista (piloto)
OPENAI_API_KEY=       # lê o comprovante do sinal PIX manual (imagem ou PDF); opcionais: OPENAI_API_URL (testes), OPENAI_RECEIPT_MODEL
# opcionais: MP_API_URL (testes), MP_PAYER_EMAIL_DOMAIN, DEMO_TENANT_IDS, DISABLE_CRON=1

# n8n (docker-compose): VENHAGENDA_API_URL, BOT_API_KEY, UAZAPI_URL, N8N_BLOCK_ENV_ACCESS_IN_NODE=false

# .env (raiz, docker-compose)
POSTGRES_USER=
POSTGRES_PASSWORD=
POSTGRES_DB=
N8N_PORT=
N8N_ENCRYPTION_KEY=
N8N_BASIC_AUTH_ACTIVE=
N8N_BASIC_AUTH_USER=
N8N_BASIC_AUTH_PASSWORD=
TIMEZONE=America/Sao_Paulo
```

---

## Observações importantes

- **Dona do estúdio não é técnica** — painel precisa ser simples e funcionar bem no celular.
- **Volume baixo por estúdio** (~5-8 clientes/dia) — free tiers / recursos modestos são suficientes.
- **Sem sábado/domingo por padrão** — mas isso agora é configurável por estúdio (`tenants.work_days`), então não trate como regra fixa no código.
- `src/lib/supabase.js` está órfão (não é chamado por nada em runtime) — candidato a remoção quando alguém for limpar dependências.
- `bot_sessions` está em uso: guarda intenção/etapa/dados/histórico da conversa (timeout 60 min), lida e escrita só pela API.
- Testes: `cd server && TEST_DATABASE_URL=postgresql://... npm test` — **apaga o schema do banco apontado**; use um Postgres descartável.

---

## Como isso diverge do plano original

Este arquivo já foi uma vez um plano pré-código pra um projeto single-tenant com Supabase + Evolution API. O que mudou, na prática:
- Supabase (Postgres gerenciado + API REST automática) → **Postgres self-hosted + Express próprio**, porque deu mais controle sobre RLS multi-tenant e lógica de negócio.
- Evolution API → **UazAPI** pra WhatsApp.
- Projeto single-tenant (só a primeira cliente) → **multi-tenant** com onboarding self-service em `/setup`.
- Lembretes/resumos → não dependem só do n8n, viraram cron jobs nativos no backend (mais confiável, menos peça-de-infra pra manter no ar).

Se você (Claude) encontrar código ou comentários que ainda referenciam Supabase RPC, Evolution API, ou "um único estúdio", trate como desatualizado e prefira o que está de fato implementado em `server/src/` e `server/schema.sql`.
