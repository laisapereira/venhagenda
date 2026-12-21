import { Router } from 'express'
import { pool } from '../db.js'
import { botAuth } from '../middleware/auth.js'
import {
  addDays, cancelByClient, confirmDepositByReceipt, createBooking, depositActive, getTenantSettings,
  followUpReceipt, normalizeBRPhone, receiptSummary, timeBRT, todayBRT, type ReceiptReading, type TenantSettings,
} from '../lib/booking.js'
import { detectReceiptMime, fetchReceiptFile, readAndCheck, receiptReaderEnabled } from '../lib/receiptReader.js'
import { depositRequestText, formatDate, formatPhone, formatPrice, ownerChatUrl, sendText } from '../lib/whatsapp.js'

// Fronteira do híbrido: o n8n cuida do canal e da IA (webhook UazAPI, áudio →
// texto, LLM que interpreta a mensagem) e chama SÓ estas rotas. Banco, regras
// de agenda e dinheiro ficam aqui. O LLM devolve intenção + dados; quem decide
// se o horário existe, marca, cancela ou cobra sinal é a API.

export const botRouter = Router()
botRouter.use(botAuth)

const SESSION_TIMEOUT_MIN = 60
const HANDOFF_PAUSE_HOURS = 12   // silêncio do bot na conversa que a dona assumiu
const HISTORY_MAX = 20
const SITE = process.env.SITE_BASE_URL
const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado']

interface Session { intent: string; step: string; data: Record<string, any>; history: { role: string; content: string }[] }
const emptySession = (): Session => ({ intent: 'none', step: 'INIT', data: {}, history: [] })

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()

// ── resolução do estúdio ──────────────────────────────────────────────────────
// Premium: instância própria → estúdio direto. Número central (basic): pela
// menção "#slug" na mensagem (link wa.me do estúdio), pela conversa recente
// ou pelo último estúdio da cliente.
async function resolveBotTenant(instance: string, phone: string, text: string): Promise<number | null> {
  if (instance) {
    const { rows } = await pool.query('SELECT id FROM tenants WHERE whatsapp_instance = $1', [instance])
    if (rows[0]) return rows[0].id
  }
  const tag = text.match(/#([a-z0-9-]{2,})/i)?.[1]?.toLowerCase()
  if (tag) {
    const { rows } = await pool.query('SELECT id FROM tenants WHERE slug = $1', [tag])
    if (rows[0]) return rows[0].id
  }
  // Nome do estúdio na mensagem (texto do link da saudação: "…com a Michelle Correia Unhas")
  const byName = await tenantNamedIn(text)
  if (byName) return byName
  const { rows: s } = await pool.query(
    `SELECT tenant_id FROM bot_sessions WHERE phone = $1 AND updated_at > NOW() - INTERVAL '24 hours'
     ORDER BY updated_at DESC LIMIT 1`, [phone])
  if (s[0]) return s[0].tenant_id
  const { rows: c } = await pool.query(
    `SELECT a.tenant_id FROM appointments a JOIN customers c ON c.id = a.customer_id
     WHERE c.phone = $1 ORDER BY a.created_at DESC LIMIT 1`, [phone])
  if (c[0]) return c[0].tenant_id
  // Sem nenhuma pista: estúdio padrão do número do bot (piloto = um estúdio só no número)
  const fallback = process.env.BOT_DEFAULT_TENANT
  if (fallback) {
    const { rows } = await pool.query('SELECT id FROM tenants WHERE slug = $1', [fallback])
    if (rows[0]) return rows[0].id
  }
  return null
}

/** Estúdio cujo nome completo aparece na mensagem (sem acento/caixa; o mais longo vence). */
async function tenantNamedIn(text: string): Promise<number | null> {
  const t = norm(text)
  if (t.length < 4) return null
  const { rows } = await pool.query('SELECT id, name FROM tenants')
  const hit = (rows as { id: number; name: string }[])
    .map(r => ({ id: r.id, name: norm(r.name) }))
    .filter(r => r.name.length >= 5 && t.includes(r.name))
    .sort((a, b) => b.name.length - a.name.length)[0]
  return hit?.id ?? null
}

async function loadSession(tenantId: number, phone: string): Promise<Session> {
  const { rows } = await pool.query(
    `SELECT intent, step, data, history, updated_at FROM bot_sessions WHERE tenant_id = $1 AND phone = $2`,
    [tenantId, phone])
  const r = rows[0]
  if (!r) return emptySession()
  if ((Date.now() - new Date(r.updated_at).getTime()) / 60000 > SESSION_TIMEOUT_MIN) return emptySession()
  return { intent: r.intent, step: r.step, data: r.data ?? {}, history: Array.isArray(r.history) ? r.history : [] }
}

async function saveSession(tenantId: number, phone: string, pushName: string, s: Session) {
  await pool.query(
    `INSERT INTO bot_sessions (tenant_id, phone, push_name, intent, step, data, history, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (tenant_id, phone) DO UPDATE SET
       push_name = EXCLUDED.push_name, intent = EXCLUDED.intent, step = EXCLUDED.step,
       data = EXCLUDED.data, history = EXCLUDED.history, updated_at = NOW()`,
    [tenantId, phone, pushName.slice(0, 100), s.intent.slice(0, 20), s.step.slice(0, 30),
     JSON.stringify(s.data), JSON.stringify(s.history.slice(-HISTORY_MAX))])
}

async function activeServices(tenantId: number) {
  const { rows } = await pool.query(
    `SELECT id, slug, name, duration, price::FLOAT AS price FROM services
     WHERE tenant_id = $1 AND active = true ORDER BY id`, [tenantId])
  return rows as { id: number; slug: string | null; name: string; duration: number; price: number }[]
}

async function upcomingFor(tenantId: number, phone: string) {
  const { rows } = await pool.query(
    `SELECT a.id, a.date::TEXT, LEFT(a.start_time::TEXT, 5) AS start_time, a.status,
            (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
               FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS services
     FROM appointments a JOIN customers c ON c.id = a.customer_id
     WHERE a.tenant_id = $1 AND c.phone = $2 AND a.date >= $3 AND a.status IN ('pending', 'confirmed')
     ORDER BY a.date, a.start_time`, [tenantId, phone, todayBRT()])
  return rows as { id: string; date: string; start_time: string; status: string; services: string }[]
}

/** Serviços a partir do que o LLM extraiu: slug, id, nome ou lista. */
function matchServices(raw: unknown, services: Awaited<ReturnType<typeof activeServices>>) {
  const items = (Array.isArray(raw) ? raw : raw != null && raw !== '' ? [raw] : []).map(v => String(v))
  const found: typeof services = []
  for (const item of items) {
    const n = norm(item)
    const svc = services.find(s => String(s.id) === item || (s.slug && norm(s.slug) === n))
      ?? services.find(s => norm(s.name) === n)
      ?? services.find(s => norm(s.name).includes(n) || n.includes(norm(s.name)))
    if (svc && !found.includes(svc)) found.push(svc)
  }
  return found
}

/** Escolhe `n` horários espalhados pelo dia (manhã, meio, fim) em vez dos primeiros. */
function spread(times: string[], n: number): string[] {
  if (times.length <= n) return times
  if (n === 1) return [times[0]]
  return Array.from({ length: n }, (_, i) => times[Math.round(i * (times.length - 1) / (n - 1))])
}

/** Próximos dias com horário livre (até `maxDays` dias com vaga). */
async function findSlots(tenantId: number, duration: number, fromDate: string, opts: { maxDays: number; perDay: number; horizon?: number }) {
  const days: { date: string; times: string[] }[] = []
  for (let i = 0; i < (opts.horizon ?? 21) && days.length < opts.maxDays; i++) {
    const date = addDays(fromDate, i)
    const { rows } = await pool.query(
      `SELECT LEFT(slot_time::TEXT, 5) AS t FROM available_slots($1::DATE, NULL, $2::INT, $3::INT) ORDER BY slot_time`,
      [date, tenantId, duration])
    if (rows.length) days.push({ date, times: spread(rows.map(r => r.t), opts.perDay) })
  }
  return days
}

function serviceMenu(services: Awaited<ReturnType<typeof activeServices>>): string {
  return services.map(s => `• ${s.name} — ${formatPrice(s.price)} (${s.duration >= 60 ? `${Math.floor(s.duration / 60)}h${s.duration % 60 ? String(s.duration % 60).padStart(2, '0') : ''}` : `${s.duration}min`})`).join('\n')
}

// ── POST /api/bot/context ─────────────────────────────────────────────────────
// Chamado pelo n8n a cada mensagem (já transcrita, se era áudio).
botRouter.post('/context', async (req, res) => {
  try {
    const { instance = '', push_name = '', message_id } = req.body as Record<string, string>
    const phone = normalizeBRPhone(String(req.body.phone ?? ''))
    const text = String(req.body.text ?? '').trim()
    if (!phone || !text) { res.status(400).json({ error: 'phone e text são obrigatórios.' }); return }

    const tenantId = await resolveBotTenant(instance, phone, text)
    if (!tenantId) {
      const hint = SITE ? ` Se você já tem o link do seu estúdio (${SITE}/book/...), agende por ele.` : ''
      await sendText(phone, `Oi! 👋 Não consegui identificar de qual estúdio é essa conversa.${hint}`).catch(() => {})
      res.json({ status: 'no_tenant' }); return
    }
    const settings = (await getTenantSettings(tenantId))!

    // Grava a mensagem recebida; o mesmo id de mensagem 2x = webhook repetido
    const { rows: inserted } = await pool.query(
      `INSERT INTO messages (tenant_id, phone, direction, kind, body, whatsapp_instance, external_id)
       VALUES ($1, $2, 'inbound', 'bot', $3, $4, $5)
       ON CONFLICT (whatsapp_instance, external_id) WHERE external_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [tenantId, phone, text, instance || null, message_id || null])
    if (message_id && !inserted[0]) { res.json({ status: 'duplicate' }); return }

    // Descadastro da transmissão semanal
    if (/^\s*(sair|parar|stop|descadastrar)\s*[.!]*\s*$/i.test(text)) {
      await pool.query('UPDATE customers SET broadcast_opt_out = true WHERE phone = $1', [phone])
      await sendText(phone, 'Pronto! Você não vai mais receber nossa lista semanal de horários. Pra agendar, é só chamar aqui 💅',
        { tenantId, kind: 'bot', instance: settings.instance }).catch(() => {})
      res.json({ status: 'opt_out' }); return
    }

    const { rows: cust } = await pool.query('SELECT name FROM customers WHERE phone = $1', [phone])
    const clientName = cust[0]?.name ?? push_name ?? ''

    // Dona assumiu esta conversa: o bot fica quieto e só repassa a mensagem pra ela
    const { rows: paused } = await pool.query(
      `SELECT 1 FROM bot_sessions WHERE tenant_id = $1 AND phone = $2 AND paused_until > NOW()`, [tenantId, phone])
    if (paused[0]) {
      if (settings.notifPhone) {
        await sendText(settings.notifPhone,
          `💬 *${clientName || formatPhone(phone)}* mandou mais uma mensagem:\n\n“${text}”\n\nResponder: https://wa.me/${phone}`,
          { tenantId, kind: 'notification', instance: settings.instance }).catch(() => {})
      }
      res.json({ status: 'paused' }); return
    }

    const session = await loadSession(tenantId, phone)
    session.history.push({ role: 'user', content: text })
    await saveSession(tenantId, phone, push_name, session)

    const today = todayBRT()
    res.json({
      status: 'ok',
      text,   // eco do texto recebido (o n8n repassa para /turn)
      tenant: {
        id: settings.id, slug: settings.slug, name: settings.name,
        allow_reschedule: settings.allowReschedule,
        deposit_percent: depositActive(settings) ? settings.depositPercent : 0,
        payment_timeout_min: settings.paymentTimeoutMin,
        payment_mode: settings.paymentMode,
      },
      now: { date: today, weekday: WEEKDAYS[new Date(`${today}T12:00:00`).getDay()], time: timeBRT() },
      client: { phone, name: clientName },
      services: await activeServices(tenantId),
      upcoming: await upcomingFor(tenantId, phone),
      session: { intent: session.intent, step: session.step, data: session.data, history: session.history.slice(-8) },
    })
  } catch (err) {
    console.error('[bot/context]', err)
    res.status(500).json({ error: 'Erro interno.' })
  }
})

// ── POST /api/bot/turn ────────────────────────────────────────────────────────
// Recebe o JSON do LLM ({action, response, intent, step, data}), executa a
// ação com as regras da API, responde a cliente e salva a sessão.
type Llm = { action?: string; response?: string; intent?: string; step?: string; data?: Record<string, any> }

botRouter.post('/turn', async (req, res) => {
  try {
    const tenantId = Number(req.body.tenant_id)
    const phone = normalizeBRPhone(String(req.body.phone ?? ''))
    const pushName = String(req.body.push_name ?? '')
    const text = String(req.body.text ?? '').trim()
    const llm: Llm = typeof req.body.llm === 'object' && req.body.llm ? req.body.llm : {}
    const settings = tenantId ? await getTenantSettings(tenantId) : null
    if (!settings || !phone) { res.status(400).json({ error: 'tenant_id e phone são obrigatórios.' }); return }

    const session = await loadSession(tenantId, phone)
    // Dados novos do LLM por cima dos da sessão (vazios não apagam nada)
    for (const [k, v] of Object.entries(llm.data ?? {})) {
      if (v !== null && v !== undefined && v !== '') session.data[k] = v
    }
    if (llm.intent) session.intent = llm.intent

    const result = await runAction(settings, phone, pushName, text, llm, session)

    session.step = result.step ?? llm.step ?? session.step
    if (result.reset) { session.data = {}; session.intent = 'none'; session.step = 'DONE' }
    session.history.push({ role: 'assistant', content: result.reply })
    await saveSession(tenantId, phone, pushName, session)
    if (result.pause) {
      await pool.query(
        `UPDATE bot_sessions SET paused_until = NOW() + make_interval(hours => $3) WHERE tenant_id = $1 AND phone = $2`,
        [tenantId, phone, HANDOFF_PAUSE_HOURS])
    }

    await sendText(phone, result.reply, { tenantId, kind: 'bot', instance: settings.instance })
      .catch(err => console.error('[bot/turn] envio falhou:', err))
    res.json({ action: result.action, step: session.step, reply: result.reply })
  } catch (err) {
    console.error('[bot/turn]', err)
    res.status(500).json({ error: 'Erro interno.' })
  }
})

interface ActionResult { action: string; reply: string; step?: string; reset?: boolean; pause?: boolean }

// Pedido explícito de falar com gente: vale mesmo se o LLM escolher outra ação.
// "falar com a dona / atendente / alguém" ou "falar com a Michelle" (1º nome do estúdio).
function wantsHuman(text: string, studioName: string): boolean {
  const t = norm(text)
  if (/\batendente\b|\b(falar|conversar)\b.{0,12}\bcom\b.{0,6}\b(a dona|o dono|alguem|uma pessoa|um humano|humano|a profissional|voces)\b/.test(t)) return true
  const first = norm(studioName).split(/\s+/)[0]
  return first.length >= 3 && !['studio', 'estudio', 'espaco', 'salao', 'clinica'].includes(first)
    && new RegExp(`\\b(falar|conversar)\\b.{0,8}\\bcom\\b\\s*(a|o)?\\s*${first}\\b`).test(t)
}

async function runAction(t: TenantSettings, phone: string, pushName: string, text: string, llm: Llm, s: Session): Promise<ActionResult> {
  const services = await activeServices(t.id)
  const action = wantsHuman(text, t.name) ? 'handoff' : (llm.action ?? 'respond')
  const pickNumber = () => {
    const n = Number(s.data.option ?? (/^\s*\d{1,2}\s*$/.test(text) ? text : NaN))
    return Number.isInteger(n) && n > 0 ? n : null
  }

  const offerSlots = async (prefix = ''): Promise<ActionResult> => {
    const chosen = s.data.service_ids?.length
      ? services.filter(x => s.data.service_ids.includes(x.id))
      : matchServices(s.data.services ?? s.data.service, services)
    if (!chosen.length) {
      return { action: 'ask_service', step: 'WAITING_SERVICE',
        reply: `${prefix}Qual serviço você quer fazer? 💅\n\n${serviceMenu(services)}` }
    }
    s.data.service_ids = chosen.map(x => x.id)
    const duration = chosen.reduce((sum, x) => sum + x.duration, 0)
    const names = chosen.map(x => x.name).join(' + ')
    const today = todayBRT()
    const wanted = typeof s.data.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.data.date) && s.data.date >= today ? s.data.date : null

    let days = wanted ? await findSlots(t.id, duration, wanted, { maxDays: 1, perDay: 8, horizon: 1 }) : []
    let note = ''
    if (wanted && !days.length) note = `No dia ${formatDate(wanted)} não tenho horário livre pra ${names} 😕 `
    if (!days.length) days = await findSlots(t.id, duration, wanted ?? today, { maxDays: 3, perDay: 3 })
    if (!days.length) {
      return { action: 'no_slots', step: 'INIT', reply: `${prefix}${note}Não encontrei horário livre nas próximas semanas pra ${names}. A dona do estúdio vai te chamar 💬` }
    }

    const offered: { n: number; date: string; time: string }[] = []
    for (const d of days) for (const time of d.times) offered.push({ n: offered.length + 1, date: d.date, time })
    s.data.offered = offered
    delete s.data.option; delete s.data.start_time
    const lines = offered.map(o => `${o.n} — ${formatDate(o.date)} às ${o.time}`).join('\n')
    const deposit = depositActive(t) ? `\n\n💳 Pra confirmar é cobrado um sinal de ${t.depositPercent}% via PIX.` : ''
    return { action: 'check_slots', step: 'WAITING_SLOT',
      reply: `${prefix}${note}Pra *${names}* tenho esses horários:\n\n${lines}\n\nÉ só responder com o número 🙂${deposit}` }
  }

  const listAppointments = async (intro: string, intent: string): Promise<ActionResult> => {
    const upcoming = await upcomingFor(t.id, phone)
    if (!upcoming.length) return { action: 'get_appointments', step: 'INIT', reply: 'Você não tem nenhum horário marcado aqui. Quer agendar? 💅' }
    s.data.listed = upcoming.map(a => a.id)
    s.intent = intent
    const lines = upcoming.map((a, i) =>
      `${i + 1} — ${a.services}\n     ${formatDate(a.date)} às ${a.start_time}${a.status === 'pending' ? ' (aguardando sinal)' : ''}`).join('\n')
    return { action: 'get_appointments', step: 'WAITING_CONFIRM', reply: `${intro}\n\n${lines}` }
  }

  const pickAppointment = async (): Promise<string | null> => {
    if (typeof s.data.appointment_id === 'string' && /^[0-9a-f-]{36}$/i.test(s.data.appointment_id)) return s.data.appointment_id
    const listed: string[] = s.data.listed ?? []
    const n = pickNumber()
    if (n && listed[n - 1]) return listed[n - 1]
    const upcoming = await upcomingFor(t.id, phone)
    return upcoming.length === 1 ? upcoming[0].id : null
  }

  switch (action) {
    case 'check_slots':
      return offerSlots()

    case 'create_appointment': {
      const offered: { n: number; date: string; time: string }[] = s.data.offered ?? []
      const n = pickNumber()
      let date: string | undefined, time: string | undefined
      if (n && offered[n - 1]) { date = offered[n - 1].date; time = offered[n - 1].time }
      else if (s.data.date && s.data.start_time) { date = s.data.date; time = String(s.data.start_time).slice(0, 5) }
      if (!s.data.service_ids?.length) {
        const m = matchServices(s.data.services ?? s.data.service, services)
        if (m.length) s.data.service_ids = m.map(x => x.id)
      }
      if (!s.data.service_ids?.length || !date || !time) return offerSlots()

      const name = String(s.data.client_name ?? '').trim() || pushName.trim()
      if (!name) return { action: 'ask_name', step: 'WAITING_NAME', reply: 'Pra finalizar, qual é o seu nome? 😊' }
      s.data.date = date; s.data.start_time = time

      const result = await createBooking({
        tenantId: t.id, clientName: name, phone, serviceIds: s.data.service_ids,
        date, startTime: time, createdVia: 'bot',
        rescheduleId: s.intent === 'remarcar' && s.data.reschedule_id ? s.data.reschedule_id : undefined,
      })
      if (!result.ok) {
        if (result.code === 'slot_taken' || result.code === 'slot_unavailable') {
          delete s.data.date
          return offerSlots('Ops, esse horário acabou de sair 😕 ')
        }
        if (result.code === 'reschedule_disabled') return { action: 'reschedule_disabled', step: 'INIT', reply: rescheduleDisabledText() }
        return { action: 'error', step: s.step, reply: `Não consegui marcar agora: ${result.error}` }
      }
      const a = result.appointment
      if (a.status === 'pending' && result.payment) {
        return { action: 'create_appointment', reset: true, reply: depositRequestText({
          clientName: name, clientPhone: phone, serviceName: a.serviceNames, totalPrice: a.totalPrice,
          date: a.date, startTime: a.startTime, depositAmount: a.depositAmount,
          pixCode: result.payment.pixCode ?? undefined, payUntil: result.payment.payUntil,
          pixKey: result.payment.pixKey ?? undefined, pixReceiverName: result.payment.receiverName ?? undefined,
          appointmentId: a.id, ownerPhone: t.notifPhone,
        }, t.name) }
      }
      const what = s.intent === 'remarcar' ? 'Remarquei' : 'Agendei'
      return { action: 'create_appointment', reset: true,
        reply: `${what}! ✅\n✨ ${a.serviceNames}\n📅 ${formatDate(a.date)} às ${a.startTime} → ${a.endTime}\n💰 ${formatPrice(a.totalPrice)}\n\nTe lembro um dia antes 💅` }
    }

    case 'get_appointments':
      return listAppointments('Seus próximos horários:', s.intent === 'none' ? 'duvida' : s.intent)

    case 'cancel_appointment': {
      const id = await pickAppointment()
      if (!id) return listAppointments('Qual horário você quer cancelar? Responda com o número:', 'cancelar')
      const ok = await cancelByClient(id, phone, t.id)
      if (!ok) return { action: 'error', step: 'INIT', reply: 'Não encontrei esse horário pra cancelar 🤔' }
      const bookAgain = SITE ? `\n\nQuando quiser, agende de novo: ${SITE}/book/${t.slug}` : ''
      return { action: 'cancel_appointment', reset: true, reply: `Prontinho, seu horário foi cancelado. ✅${bookAgain}` }
    }

    case 'reschedule': {
      if (!t.allowReschedule) {
        const r = await listAppointments(rescheduleDisabledText(), 'cancelar')
        return { ...r, action: 'reschedule_disabled' }
      }
      const id = await pickAppointment()
      if (!id) return listAppointments('Qual horário você quer remarcar? Responda com o número:', 'remarcar')
      s.data.reschedule_id = id
      s.intent = 'remarcar'
      delete s.data.option; delete s.data.listed
      if (!s.data.service_ids?.length) {
        const { rows } = await pool.query(
          `SELECT ARRAY(SELECT (e->>'id')::INT FROM jsonb_array_elements(services) e) AS ids FROM appointments WHERE id = $1`, [id])
        s.data.service_ids = rows[0]?.ids ?? []
      }
      return offerSlots('Bora remarcar! ')
    }

    case 'handoff': {
      // Pergunta que o bot não resolve, ou a cliente quer falar com a dona
      const question = String(s.data.question ?? '').trim() || text || '(sem texto)'
      const { rows: c } = await pool.query('SELECT name FROM customers WHERE phone = $1', [phone])
      const name = c[0]?.name || pushName || ''
      await pool.query(
        `INSERT INTO handoffs (tenant_id, phone, client_name, question) VALUES ($1, $2, $3, $4)`,
        [t.id, phone, name || null, question.slice(0, 1000)])
      if (t.notifPhone) {
        await sendText(t.notifPhone,
          `💬 *Pergunta de cliente pra você*\n👤 ${name || 'Cliente'}\n📱 ${formatPhone(phone)}\n\n“${question}”\n\nResponder direto pra ela: https://wa.me/${phone}\n\n_O assistente fica quieto com ela pelas próximas ${HANDOFF_PAUSE_HOURS}h._`,
          { tenantId: t.id, kind: 'notification', instance: t.instance }).catch(err => console.error('[bot/handoff] aviso falhou:', err))
      }
      const owner = t.notifPhone ? ` Ela te chama pelo WhatsApp dela, ${formatPhone(t.notifPhone)}.` : ''
      return { action: 'handoff', reset: true, pause: true,
        reply: `Vou chamar a ${t.name} pra te responder, tá? 💅${owner}` }
    }

    default: {
      const reply = (llm.response ?? '').trim()
        || `Oi! 👋 Sou a assistente da *${t.name}*. Posso agendar, mostrar ou cancelar seus horários.\n\n${serviceMenu(services)}`
      return { action: 'respond', reply }
    }
  }
}

function rescheduleDisabledText(): string {
  return 'Aqui a gente não faz remarcação 🙏 Se precisar, eu cancelo o seu horário e você agenda um novo. Qual deles você quer cancelar? Responda com o número:'
}

// ── POST /api/bot/receipt ─────────────────────────────────────────────────────
// A cliente mandou uma imagem ou PDF pro bot. O n8n baixa pela UazAPI e manda só
// o link (`file_url`); a API lê com o modelo de visão (mesmo leitor da página
// /pagar/:id), confere com o sinal pendente e confirma, ou chama a dona.
// Compatível com o fluxo antigo que mandava `reading` já lido pelo n8n.
botRouter.post('/receipt', async (req, res) => {
  try {
    const { instance = '', push_name = '', message_id } = req.body as Record<string, string>
    const phone = normalizeBRPhone(String(req.body.phone ?? ''))
    if (!phone) { res.status(400).json({ error: 'phone é obrigatório.' }); return }

    // Estúdio: o do sinal manual em aberto dessa cliente; senão, a resolução de sempre
    const { rows: open } = await pool.query(
      `SELECT p.tenant_id FROM payments p
         JOIN appointments a ON a.id = p.appointment_id
         JOIN customers    c ON c.id = a.customer_id
        WHERE c.phone = $1 AND p.provider = 'pix_manual' AND p.status IN ('pending', 'expired') AND a.date >= $2
        ORDER BY (p.status = 'pending') DESC, p.created_at DESC LIMIT 1`, [phone, todayBRT()])
    const tenantId: number | null = open[0]?.tenant_id ?? await resolveBotTenant(instance, phone, '')
    if (!tenantId) { res.json({ status: 'no_tenant' }); return }
    const t = (await getTenantSettings(tenantId))!

    // Webhook repetido: o mesmo id de mensagem só entra uma vez
    const { rows: inserted } = await pool.query(
      `INSERT INTO messages (tenant_id, phone, direction, kind, body, whatsapp_instance, external_id)
       VALUES ($1, $2, 'inbound', 'bot', '[arquivo]', $3, $4)
       ON CONFLICT (whatsapp_instance, external_id) WHERE external_id IS NOT NULL DO NOTHING
       RETURNING id`, [tenantId, phone, instance || null, message_id || null])
    if (message_id && !inserted[0]) { res.json({ status: 'duplicate' }); return }

    const { rows: cust } = await pool.query('SELECT name FROM customers WHERE phone = $1', [phone])
    const name: string = cust[0]?.name || push_name || ''
    const reply = (text: string) => sendText(phone, text, { tenantId, kind: 'bot', instance: t.instance })
      .catch(err => console.error('[bot/receipt] envio falhou:', err))

    // Sem sinal manual em aberto: não gasta leitura (pode ser foto de unha, figurinha…)
    if (!open[0] && !req.body.reading) {
      const first = t.name.split(/\s+/)[0]
      await reply(`Recebi sua imagem 📷 Se quiser falar com a ${t.name} sobre ela, é só escrever "falar com a ${first}".`)
      res.json({ status: 'no_pending' }); return
    }

    // Sem leitura automática configurada: quem confere é a dona. O bot só mostra pra onde mandar.
    if (!req.body.reading && !receiptReaderEnabled()) {
      const { rows: ap } = await pool.query(
        `SELECT a.date::TEXT AS date, LEFT(a.start_time::TEXT, 5) AS start_time
           FROM payments p JOIN appointments a ON a.id = p.appointment_id JOIN customers c ON c.id = a.customer_id
          WHERE c.phone = $1 AND p.tenant_id = $2 AND p.provider = 'pix_manual' AND p.status IN ('pending', 'expired')
          ORDER BY (p.status = 'pending') DESC, p.created_at DESC LIMIT 1`, [phone, tenantId])
      const chat = ap[0] ? ownerChatUrl(t.notifPhone, { date: ap[0].date, startTime: ap[0].start_time }) : null
      await reply(chat
        ? `Obrigada! 🙏 Quem confere o sinal é a própria *${t.name}*: encaminha esse comprovante pro WhatsApp dela 👇\n${chat}\n\nAssim que ela confirmar, eu te aviso aqui ✅`
        : `Obrigada! 🙏 Encaminha esse comprovante pra *${t.name}* conferir. Assim que ela confirmar, eu te aviso aqui ✅`)
      res.json({ status: 'sent_to_owner' }); return
    }

    const check = (r: ReceiptReading) => confirmDepositByReceipt(tenantId, phone, r)
    let reading: ReceiptReading | null = null
    let result: Awaited<ReturnType<typeof check>> | null = null
    if (typeof req.body.reading === 'object' && req.body.reading) {
      reading = req.body.reading as ReceiptReading
    } else if (!receiptReaderEnabled()) {
      await reply(`Recebi! 🙏 Vou passar pra ${t.name} conferir o comprovante e confirmar seu horário.`)
      res.json({ status: 'reader_disabled' }); return
    } else {
      try {
        const { buf, mime } = await fetchReceiptFile(String(req.body.file_url ?? ''))
        const kind = detectReceiptMime(buf, req.body.mimetype ?? mime)
        if (kind) ({ reading, result } = await readAndCheck(buf, kind, check))
        else reading = { is_pix_receipt: false }
      } catch (err) {
        console.error('[bot/receipt] leitura falhou:', err)
        reading = { is_pix_receipt: true }   // vira "ilegível": a cliente manda de novo
      }
    }
    reading ??= { is_pix_receipt: true }
    result ??= await check(reading)
    await pool.query('UPDATE messages SET body = $2 WHERE id = $1', [inserted[0]?.id, receiptSummary(reading)]).catch(() => {})

    const message = await followUpReceipt(t, phone, name, result, reading)
    if (message) await reply(message)   // confirmado: settleDeposit já avisou as duas
    res.json(result.ok ? { status: 'ok', outcome: result.outcome } : { status: result.reason, details: result.details })
  } catch (err) {
    console.error('[bot/receipt]', err)
    res.status(500).json({ error: 'Erro interno.' })
  }
})

// ── POST /api/bot/send ────────────────────────────────────────────────────────
// Envio avulso pelo n8n (transmissão semanal, aviso de áudio não entendido).
botRouter.post('/send', async (req, res) => {
  const tenantId = Number(req.body.tenant_id)
  const phone = normalizeBRPhone(String(req.body.phone ?? ''))
  const text = String(req.body.text ?? '').trim()
  const kind = req.body.kind === 'broadcast' ? 'broadcast' : 'bot'
  const settings = tenantId ? await getTenantSettings(tenantId) : null
  if (!settings || !phone || !text) { res.status(400).json({ error: 'tenant_id, phone e text são obrigatórios.' }); return }

  if (kind === 'broadcast') {
    const { rows } = await pool.query('SELECT broadcast_opt_out FROM customers WHERE phone = $1', [phone])
    if (rows[0]?.broadcast_opt_out) { res.json({ sent: false, reason: 'opt_out' }); return }
  }
  try {
    await sendText(phone, text, { tenantId, kind, instance: settings.instance })
    res.json({ sent: true })
  } catch (err) {
    console.error('[bot/send]', err)
    res.status(502).json({ sent: false, error: 'Falha no envio pela UazAPI.' })
  }
})

// ── POST /api/bot/broadcast/weekly ────────────────────────────────────────────
// Segunda de manhã o n8n pede a lista e envia uma a uma, com intervalo
// (anti-bloqueio do WhatsApp). broadcast_runs garante 1 rodada por semana
// mesmo se o n8n chamar de novo.
botRouter.post('/broadcast/weekly', async (req, res) => {
  try {
    const today = todayBRT()
    const dow = new Date(`${today}T12:00:00`).getDay()           // 0=dom
    const weekStart = addDays(today, dow === 0 ? -6 : 1 - dow)     // segunda
    const weekEnd = addDays(weekStart, 6)
    const dryRun = req.query.dry_run === '1'

    const { rows: tenants } = await pool.query(
      `SELECT id, name, slug, broadcast_note FROM tenants WHERE broadcast_enabled ORDER BY id`)
    const out = []

    for (const t of tenants) {
      const { rows: dur } = await pool.query(
        `SELECT COALESCE(MIN(duration), 60) AS d FROM services WHERE tenant_id = $1 AND active`, [t.id])
      const days = await findSlots(t.id, Number(dur[0].d), today, { maxDays: 7, perDay: 4, horizon: 1 + (Date.parse(weekEnd) - Date.parse(today)) / 86400000 })
      if (!days.length) continue

      const { rows: recipients } = await pool.query(
        `SELECT c.id, c.name, c.phone FROM customers c
         WHERE $1 = ANY(c.tenant_ids) AND NOT c.broadcast_opt_out
           AND EXISTS (SELECT 1 FROM appointments a WHERE a.customer_id = c.id AND a.tenant_id = $1
                       AND a.date >= CURRENT_DATE - 180)
         ORDER BY c.name`, [t.id])
      if (!recipients.length) continue

      if (!dryRun) {
        const { rows: run } = await pool.query(
          `INSERT INTO broadcast_runs (tenant_id, week_start, recipients) VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING RETURNING tenant_id`, [t.id, weekStart, recipients.length])
        if (!run[0]) continue   // já enviado nesta semana
      }

      const slotLines = days.map(d => `• ${formatDate(d.date)}: ${d.times.join(', ')}`).join('\n')
      const link = SITE ? `\n\n📲 Agende pelo link: ${SITE}/book/${t.slug}\nou responda essa mensagem 💬` : '\n\nResponda essa mensagem pra agendar 💬'
      const note = t.broadcast_note ? `\n\n${t.broadcast_note}` : ''
      out.push({
        tenant_id: t.id,
        tenant_slug: t.slug,
        recipients: recipients.map(r => ({
          phone: r.phone,
          name: r.name,
          text: `Oi, ${String(r.name).split(' ')[0]}! 🌸 Aqui é a *${t.name}*.${note}\n\nHorários livres essa semana:\n${slotLines}${link}\n\n_Pra não receber mais essa lista, responda SAIR._`,
        })),
      })
    }
    res.json({ week_start: weekStart, dry_run: dryRun, tenants: out })
  } catch (err) {
    console.error('[bot/broadcast]', err)
    res.status(500).json({ error: 'Erro interno.' })
  }
})

