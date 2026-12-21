// Teste de integração da API contra um Postgres DESCARTÁVEL.
//
//   TEST_DATABASE_URL=postgresql://user@localhost:5499/venhagenda_test npm test
//
// ⚠️ Apaga e recria o schema `public` do banco apontado. Nunca use o banco real.
// Mercado Pago e UazAPI são simulados por um servidor HTTP local (sem contas reais).

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'

const DB = process.env.TEST_DATABASE_URL
if (!DB) throw new Error('Defina TEST_DATABASE_URL (banco descartável) para rodar os testes.')

// ── fakes: Mercado Pago + UazAPI ──────────────────────────────────────────────
const sent: { number: string; text: string }[] = []
const mpPayments = new Map<string, any>()
let nextReading: Record<string, unknown> = { is_pix_receipt: false }
let strongReading: Record<string, unknown> | null = null   // 2ª leitura (gpt-4o); null = igual à 1ª
const visionCalls: any[] = []
let mpSeq = 1000
const fake: Server = createServer((req, res) => {
  let raw = ''
  req.on('data', c => (raw += c))
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {}
    const json = (code: number, data: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
    const url = req.url ?? ''
    if (req.method === 'POST' && url === '/send/text') { sent.push(body); return json(200, { id: `msg-${sent.length}` }) }
    // OpenAI falsa: devolve a leitura combinada no teste e guarda o que recebeu
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      visionCalls.push(body)
      const reading = body.model === 'gpt-4o' && strongReading ? strongReading : nextReading
      return json(200, { choices: [{ message: { content: JSON.stringify(reading) } }] })
    }
    // Arquivo "baixado da UazAPI" (link do comprovante mandado pro bot)
    if (req.method === 'GET' && url === '/files/comprovante.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf' }); res.end(Buffer.from('%PDF-1.4 comprovante falso')); return
    }
    if (req.method === 'POST' && url === '/v1/payments') {
      const id = String(++mpSeq)
      const p = { id: Number(id), status: 'pending', transaction_amount: body.transaction_amount, external_reference: body.external_reference,
        date_approved: null, point_of_interaction: { transaction_data: { qr_code: `PIX-COPIA-E-COLA-${id}`, qr_code_base64: 'aGk=', ticket_url: 'https://mp.test/t' } } }
      mpPayments.set(id, p); return json(201, p)
    }
    const m = url.match(/^\/v1\/payments\/(\d+)$/)
    if (m && mpPayments.has(m[1])) {
      const p = mpPayments.get(m[1])
      if (req.method === 'PUT') p.status = body.status
      return json(200, p)
    }
    json(404, { error: 'not found' })
  })
})

let api = ''
let apiServer: Server | undefined
let pool: any
let jobs: any
let encryptSecret: (s: string) => string
const BOT_KEY = 'bot-test-key'
const WEBHOOK_SECRET = 'whsec-test'

async function http(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${api}${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const bot = (path: string, body: unknown) => http('POST', `/api/bot${path}`, body, { 'x-api-key': BOT_KEY })

/** Data (BRT) daqui a N dias — o estúdio de teste trabalha todos os dias. */
function futureDate(days = 2): string {
  const d = new Date(Date.now() + days * 86400000)
  return d.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
}
const tomorrow = () => futureDate(1)

function signedWebhookHeaders(dataId: string) {
  const ts = String(Date.now())
  const requestId = `req-${Math.random()}`
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`id:${dataId};request-id:${requestId};ts:${ts};`).digest('hex')
  return { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId }
}

let token = ''
let tenantId = 0
const SLUG = 'studio-teste'
const OWNER = '5571988887777'

before(async () => {
  await new Promise<void>(r => fake.listen(0, r))
  const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
  Object.assign(process.env, {
    DATABASE_URL: DB, JWT_SECRET: 'test-secret', BOT_API_KEY: BOT_KEY, SECRETS_KEY: 'test-secrets-key',
    UAZAPI_URL: fakeUrl, UAZAPI_TOKEN: 't', UAZAPI_INSTANCE: 'central', MP_API_URL: fakeUrl,
    SITE_BASE_URL: 'https://venhagenda.test', API_PUBLIC_URL: 'https://api.venhagenda.test',
    BOT_WHATSAPP_NUMBER: '5571900001111', BOT_DEFAULT_TENANT: '',
    OPENAI_API_URL: fakeUrl, OPENAI_API_KEY: 'sk-test',
  })

  pool = (await import('../src/db.js')).pool
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  await pool.query(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))

  encryptSecret = (await import('../src/lib/secrets.js')).encryptSecret
  jobs = (await import('../src/lib/scheduledNotifs.js')).jobs
  const { app } = await import('../src/app.js')
  apiServer = app.listen(0)
  await new Promise(r => apiServer!.once('listening', r))
  api = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`

  const setup = await http('POST', '/api/auth/setup', { email: 'dona@teste.com', password: 'segredo123', studio_name: 'Studio Teste', slug: SLUG })
  assert.equal(setup.status, 201, JSON.stringify(setup.body))
  token = setup.body.token
  tenantId = (await pool.query('SELECT id FROM tenants WHERE slug = $1', [SLUG])).rows[0].id
  // Trabalha todos os dias, 09–18, almoço 12–13
  await pool.query(`UPDATE tenants SET work_days = '1,2,3,4,5,6,7', notification_phone = $2 WHERE id = $1`, [tenantId, OWNER])
})

after(async () => {
  apiServer?.close()
  fake.close()
  await pool?.end()
})

const admin = () => ({ Authorization: `Bearer ${token}` })

// ── 1. Almoço bloqueado ───────────────────────────────────────────────────────
test('almoço some dos horários livres e não aceita agendamento', async () => {
  const cfg = await http('PATCH', '/api/config', { lunch_start: '12:00', lunch_end: '13:00' }, admin())
  assert.equal(cfg.status, 204)

  const date = futureDate(3)
  const slots = await http('GET', `/api/slots/available?date=${date}&service_id=3&studio=${SLUG}`) // Mão Normal 45min
  const times: string[] = slots.body.slots.map((s: any) => s.start)
  assert.ok(times.includes('11:00'), 'antes do almoço continua livre')
  assert.ok(!times.includes('11:30'), '11:30 + 45min invade o almoço')
  assert.ok(!times.includes('12:00') && !times.includes('12:30'), 'almoço bloqueado')
  assert.ok(times.includes('13:00'), 'depois do almoço volta')

  const booked = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Ana', client_phone: '71999990001', service_id: 3, date, start_time: '12:00', created_via: 'website',
  })
  assert.equal(booked.status, 409)
})

// ── 2. Sinal 50% via PIX + webhook ────────────────────────────────────────────
let pendingId = ''
let mpId = ''
test('com sinal ativo, agendamento fica pendente e manda o PIX pelo WhatsApp', async () => {
  await http('PATCH', '/api/config', { deposit_percent: 50, payment_timeout_min: 30, mp_access_token: 'APP_USR-tenant-token', mp_webhook_secret: WEBHOOK_SECRET }, admin())

  sent.length = 0
  const res = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Bruna Lima', client_phone: '71999990002', service_id: 1, date: futureDate(4), start_time: '09:00', created_via: 'website',
  })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  assert.equal(res.body.status, 'pending')
  assert.equal(res.body.deposit_amount, 20)            // 50% de R$ 40
  assert.match(res.body.payment.pix_code, /^PIX-COPIA-E-COLA-/)
  pendingId = res.body.id
  mpId = res.body.payment.pix_code.split('-').pop()

  await new Promise(r => setTimeout(r, 150))           // avisos são assíncronos
  const toClient = sent.find(m => m.number === '5571999990002')
  assert.ok(toClient?.text.includes('PIX copia e cola'), 'cliente recebe o PIX')
  assert.ok(!sent.some(m => m.number === OWNER), 'dona só é avisada quando o sinal cair')

  // credencial fica cifrada no banco e mascarada no painel
  const row = (await pool.query('SELECT mp_access_token_enc FROM tenants WHERE id = $1', [tenantId])).rows[0]
  assert.ok(row.mp_access_token_enc.startsWith('v1:') && !row.mp_access_token_enc.includes('APP_USR'))
  const me = await http('GET', '/api/config/me', undefined, admin())
  assert.equal(me.body.mp_access_token, '••••oken')
})

test('webhook com assinatura inválida é recusado', async () => {
  const r = await http('POST', `/api/payments/mercadopago/webhook?tenant=${SLUG}&type=payment&data.id=${mpId}`,
    { type: 'payment', data: { id: mpId } }, { 'x-signature': 'ts=1,v1=deadbeef', 'x-request-id': 'x' })
  assert.equal(r.status, 401)
})

test('pagamento aprovado confirma o horário e avisa as duas (e é idempotente)', async () => {
  mpPayments.get(mpId).status = 'approved'
  mpPayments.get(mpId).date_approved = new Date().toISOString()
  sent.length = 0
  const path = `/api/payments/mercadopago/webhook?tenant=${SLUG}&type=payment&data.id=${mpId}`
  const first = await http('POST', path, { type: 'payment', data: { id: mpId } }, signedWebhookHeaders(mpId))
  assert.equal(first.status, 200)
  assert.equal(first.body.outcome, 'confirmed')

  const again = await http('POST', path, { type: 'payment', data: { id: mpId } }, signedWebhookHeaders(mpId))
  assert.equal(again.body.outcome, 'already', 'reenvio do MP não confirma duas vezes')

  const appt = (await pool.query('SELECT status FROM appointments WHERE id = $1', [pendingId])).rows[0]
  assert.equal(appt.status, 'confirmed')
  await new Promise(r => setTimeout(r, 150))
  assert.ok(sent.some(m => m.number === '5571999990002' && m.text.includes('Recebemos seu sinal')))
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('Sinal pago: R$ 20,00')))
})

// ── 3. Prazo de 30 min vencido libera o horário ───────────────────────────────
test('sinal não pago no prazo: cron cancela, libera o horário e avisa a cliente', async () => {
  const date = futureDate(5)
  const res = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Carla', client_phone: '71999990003', service_id: 2, date, start_time: '10:00', created_via: 'website',
  })
  assert.equal(res.body.status, 'pending')
  await pool.query(`UPDATE payments SET expires_at = NOW() - INTERVAL '1 minute' WHERE appointment_id = $1`, [res.body.id])

  sent.length = 0
  await jobs.expirePayments()
  const appt = (await pool.query('SELECT status, notes FROM appointments WHERE id = $1', [res.body.id])).rows[0]
  assert.equal(appt.status, 'cancelled')
  const pay = (await pool.query('SELECT status FROM payments WHERE appointment_id = $1', [res.body.id])).rows[0]
  assert.equal(pay.status, 'expired')
  const mpStatus = [...mpPayments.values()].find(p => p.external_reference === res.body.id).status
  assert.equal(mpStatus, 'cancelled', 'cobrança cancelada no Mercado Pago')

  const slots = await http('GET', `/api/slots/available?date=${date}&service_id=2&studio=${SLUG}`)
  assert.ok(slots.body.slots.some((s: any) => s.start === '10:00'), 'horário voltou a ficar livre')
  await new Promise(r => setTimeout(r, 150))
  assert.ok(sent.some(m => m.number === '5571999990003' && m.text.includes('prazo')))
})

test('pagou depois do prazo e o horário já foi ocupado: marca devolução e avisa a dona', async () => {
  const date = futureDate(6)
  const first = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Dani', client_phone: '71999990004', service_id: 2, date, start_time: '14:00', created_via: 'website',
  })
  await pool.query(`UPDATE payments SET expires_at = NOW() - INTERVAL '1 minute' WHERE appointment_id = $1`, [first.body.id])
  await jobs.expirePayments()
  // outra pessoa pega o horário (pelo painel, sem sinal)
  const other = await http('POST', '/api/appointments', {
    client_name: 'Elis', client_phone: '71999990005', service_id: 2, date, start_time: '14:00', created_via: 'panel',
  }, admin())
  assert.equal(other.body.status, 'confirmed')

  const id = first.body.payment.pix_code.split('-').pop()
  mpPayments.get(id).status = 'approved'
  sent.length = 0
  const r = await http('POST', `/api/payments/mercadopago/webhook?tenant=${SLUG}&type=payment&data.id=${id}`,
    { type: 'payment', data: { id } }, signedWebhookHeaders(id))
  assert.equal(r.body.outcome, 'late_conflict')
  const pay = (await pool.query('SELECT status FROM payments WHERE appointment_id = $1', [first.body.id])).rows[0]
  assert.equal(pay.status, 'refund_needed')
  await new Promise(r => setTimeout(r, 150))
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('depois do prazo')))
})

// ── 4. Remarcação desligada por padrão ────────────────────────────────────────
test('remarcação é recusada quando o estúdio não permite', async () => {
  await http('PATCH', '/api/config', { deposit_percent: 0 }, admin())
  const orig = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Fê', client_phone: '71999990006', service_id: 3, date: futureDate(7), start_time: '09:00', created_via: 'website',
  })
  const body = { studio: SLUG, client_name: 'Fê', client_phone: '71999990006', service_id: 3, date: futureDate(7), start_time: '15:00', created_via: 'website', reschedule_id: orig.body.id }
  const denied = await http('POST', '/api/appointments', body)
  assert.equal(denied.status, 403)

  await http('PATCH', '/api/config', { allow_reschedule: true }, admin())
  const ok = await http('POST', '/api/appointments', body)
  assert.equal(ok.status, 201)
  const old = (await pool.query('SELECT status FROM appointments WHERE id = $1', [orig.body.id])).rows[0]
  assert.equal(old.status, 'cancelled')
  await http('PATCH', '/api/config', { allow_reschedule: false }, admin())
})

// ── 5. Bot (n8n → API) ────────────────────────────────────────────────────────
test('bot: n8n sem a chave não entra', async () => {
  const r = await http('POST', '/api/bot/context', { phone: '71999990010', text: 'oi' })
  assert.equal(r.status, 401)
})

test('bot: contexto → oferece horários → cliente responde o número → agenda', async () => {
  const phone = '5571999990010'
  const ctx = await bot('/context', { instance: 'central', phone, push_name: 'Gabi', text: `Oi #${SLUG} quero fazer mão`, message_id: 'wamid-1' })
  assert.equal(ctx.body.status, 'ok')
  assert.equal(ctx.body.tenant.slug, SLUG)
  assert.ok(ctx.body.services.length >= 5)

  const dup = await bot('/context', { instance: 'central', phone, push_name: 'Gabi', text: `Oi #${SLUG} quero fazer mão`, message_id: 'wamid-1' })
  assert.equal(dup.body.status, 'duplicate', 'webhook repetido não processa 2x')

  sent.length = 0
  // LLM do n8n devolve só intenção + dados; a API escolhe os horários
  const offer = await bot('/turn', { tenant_id: tenantId, phone, push_name: 'Gabi', text: 'quero fazer mão',
    llm: { action: 'check_slots', intent: 'agendar', data: { service: 'Mão Normal' } } })
  assert.equal(offer.body.action, 'check_slots')
  assert.match(offer.body.reply, /^Pra \*Mão Normal\*/)
  assert.match(offer.body.reply, /\n1 — /)
  assert.ok(sent.some(m => m.number === phone), 'API envia a resposta pela UazAPI')

  await bot('/context', { instance: 'central', phone, push_name: 'Gabi', text: '1', message_id: 'wamid-2' })
  const done = await bot('/turn', { tenant_id: tenantId, phone, push_name: 'Gabi', text: '1',
    llm: { action: 'create_appointment', intent: 'agendar', data: { option: 1 } } })
  assert.equal(done.body.action, 'create_appointment', done.body.reply)
  assert.match(done.body.reply, /Agendei! ✅/)
  const appt = (await pool.query(`SELECT a.status, a.created_via FROM appointments a JOIN customers c ON c.id = a.customer_id WHERE c.phone = $1`, [phone])).rows
  assert.equal(appt.length, 1)
  assert.equal(appt[0].created_via, 'bot')
})

test('bot: pedido de remarcação respeita a regra do estúdio', async () => {
  const phone = '5571999990010'
  const r = await bot('/turn', { tenant_id: tenantId, phone, push_name: 'Gabi', text: 'quero remarcar',
    llm: { action: 'reschedule', intent: 'remarcar' } })
  assert.equal(r.body.action, 'reschedule_disabled')
  assert.match(r.body.reply, /não faz remarcação/)
})

test('bot: cancelar pelo número da lista', async () => {
  const phone = '5571999990010'
  await bot('/turn', { tenant_id: tenantId, phone, push_name: 'Gabi', text: 'cancelar', llm: { action: 'get_appointments', intent: 'cancelar' } })
  const r = await bot('/turn', { tenant_id: tenantId, phone, push_name: 'Gabi', text: '1', llm: { action: 'cancel_appointment', intent: 'cancelar' } })
  assert.equal(r.body.action, 'cancel_appointment', r.body.reply)
  const left = (await pool.query(`SELECT count(*)::INT AS n FROM appointments a JOIN customers c ON c.id = a.customer_id WHERE c.phone = $1 AND a.status <> 'cancelled'`, [phone])).rows[0]
  assert.equal(left.n, 0)
})

// ── 6. Lista de transmissão semanal ───────────────────────────────────────────
// A transmissão só olha a semana corrente (até domingo); domingo à noite não sobra horário.
const isSundayBRT = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })).getDay() === 0
test('transmissão: horários livres + recado, 1x por semana, respeita SAIR',
  { skip: isSundayBRT && 'domingo: semana corrente já acabou (em produção roda na segunda)' }, async () => {
  await http('PATCH', '/api/config', { broadcast_enabled: true, broadcast_note: 'Semana de promo no banho de gel ✨' }, admin())

  const optOut = await bot('/context', { instance: 'central', phone: '5571999990002', text: 'SAIR', message_id: 'wamid-sair' })
  assert.equal(optOut.body.status, 'opt_out')

  const run = await bot('/broadcast/weekly', {})
  const t = run.body.tenants.find((x: any) => x.tenant_slug === SLUG)
  assert.ok(t, JSON.stringify(run.body))
  assert.ok(t.recipients.length >= 1)
  assert.ok(!t.recipients.some((r: any) => r.phone === '5571999990002'), 'quem respondeu SAIR fica de fora')
  assert.match(t.recipients[0].text, /Semana de promo/)
  assert.match(t.recipients[0].text, /Horários livres essa semana/)
  assert.match(t.recipients[0].text, /responda SAIR/)

  const again = await bot('/broadcast/weekly', {})
  assert.ok(!again.body.tenants.some((x: any) => x.tenant_slug === SLUG), 'não manda 2x na mesma semana')

  const blocked = await bot('/send', { tenant_id: tenantId, phone: '5571999990002', text: 'promo', kind: 'broadcast' })
  assert.equal(blocked.body.reason, 'opt_out')
})

// ── 6b. Chamar a dona (handoff) ───────────────────────────────────────────────
test('bot: "falar com alguém" chama a dona e o bot fica quieto SÓ com essa cliente', async () => {
  const ju = '5571999990040', outra = '5571999990041'
  await bot('/context', { instance: 'central', phone: ju, push_name: 'Juju', text: `oi #${SLUG}`, message_id: 'h-1' })

  sent.length = 0
  // O LLM errou a ação ("respond"), mas o pedido explícito vence
  const r = await bot('/turn', { tenant_id: tenantId, phone: ju, push_name: 'Juju', text: 'posso falar com alguém?', llm: { action: 'respond', response: 'Claro!' } })
  assert.equal(r.body.action, 'handoff')
  assert.match(r.body.reply, /Vou chamar a Studio Teste/)
  const toOwner = sent.find(m => m.number === OWNER)
  assert.ok(toOwner?.text.includes('Pergunta de cliente'), toOwner?.text)
  assert.ok(toOwner?.text.includes('https://wa.me/5571999990040'), 'link pra dona responder direto')

  // Mensagem seguinte da mesma cliente: bot quieto, repassa pra dona
  sent.length = 0
  const again = await bot('/context', { instance: 'central', phone: ju, push_name: 'Juju', text: 'é sobre um desenho de unha', message_id: 'h-2' })
  assert.equal(again.body.status, 'paused')
  assert.ok(!sent.some(m => m.number === ju), 'bot não responde a cliente pausada')
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('desenho de unha')), 'dona recebe o complemento')

  // Outra cliente continua sendo atendida pelo bot
  const other = await bot('/context', { instance: 'central', phone: outra, push_name: 'Lu', text: `oi #${SLUG}`, message_id: 'h-3' })
  assert.equal(other.body.status, 'ok')

  // Handoff escolhido pelo LLM, com resumo da pergunta
  const r2 = await bot('/turn', { tenant_id: tenantId, phone: outra, push_name: 'Lu', text: 'vocês fazem desconto pra noiva?',
    llm: { action: 'handoff', data: { question: 'Desconto pra noiva' } } })
  assert.equal(r2.body.action, 'handoff')
  const n = (await pool.query('SELECT count(*)::INT n FROM handoffs WHERE tenant_id = $1', [tenantId])).rows[0].n
  assert.equal(n, 2)

  // Painel mostra o link do WhatsApp do bot com o #slug
  const me = await http('GET', '/api/config/me', undefined, admin())
  assert.match(me.body.bot_whatsapp_link, /^https:\/\/wa\.me\/5571900001111\?text=/)
  assert.ok(decodeURIComponent(me.body.bot_whatsapp_link).includes('com a Studio Teste'), 'texto natural, sem #')
})

test('bot: cliente nova sem pista nenhuma — pelo nome do estúdio ou pelo estúdio padrão do número', async () => {
  // Texto do link da saudação: estúdio reconhecido pelo nome
  const byName = await bot('/context', { instance: 'central', phone: '5571999990050', push_name: 'Nina', text: 'Oi! Quero agendar um horário com a Studio Teste 💅', message_id: 'd-1' })
  assert.equal(byName.body.status, 'ok')
  assert.equal(byName.body.tenant.slug, SLUG)

  // Só "oi", número nunca visto e sem estúdio padrão: não adivinha
  sent.length = 0
  const lost = await bot('/context', { instance: 'central', phone: '5571999990051', push_name: 'Zé', text: 'oi', message_id: 'd-2' })
  assert.equal(lost.body.status, 'no_tenant')

  // Com BOT_DEFAULT_TENANT (piloto: o número do bot é a assistente de um estúdio só)
  process.env.BOT_DEFAULT_TENANT = SLUG
  try {
    const dflt = await bot('/context', { instance: 'central', phone: '5571999990052', push_name: 'Bia', text: 'oi, tem horário amanhã?', message_id: 'd-3' })
    assert.equal(dflt.body.status, 'ok')
    assert.equal(dflt.body.tenant.slug, SLUG)
  } finally {
    process.env.BOT_DEFAULT_TENANT = ''
  }
})

// ── 7. Lembrete 1 dia antes + resumo diário com receita ───────────────────────
test('lembrete sai 1 dia antes dizendo "amanhã"', async () => {
  const r = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Helô', client_phone: '71999990020', service_id: 3, date: tomorrow(), start_time: '16:00', created_via: 'website',
  })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const appt = (await pool.query('SELECT reminder_date::TEXT, date::TEXT FROM appointments WHERE id = $1', [r.body.id])).rows[0]
  assert.equal(appt.reminder_date, futureDate(0), 'reminder_date = data - 1')

  sent.length = 0
  await jobs.sendClientReminders()
  const msg = sent.find(m => m.number === '5571999990020')
  assert.ok(msg?.text.includes('é *amanhã*'), msg?.text)
  assert.ok(msg?.text.startsWith('Oi, Helô!'), 'saudação usa o primeiro nome da cliente')
})

test('resumo da manhã e fechamento trazem clientes e receita', async () => {
  const today = futureDate(0)
  // agendamento de hoje direto no banco (o horário de agora pode já ter passado)
  const cust = (await pool.query(`INSERT INTO customers (name, phone, tenant_ids) VALUES ('Iris', '5571999990030', ARRAY[$1::INT]) RETURNING id`, [tenantId])).rows[0].id
  await pool.query(
    `INSERT INTO appointments (tenant_id, customer_id, services, total_price, total_duration, date, start_time, end_time, reminder_date)
     VALUES ($1, $2, '[{"id":4,"name":"Banho de Gel","price":80,"duration":150}]', 80, 150, $3, '09:00', '11:30', $3)`,
    [tenantId, cust, today])

  sent.length = 0
  await jobs.sendMorning()
  const morning = sent.find(m => m.number === OWNER)
  assert.ok(morning?.text.includes('Receita prevista'), morning?.text)
  assert.ok(morning?.text.includes('Iris'))

  sent.length = 0
  await jobs.sendClosing()
  const closing = sent.find(m => m.number === OWNER)
  assert.ok(closing?.text.includes('Receita do dia: *R$ 80,00*'), closing?.text)
  assert.ok(closing?.text.includes('Amanhã: 1 cliente'), closing?.text)
  assert.ok(closing?.text.includes('Perguntas de clientes hoje: 2 (Juju, Lu)'), closing?.text)
})

test('esqueci a senha: código no WhatsApp de avisos, tentativas limitadas, entra com a senha nova', async () => {
  // e-mail desconhecido: mesma resposta, nada enviado
  sent.length = 0
  const unknown = await http('POST', '/api/auth/forgot-password', { email: 'ninguem@teste.com' })
  assert.equal(unknown.status, 200)
  assert.equal(sent.length, 0)

  const ask = await http('POST', '/api/auth/forgot-password', { email: 'DONA@teste.com' })
  assert.equal(ask.status, 200)
  assert.equal(ask.body.message, unknown.body.message, 'não revela se o e-mail existe')
  const msg = sent.find(m => m.number === OWNER)
  const code = msg?.text.match(/\*(\d{6})\*/)?.[1]
  assert.ok(code, msg?.text)
  const stored = await pool.query(`SELECT count(*)::int AS n FROM messages WHERE body LIKE '%' || $1 || '%'`, [code])
  assert.equal(stored.rows[0].n, 0, 'código não fica gravado em messages')

  // pedir de novo dentro de 1 min não gera outro código
  sent.length = 0
  await http('POST', '/api/auth/forgot-password', { email: 'dona@teste.com' })
  assert.equal(sent.length, 0)

  const wrong = code === '000000' ? '111111' : '000000'
  const bad = await http('POST', '/api/auth/reset-password', { email: 'dona@teste.com', code: wrong, newPassword: 'novasenha1' })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /Restam 4/)

  const ok = await http('POST', '/api/auth/reset-password', { email: 'dona@teste.com', code, newPassword: 'novasenha1' })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.ok(ok.body.token)

  // código é de uso único; senha antiga não entra mais, a nova entra
  const again = await http('POST', '/api/auth/reset-password', { email: 'dona@teste.com', code, newPassword: 'outra123' })
  assert.equal(again.status, 400)
  assert.equal((await http('POST', '/api/auth/login', { email: 'dona@teste.com', password: 'segredo123' })).status, 401)
  assert.equal((await http('POST', '/api/auth/login', { email: 'dona@teste.com', password: 'novasenha1' })).status, 200)

  // 5 erros queimam o código
  await pool.query(`UPDATE users SET reset_expires_at = NOW() - interval '1 hour' WHERE email = 'dona@teste.com'`)
  sent.length = 0
  await http('POST', '/api/auth/forgot-password', { email: 'dona@teste.com' })
  const code2 = sent.find(m => m.number === OWNER)?.text.match(/\*(\d{6})\*/)?.[1]
  assert.ok(code2)
  const wrong2 = code2 === '000000' ? '111111' : '000000'
  for (let i = 0; i < 5; i++) await http('POST', '/api/auth/reset-password', { email: 'dona@teste.com', code: wrong2, newPassword: 'xxxxxx' })
  const burned = await http('POST', '/api/auth/reset-password', { email: 'dona@teste.com', code: code2, newPassword: 'xxxxxx' })
  assert.equal(burned.status, 400)
  assert.match(burned.body.error, /vencido/)
})

// ── Sinal por PIX manual + comprovante lido pelo n8n ──────────────────────────
/** "dd/mm/aaaa HH:MM" em BRT, como sai num comprovante de banco. */
const brAt = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '')
const brNow = () => brAt(0)
const E2E = 'E18236120202611291530s0123456789A'

test('PIX manual: reserva com a chave da dona, comprovante confirma, repetido é recusado, dona confirma na mão', async () => {
  const cfg = await http('PATCH', '/api/config', {
    deposit_percent: 50, payment_mode: 'pix_manual', payment_timeout_min: 120,
    pix_key: 'dona@teste.com', pix_receiver_name: 'Michelle Correia da Silva', pix_bank: 'Nubank',
  }, admin())
  assert.equal(cfg.status, 204, JSON.stringify(cfg.body))
  const pub = await http('GET', `/api/config?studio=${SLUG}`)
  assert.equal(pub.body.payment_mode, 'pix_manual')
  assert.equal(pub.body.deposit_percent, 50)

  // 1) agendamento pelo site: pendente, com a chave (sem copia e cola)
  sent.length = 0
  const r = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'carla souza', client_phone: '71999990040', service_id: 3, date: futureDate(5), start_time: '14:00', created_via: 'website',
  })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.equal(r.body.status, 'pending')
  assert.equal(r.body.payment.mode, 'pix_manual')
  assert.equal(r.body.payment.pix_key, 'dona@teste.com')
  assert.equal(r.body.deposit_amount, 10)                // 50% de R$ 20
  await new Promise(res => setTimeout(res, 150))
  const ask = sent.find(m => m.number === '5571999990040')
  assert.ok(ask?.text.includes('dona@teste.com') && ask.text.includes('comprovante'), ask?.text)
  assert.ok(ask?.text.startsWith('Oi, Carla!'), 'saudação com o nome')

  // área da cliente mostra a chave
  const mine = await http('POST', '/api/client/appointments', { phone: '71999990040' })
  const item = mine.body.appointments.find((a: any) => a.id === r.body.id)
  assert.equal(item.pix_manual, true)
  assert.equal(item.pix_code, 'dona@teste.com')

  // 2) imagem que não é comprovante
  const notReceipt = await bot('/receipt', { instance: 'central', phone: '5571999990040', message_id: 'img-1', reading: { is_pix_receipt: false } })
  assert.equal(notReceipt.body.status, 'not_receipt')

  // 3) recebedor errado → dona confere
  sent.length = 0
  const wrong = await bot('/receipt', { instance: 'central', phone: '5571999990040', message_id: 'img-2',
    reading: { is_pix_receipt: true, receiver_name: 'Fulana de Tal', amount: '10,00', paid_at: brNow(), e2e_id: 'E00000000202611291530xxxxxxxxxxx' } })
  assert.equal(wrong.body.status, 'mismatch', JSON.stringify(wrong.body))
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('Comprovante pra conferir')))
  assert.equal((await pool.query('SELECT status FROM appointments WHERE id = $1', [r.body.id])).rows[0].status, 'pending')

  // 3b) nome certo, mas banco e chave de destino de outra pessoa → dona confere
  sent.length = 0
  const otherBank = await bot('/receipt', { instance: 'central', phone: '5571999990040', message_id: 'img-2b',
    reading: { is_pix_receipt: true, receiver_name: 'MICHELLE C S CORREIA', receiver_bank: 'ITAU UNIBANCO S.A.', receiver_key: 'mi****@gmail.com',
      amount: 10, paid_at: brNow(), e2e_id: 'E11111111202611291530yyyyyyyyyyy' } })
  assert.equal(otherBank.body.status, 'mismatch', JSON.stringify(otherBank.body))
  assert.ok(otherBank.body.details.some((d: string) => d.includes('banco de destino')))
  assert.ok(otherBank.body.details.some((d: string) => d.includes('chave de destino')))

  // 4) sem ID da transação → pede print melhor
  const blurry = await bot('/receipt', { instance: 'central', phone: '5571999990040', message_id: 'img-3',
    reading: { is_pix_receipt: true, receiver_name: 'MICHELLE C S CORREIA', amount: 10, paid_at: brNow(), e2e_id: null } })
  assert.equal(blurry.body.status, 'unreadable')

  // 5) comprovante certo (nome abreviado pelo banco) → confirma e avisa as duas
  sent.length = 0
  const ok = await bot('/receipt', { instance: 'central', phone: '5571999990040', message_id: 'img-4',
    reading: { is_pix_receipt: true, receiver_name: 'MICHELLE C S CORREIA', receiver_bank: 'NU PAGAMENTOS - IP', receiver_key: 'do**@teste.com',
      amount: 'R$ 10,00', paid_at: brNow(), e2e_id: E2E, payer_name: 'CARLA SOUZA' } })
  assert.equal(ok.body.status, 'ok', JSON.stringify(ok.body))
  assert.equal(ok.body.outcome, 'confirmed')
  await new Promise(res => setTimeout(res, 150))
  assert.equal((await pool.query('SELECT status FROM appointments WHERE id = $1', [r.body.id])).rows[0].status, 'confirmed')
  const pay = (await pool.query('SELECT status, verified_by, receipt_e2e FROM payments WHERE appointment_id = $1', [r.body.id])).rows[0]
  assert.deepEqual([pay.status, pay.verified_by, pay.receipt_e2e], ['approved', 'receipt', E2E])
  assert.ok(sent.some(m => m.number === '5571999990040' && m.text.includes('Recebemos seu sinal')))
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('Confira no extrato')), 'dona é avisada pra conferir')

  // mesmo webhook de novo (mesmo message_id) é ignorado
  assert.equal((await bot('/receipt', { instance: 'central', phone: '5571999990040', message_id: 'img-4', reading: {} })).body.status, 'duplicate')

  // 6) outra cliente tenta usar o mesmo comprovante
  const r2 = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Dani', client_phone: '71999990041', service_id: 3, date: futureDate(5), start_time: '15:30', created_via: 'website',
  })
  assert.equal(r2.status, 201, JSON.stringify(r2.body))
  sent.length = 0
  const reused = await bot('/receipt', { instance: 'central', phone: '5571999990041', message_id: 'img-5',
    reading: { is_pix_receipt: true, receiver_name: 'Michelle Correia', amount: 10, paid_at: brNow(), e2e_id: E2E.toLowerCase() } })
  assert.equal(reused.body.status, 'reused', JSON.stringify(reused.body))
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('Comprovante repetido')))

  // 7) dona viu o PIX no extrato e confirma pelo painel
  const manual = await http('PATCH', `/api/appointments/${r2.body.id}/deposit-paid`, undefined, admin())
  assert.equal(manual.status, 200, JSON.stringify(manual.body))
  assert.equal((await pool.query('SELECT status FROM appointments WHERE id = $1', [r2.body.id])).rows[0].status, 'confirmed')
  // sem login de dona não dá
  assert.equal((await http('PATCH', `/api/appointments/${r2.body.id}/deposit-paid`)).status, 401)

  // Mercado Pago só aceita prazo até 30 min
  const bad = await http('PATCH', '/api/config', { payment_mode: 'mercadopago', payment_timeout_min: 120 }, admin())
  assert.equal(bad.status, 400)
  await http('PATCH', '/api/config', { deposit_percent: 0, payment_mode: 'mercadopago', payment_timeout_min: 30 }, admin())
})

test('PIX manual: comprovante anexado no link (IA confere) ou mandado pra dona; aviso 15 min antes do prazo', async () => {
  await http('PATCH', '/api/config', {
    deposit_percent: 50, payment_mode: 'pix_manual', payment_timeout_min: 60,
    pix_key: '123.456.789-01', pix_receiver_name: 'Michelle Correia da Silva', pix_bank: 'Nubank',
  }, admin())

  // 1) reserva pelo site: cliente recebe o link /pagar/:id, dona recebe "aguardando sinal" com o link do painel
  sent.length = 0
  const r = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Eva Lima', client_phone: '71999990050', service_id: 1, date: futureDate(6), start_time: '10:00', created_via: 'website',
  })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  await new Promise(res => setTimeout(res, 150))
  const toClient = sent.find(m => m.number === '5571999990050')
  assert.ok(toClient?.text.includes("mandar o comprovante aqui nesta conversa") && !toClient.text.includes("/pagar/"), toClient?.text)
  assert.equal(r.body.payment.owner_chat_url?.startsWith(`https://wa.me/${OWNER}?text=`), true)
  const toOwner = sent.find(m => m.number === OWNER)
  assert.ok(toOwner?.text.includes('Reserva aguardando sinal'), toOwner?.text)
  assert.ok(toOwner?.text.includes(`https://venhagenda.test/${SLUG}/admin?appt=${r.body.id}`), 'link de um toque pro painel')

  // painel acha o agendamento pelo id do link
  const one = await http('GET', `/api/appointments?id=${r.body.id}`, undefined, admin())
  assert.equal(one.body.appointments.length, 1)
  assert.equal(one.body.appointments[0].status, 'pending')

  // página /pagar/:id tem o que precisa (sem telefone)
  const page = await http('GET', `/api/appointments/${r.body.id}/payment`)
  assert.equal(page.body.studio_name, 'Studio Teste')
  assert.equal(page.body.client_first_name, 'Eva')
  assert.equal(page.body.pix_key, '123.456.789-01')
  assert.equal(page.body.amount, 20)
  assert.ok(!JSON.stringify(page.body).includes('71999990050'), 'não expõe o telefone da cliente')
  assert.ok(page.body.owner_chat_url.startsWith(`https://wa.me/${OWNER}?text=`))
  assert.ok(page.body.bot_chat_url.startsWith('https://wa.me/5571900001111?text='), 'site manda pro WhatsApp do bot')
  assert.ok(r.body.payment.bot_chat_url?.startsWith('https://wa.me/5571900001111?text='))

  // 2) anexou algo que não é imagem nem PDF
  const txt = await http('POST', `/api/appointments/${r.body.id}/receipt`, { file_base64: Buffer.from('oi').toString('base64'), mime: 'text/plain' })
  assert.equal(txt.status, 415)

  // 3) print com o banco errado → não confirma, dona confere
  nextReading = { is_pix_receipt: true, receiver_name: 'MICHELLE C S CORREIA', receiver_bank: 'BANCO INTER S.A.', receiver_key: '***.456.789-**',
    amount: 20, paid_at: brNow(), e2e_id: 'E22222222202611301010zzzzzzzzzzz' }
  sent.length = 0
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64')
  const callsBefore = visionCalls.length
  const wrongBank = await http('POST', `/api/appointments/${r.body.id}/receipt`, { file_base64: png, mime: 'image/png' })
  assert.equal(wrongBank.status, 200, JSON.stringify(wrongBank.body))
  assert.equal(wrongBank.body.confirmed, false)
  assert.equal(wrongBank.body.status, 'mismatch')
  // não bateu → releu com o modelo forte antes de desistir
  assert.deepEqual(visionCalls.slice(callsBefore).map(c => c.model), ['gpt-4o-mini', 'gpt-4o'])
  // cliente não vê o motivo técnico; a dona vê
  assert.ok(!/banco de destino/.test(wrongBank.body.message), wrongBank.body.message)
  assert.equal(wrongBank.body.details, undefined, 'rota pública não expõe os detalhes')
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('Comprovante pra conferir') && m.text.includes('banco de destino') && m.text.includes(`?appt=${r.body.id}`)))
  assert.equal(visionCalls.at(-1).messages[1].content[0].type, 'image_url', 'imagem vai como image_url')

  // 3b) não confirmou → prazo do sinal foi estendido (dona tem tempo de conferir)
  const held = (await pool.query('SELECT expires_at FROM payments WHERE appointment_id = $1', [r.body.id])).rows[0].expires_at
  assert.ok(new Date(held).getTime() > Date.now() + 110 * 60 * 1000, 'segurou o horário ~2 h')
  assert.match(wrongBank.body.message, /segurei seu horário até as/)

  // 3c) PIX agendado pra depois: não confirma, avisa a dona
  nextReading = { ...nextReading, receiver_bank: 'NU PAGAMENTOS - IP', is_scheduled: true, e2e_id: null, paid_at: brAt(2 * 24 * 60) }
  sent.length = 0
  const sched = await http('POST', `/api/appointments/${r.body.id}/receipt`, { file_base64: png, mime: 'image/png' })
  assert.equal(sched.body.status, 'scheduled', JSON.stringify(sched.body))
  assert.equal(sched.body.confirmed, false)
  assert.match(sched.body.message, /PIX agendado/)
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('PIX agendado')))

  // 3c2) IA marcou "agendado" num PIX feito agora (comprovante da Caixa): não é agendado
  nextReading = { ...nextReading, is_scheduled: true, paid_at: brNow() }
  const caixa = await http('POST', `/api/appointments/${r.body.id}/receipt`, { file_base64: png, mime: 'image/png' })
  assert.notEqual(caixa.body.status, 'scheduled', JSON.stringify(caixa.body))

  // 3d) comprovante com data de antes da reserva: barra e manda pra dona
  nextReading = { ...nextReading, is_scheduled: false, e2e_id: 'E55555555202611301010uuuuuuuuuuu', paid_at: '01/11/2026 10:00' }
  sent.length = 0
  const old = await http('POST', `/api/appointments/${r.body.id}/receipt`, { file_base64: png, mime: 'image/png' })
  assert.equal(old.body.status, 'mismatch', JSON.stringify(old.body))
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('antes da reserva')))
  assert.equal((await pool.query('SELECT status FROM appointments WHERE id = $1', [r.body.id])).rows[0].status, 'pending')

  // 4) print certo → confirma na hora, avisa as duas
  nextReading = { ...nextReading, paid_at: brNow() }
  nextReading = { ...nextReading, receiver_bank: 'NU PAGAMENTOS - IP', e2e_id: 'E33333333202611301010wwwwwwwwwww' }
  sent.length = 0
  const ok = await http('POST', `/api/appointments/${r.body.id}/receipt`, { file_base64: png, mime: 'image/png' })
  assert.equal(ok.body.confirmed, true, JSON.stringify(ok.body))
  await new Promise(res => setTimeout(res, 150))
  assert.equal((await http('GET', `/api/appointments/${r.body.id}/payment`)).body.appointment_status, 'confirmed')
  assert.ok(sent.some(m => m.number === '5571999990050' && m.text.includes('Recebemos seu sinal')))
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('Confira no extrato')))

  // 5) pelo WhatsApp: cliente responde o bot com o PDF do banco → API baixa, lê e confirma
  const r2 = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Fê', client_phone: '71999990051', service_id: 3, date: futureDate(6), start_time: '15:00', created_via: 'website',
  })
  assert.equal(r2.status, 201, JSON.stringify(r2.body))
  nextReading = { is_pix_receipt: true, receiver_name: 'Michelle Correia', receiver_bank: 'Nu Pagamentos S.A.', amount: 10, paid_at: brNow(),
    e2e_id: 'E44444444202611301010vvvvvvvvvvv' }
  const fakeBase = process.env.UAZAPI_URL
  const viaBot = await bot('/receipt', { instance: 'central', phone: '5571999990051', message_id: 'pdf-1', file_url: `${fakeBase}/files/comprovante.pdf` })
  assert.equal(viaBot.body.status, 'ok', JSON.stringify(viaBot.body))
  assert.equal(visionCalls.at(-1).messages[1].content[0].type, 'file', 'PDF vai como arquivo')
  assert.equal((await pool.query('SELECT status FROM appointments WHERE id = $1', [r2.body.id])).rows[0].status, 'confirmed')

  // 5a) sem leitura automática (sem OPENAI_API_KEY): cliente recebe o WhatsApp da dona; bot indica a dona
  const key = process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEY
  sent.length = 0
  const r3 = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Gi', client_phone: '71999990053', service_id: 3, date: futureDate(6), start_time: '16:00', created_via: 'website',
  })
  assert.equal(r3.status, 201, JSON.stringify(r3.body))
  await new Promise(res => setTimeout(res, 150))
  assert.ok(sent.some(m => m.number === '5571999990053' && m.text.includes(`https://wa.me/${OWNER}?text=`) && !m.text.includes('/pagar/')))
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('Ela vai te mandar o comprovante')))
  sent.length = 0
  const before5 = visionCalls.length
  const noAi = await bot('/receipt', { instance: 'central', phone: '5571999990053', message_id: 'img-noai', file_url: `${fakeBase}/files/comprovante.pdf` })
  assert.equal(noAi.body.status, 'sent_to_owner', JSON.stringify(noAi.body))
  assert.equal(visionCalls.length, before5, 'não chama a IA')
  await new Promise(res => setTimeout(res, 100))
  assert.ok(sent.some(m => m.number === '5571999990053' && m.text.includes(`https://wa.me/${OWNER}?text=`)))
  process.env.OPENAI_API_KEY = key

  // 5b) faltando 15 min pro prazo e a dona não confirmou → um aviso só
  const { warnExpiringDeposits } = await import('../src/lib/booking.js')
  await pool.query(`UPDATE payments SET expires_at = NOW() + INTERVAL '10 minutes', created_at = NOW() - INTERVAL '50 minutes' WHERE appointment_id = $1`, [r3.body.id])
  sent.length = 0
  assert.equal(await warnExpiringDeposits(), 1)
  assert.ok(sent.some(m => m.number === OWNER && m.text.includes('Sinal ainda não confirmado') && m.text.includes(`?appt=${r3.body.id}`)))
  assert.equal(await warnExpiringDeposits(), 0, 'não repete')

  // 5c) pagou pra 1ª reserva, ela venceu sem a dona conferir, reservou de novo e
  //     mandou o mesmo comprovante: vale (é da 1ª tentativa, não "de antes da reserva")
  const first = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Glória', client_phone: '71999990054', service_id: 3, date: futureDate(6), start_time: '17:00', created_via: 'website',
  })
  assert.equal(first.status, 201, JSON.stringify(first.body))
  await pool.query(`UPDATE payments SET status = 'expired', created_at = NOW() - INTERVAL '2 hours' WHERE appointment_id = $1`, [first.body.id])
  await pool.query(`UPDATE appointments SET status = 'cancelled' WHERE id = $1`, [first.body.id])
  const again = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Glória', client_phone: '71999990054', service_id: 3, date: futureDate(6), start_time: '17:00', created_via: 'website',
  })
  assert.equal(again.status, 201, JSON.stringify(again.body))
  nextReading = { is_pix_receipt: true, receiver_name: 'Michelle Correia', receiver_bank: 'Nu Pagamentos S.A.', amount: 10,
    paid_at: brAt(-115), e2e_id: 'E66666666202612181729vvvvvvvvvvv' }
  const rebooked = await bot('/receipt', { instance: 'central', phone: '5571999990054', message_id: 'img-gloria', file_url: `${fakeBase}/files/comprovante.pdf` })
  assert.equal(rebooked.body.status, 'ok', JSON.stringify(rebooked.body))
  assert.equal((await pool.query('SELECT status FROM appointments WHERE id = $1', [again.body.id])).rows[0].status, 'confirmed')

  // 5d) print borrado: o modelo barato "inventa" recebedor/data; o gpt-4o lê certo → confirma
  const blurry = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Helô', client_phone: '71999990055', service_id: 3, date: futureDate(6), start_time: '09:00', created_via: 'website',
  })
  assert.equal(blurry.status, 201, 'blurry ' + JSON.stringify(blurry.body))
  nextReading = { is_pix_receipt: true, receiver_name: 'Michele Corrêa Ribeiro', amount: 75, paid_at: '17/02/2023 17:29', e2e_id: 'E680580296211820279d985fe92' }
  strongReading = { is_pix_receipt: true, receiver_name: 'Michelle Correia da Silva', receiver_bank: 'Nu Pagamentos S.A.', amount: 10,
    paid_at: brNow(), e2e_id: 'E77777777202612181729vvvvvvvvvvv' }
  sent.length = 0
  const reread = await bot('/receipt', { instance: 'central', phone: '5571999990055', message_id: 'img-blurry', file_url: `${fakeBase}/files/comprovante.pdf` })
  strongReading = null
  assert.equal(reread.body.status, 'ok', JSON.stringify(reread.body))
  assert.equal((await pool.query('SELECT status FROM appointments WHERE id = $1', [blurry.body.id])).rows[0].status, 'confirmed')
  const logged = (await pool.query(`SELECT body FROM messages WHERE external_id = 'img-blurry'`)).rows[0]?.body
  assert.match(logged, /Michelle Correia da Silva/, 'histórico guarda a leitura que valeu')

  // 6) foto qualquer de quem não tem sinal pendente: não gasta leitura
  const calls = visionCalls.length
  const random = await bot('/receipt', { instance: 'central', phone: '5571999990052', message_id: 'img-x', file_url: `${fakeBase}/files/comprovante.pdf` })
  assert.ok(['no_pending', 'no_tenant'].includes(random.body.status), JSON.stringify(random.body))
  assert.equal(visionCalls.length, calls)

  await http('PATCH', '/api/config', { deposit_percent: 0, payment_mode: 'mercadopago', payment_timeout_min: 30 }, admin())
})

test('bloqueio: dona edita (datas/horário/motivo) e remove; horário volta a ficar livre', async () => {
  const day = futureDate(8)
  const b = await http('POST', '/api/blocks', { start_date: day, end_date: day, start_time: '14:00', end_time: '15:00', reason: 'Médico' }, admin())
  assert.equal(b.status, 201, JSON.stringify(b.body))
  // o painel compara 'YYYY-MM-DD' como string — data com hora some do 1º dia do bloqueio
  assert.equal(b.body.start_date, day)
  const listed = await http('GET', `/api/blocks?start=${day}&end=${day}`, undefined, admin())
  assert.equal(listed.body.blocks.find((x: any) => x.id === b.body.id)?.start_date, day)

  const bad = await http('PATCH', `/api/blocks/${b.body.id}`, { start_date: day, end_date: day, start_time: '16:00', end_time: '15:00', reason: 'x' }, admin())
  assert.equal(bad.status, 400)
  assert.equal((await http('PATCH', `/api/blocks/${b.body.id}`, { start_date: day, end_date: day, start_time: '14:00', end_time: '16:00', reason: 'x' })).status, 401)

  const up = await http('PATCH', `/api/blocks/${b.body.id}`, { start_date: day, end_date: futureDate(9), start_time: '14:00', end_time: '16:00', reason: 'Consulta' }, admin())
  assert.equal(up.status, 200, JSON.stringify(up.body))
  assert.equal(up.body.reason, 'Consulta')
  assert.equal(String(up.body.end_time).slice(0, 5), '16:00')

  assert.equal((await http('DELETE', `/api/blocks/${b.body.id}`, undefined, admin())).status, 204)
  const list = await http('GET', `/api/blocks?start=${day}&end=${futureDate(9)}`, undefined, admin())
  assert.ok(!list.body.blocks.some((x: any) => x.id === b.body.id))
})

test('telefone sem o 9 (conta antiga de WhatsApp) é a mesma cliente do site', async () => {
  const { normalizeBRPhone } = await import('../src/lib/booking.js')
  assert.equal(normalizeBRPhone('557193022817'), '5571993022817')
  assert.equal(normalizeBRPhone('(71) 99302-2817'), '5571993022817')
  assert.equal(normalizeBRPhone('7193022817'), '5571993022817')
  assert.equal(normalizeBRPhone('557133221100'), '557133221100', 'fixo não ganha 9')

  await http('PATCH', '/api/config', {
    deposit_percent: 50, payment_mode: 'pix_manual', payment_timeout_min: 60,
    pix_key: '123.456.789-01', pix_receiver_name: 'Michelle Correia da Silva', pix_bank: '',
  }, admin())
  // agendou no site COM o 9
  const r = await http('POST', '/api/appointments', {
    studio: SLUG, client_name: 'Laís', client_phone: '(71) 99302-2817', service_id: 3, date: futureDate(7), start_time: '10:00', created_via: 'website',
  })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  // comprovante chega pelo WhatsApp SEM o 9
  nextReading = { is_pix_receipt: true, receiver_name: 'MICHELLE C S CORREIA', amount: 10, paid_at: brNow(), e2e_id: 'E66666666202612041010tttttttttttt' }
  const viaBot = await bot('/receipt', { instance: 'central', phone: '557193022817', message_id: 'img-sem9', file_url: `${process.env.UAZAPI_URL}/files/comprovante.pdf` })
  assert.equal(viaBot.body.status, 'ok', JSON.stringify(viaBot.body))
  assert.equal((await pool.query('SELECT status FROM appointments WHERE id = $1', [r.body.id])).rows[0].status, 'confirmed')
  // área da cliente acha digitando sem o 9 também
  const mine = await http('POST', '/api/client/appointments', { phone: '7193022817' })
  assert.ok(mine.body.appointments.some((a: any) => a.id === r.body.id))
  await http('PATCH', '/api/config', { deposit_percent: 0, payment_mode: 'mercadopago', payment_timeout_min: 30 }, admin())
})
