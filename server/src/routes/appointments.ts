import { Router } from 'express'
import { pool } from '../db.js'
import { requireAuth, optionalAdmin } from '../middleware/auth.js'
import { resolveTenant } from '../utils.js'
import { botChatUrl, notifyAppt, ownerChatUrl } from '../lib/whatsapp.js'
import {
  createBooking, cancelByClient, confirmDepositByOwner, confirmDepositByReceipt, followUpReceipt,
  getTenantSettings, normalizeBRPhone, timeBRT, type CreatedVia,
} from '../lib/booking.js'
import { MAX_RECEIPT_BYTES, detectReceiptMime, readReceipt, receiptReaderEnabled } from '../lib/receiptReader.js'

export const appointmentsRouter = Router()

// all_service_names a partir do snapshot JSONB, preservando a ordem escolhida
const ALL_SERVICE_NAMES_SQL = `
  (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
   FROM jsonb_array_elements(a.services) WITH ORDINALITY e)`

async function tenantMeta(tenantId: number): Promise<{
  slug: string; notifPhone: string | null; tenantName: string; instance: string | null
}> {
  const { rows } = await pool.query(`
    SELECT slug, name AS tenant_name, whatsapp_instance, notification_phone AS notif_phone
    FROM tenants WHERE id = $1
  `, [tenantId])
  return {
    slug:       rows[0]?.slug ?? '',
    notifPhone: rows[0]?.notif_phone ?? null,
    tenantName: rows[0]?.tenant_name ?? '',
    instance:   rows[0]?.whatsapp_instance ?? null,
  }
}

// GET /api/appointments — admin, scoped to tenant
appointmentsRouter.get('/', requireAuth, async (req, res) => {
  const { start, end, status, phone, id } = req.query as Record<string, string>
  const tenantId = req.admin!.tenant_id

  let sql = `
    SELECT a.id,
      a.date::TEXT, a.start_time::TEXT, a.end_time::TEXT, a.status,
      c.name  AS client_name, c.phone AS client_phone,
      (a.services->0->>'id')::INT        AS service_id,
      a.services->0->>'name'             AS service_name,
      (a.services->0->>'duration')::INT  AS service_duration,
      (a.services->0->>'price')::NUMERIC AS service_price,
      a.services->0->>'color'            AS service_color,
      a.services->0->>'emoji'            AS service_emoji,
      a.total_price, a.total_duration,
      a.created_via, a.notes, a.deposit_amount, p.status AS payment_status,
      ${ALL_SERVICE_NAMES_SQL} AS all_service_names
    FROM appointments a
    JOIN customers c ON c.id = a.customer_id
    LEFT JOIN payments p ON p.appointment_id = a.id
    WHERE a.tenant_id = $1
  `
  const params: unknown[] = [tenantId]

  // ?id= : link de um toque do WhatsApp da dona abre direto esse agendamento
  if (id) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) { res.json({ appointments: [] }); return }
    params.push(id); sql += ` AND a.id = $${params.length}`
  }
  if (phone) { params.push(phone.replace(/\D/g,'')); sql += ` AND c.phone LIKE '%' || $${params.length}` }
  if (start) { params.push(start); sql += ` AND a.date >= $${params.length}` }
  if (end)   { params.push(end);   sql += ` AND a.date <= $${params.length}` }
  if (status) {
    if (status === 'active') { sql += ` AND a.status <> 'cancelled'` }
    else { params.push(status); sql += ` AND a.status = $${params.length}` }
  }
  sql += ` ORDER BY a.date, a.start_time`

  const { rows } = await pool.query(sql, params)
  res.json({
    appointments: rows.map(r => ({
      id:           r.id,
      service:      null,
      service_id:   r.service_id,
      date:         r.date,
      start_time:   r.start_time.slice(0, 5),
      end_time:     r.end_time.slice(0, 5),
      status:       r.status,
      client_name:  r.client_name,
      client_phone: r.client_phone,
      service_name:      r.service_name,
      all_service_names: r.all_service_names,
      service_duration:  Number(r.service_duration),
      service_price:     Number(r.service_price),
      service_color:     r.service_color,
      service_emoji:     r.service_emoji,
      total_price:       Number(r.total_price),
      total_duration:    Number(r.total_duration),
      created_via:       r.created_via,
      notes:             r.notes,
      deposit_amount:    Number(r.deposit_amount),
      payment_status:    r.payment_status ?? null,
    })),
  })
})

// GET /api/appointments/client?phone=...&studio=...&status=confirmed — bot (público)
appointmentsRouter.get('/client', async (req, res) => {
  try {
    const { phone, studio, status } = req.query as Record<string, string>
    if (!phone || !studio) {
      res.status(400).json({ error: 'Parâmetros obrigatórios: phone, studio' }); return
    }

    const tenantId = await resolveTenant(studio)
    if (!tenantId) { res.status(404).json({ error: 'Estúdio não encontrado.' }); return }

    const rawPhone = normalizeBRPhone(phone)
    let sql = `
      SELECT a.id, a.date::TEXT, a.start_time::TEXT, a.end_time::TEXT, a.status,
             a.services->0->>'name'             AS service_name,
             (a.services->0->>'duration')::INT  AS service_duration,
             (a.services->0->>'price')::NUMERIC AS service_price,
             a.total_price, a.total_duration,
             ${ALL_SERVICE_NAMES_SQL} AS all_service_names
      FROM appointments a
      JOIN customers c ON c.id = a.customer_id
      WHERE a.tenant_id = $1 AND c.phone = $2
    `
    const params: unknown[] = [tenantId, rawPhone]

    if (status === 'active') { sql += ` AND a.status <> 'cancelled'` }
    else if (status)         { params.push(status); sql += ` AND a.status = $${params.length}` }

    sql += ` ORDER BY a.date, a.start_time`

    const { rows } = await pool.query(sql, params)
    res.json({ appointments: rows })
  } catch (err) {
    console.error('[appointments/client]', err)
    res.status(500).json({ error: 'Erro interno.' })
  }
})

// POST /api/appointments — site (/book), painel e integrações
// Aceita service_ids (multi), service_id ou service (slug). Regras em lib/booking.ts.
// created_via 'panel' só vale com JWT da dona (encaixe fora da grade, sem sinal).
appointmentsRouter.post('/', optionalAdmin, async (req, res) => {
  try {
    const { client_name, client_phone, phone, service, service_id, service_ids, date, start_time, created_via, studio, studio_id, reschedule_id } = req.body

    let tenantId: number | null = req.admin?.tenant_id ?? null
    if (!tenantId && studio_id) tenantId = Number(studio_id)
    if (!tenantId && studio) tenantId = await resolveTenant(studio)
    if (!tenantId) { res.status(400).json({ error: 'Parâmetro studio é obrigatório.' }); return }

    const requested = String(created_via ?? 'api')
    const createdVia: CreatedVia = requested === 'panel'
      ? (req.admin ? 'panel' : 'website')
      : (['bot', 'website', 'api'].includes(requested) ? requested as CreatedVia : 'api')

    const result = await createBooking({
      tenantId,
      clientName: client_name ?? req.body.name ?? '',
      phone: String(client_phone ?? phone ?? ''),
      serviceIds: Array.isArray(service_ids) ? service_ids.map(Number) : undefined,
      serviceId: service_id != null ? Number(service_id) : undefined,
      serviceSlug: service,
      date, startTime: String(start_time ?? ''),
      createdVia,
      rescheduleId: reschedule_id || undefined,
    })
    if (!result.ok) { res.status(result.status).json({ error: result.error, code: result.code }); return }

    const a = result.appointment
    res.status(201).json({
      id: a.id, status: a.status, service: a.serviceSlug, date: a.date,
      start_time: a.startTime, end_time: a.endTime,
      total_price: a.totalPrice, deposit_amount: a.depositAmount,
      payment: result.payment && {
        mode:       result.payment.mode,
        amount:     result.payment.amount,
        pix_key:    result.payment.pixKey ?? null,
        receiver_name: result.payment.receiverName ?? null,
        owner_chat_url: result.payment.ownerChatUrl ?? null,
        bot_chat_url: result.payment.botChatUrl ?? null,
        pix_code:   result.payment.pixCode,
        pix_qr_base64: result.payment.pixQrBase64,
        ticket_url: result.payment.ticketUrl,
        expires_at: result.payment.expiresAt,
        pay_until:  result.payment.payUntil,
      },
    })
  } catch (err) {
    console.error('[appointments/create]', err)
    res.status(500).json({ error: 'Erro interno.' })
  }
})

// GET /api/appointments/:id/payment — público (id é UUID). A página de
// agendamento consulta aqui enquanto a cliente paga o PIX.
appointmentsRouter.get('/:id/payment', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) { res.status(404).json({ error: 'Não encontrado.' }); return }
  const { rows } = await pool.query(
    `SELECT a.status AS appointment_status, p.status, p.amount, p.pix_qr_code, p.pix_qr_base64,
            p.ticket_url, p.expires_at, p.provider, t.pix_key, t.pix_receiver_name, t.notification_phone,
            t.name AS studio_name, t.slug AS studio_slug, a.date::TEXT AS date,
            LEFT(a.start_time::TEXT, 5) AS start_time, a.total_price, c.name AS client_name,
            (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
               FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS services
     FROM appointments a
     JOIN tenants t ON t.id = a.tenant_id
     JOIN customers c ON c.id = a.customer_id
     LEFT JOIN payments p ON p.appointment_id = a.id
     WHERE a.id = $1`, [req.params.id])
  if (!rows[0]) { res.status(404).json({ error: 'Não encontrado.' }); return }
  const r = rows[0]
  res.json({
    // Dados pra página /pagar/:id (sem telefone: o link é tudo que ela precisa)
    studio_name: r.studio_name, studio_slug: r.studio_slug,
    client_first_name: String(r.client_name ?? '').trim().split(/\s+/)[0] || null,
    services: r.services, date: r.date, start_time: r.start_time, total_price: Number(r.total_price),
    pay_until: r.expires_at ? timeBRT(new Date(r.expires_at)) : null,
    appointment_status: r.appointment_status,
    payment_status: r.status ?? null,
    amount: r.amount != null ? Number(r.amount) : null,
    pix_code: r.pix_qr_code, pix_qr_base64: r.pix_qr_base64, ticket_url: r.ticket_url,
    expires_at: r.expires_at,
    mode: r.provider === 'pix_manual' ? 'pix_manual' : r.provider ? 'mercadopago' : null,
    pix_key: r.provider === 'pix_manual' ? r.pix_key : null,
    receiver_name: r.provider === 'pix_manual' ? r.pix_receiver_name : null,
    // PIX manual: a cliente manda o comprovante direto pra dona
    owner_chat_url: r.provider === 'pix_manual' ? ownerChatUrl(r.notification_phone, { date: r.date, startTime: r.start_time }) : null,
    bot_chat_url: r.provider === 'pix_manual' ? botChatUrl({ date: r.date, startTime: r.start_time }) : null,
  })
})

// POST /api/appointments/:id/receipt — público (id é UUID). A cliente anexa o
// comprovante (print ou PDF, em base64) na página /pagar/:id; a API lê, confere
// e confirma na hora. Mesma conferência do bot.
appointmentsRouter.post('/:id/receipt', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) { res.status(404).json({ error: 'Não encontrado.' }); return }
  try {
    const { rows } = await pool.query(
      `SELECT a.tenant_id, c.phone, c.name FROM appointments a JOIN customers c ON c.id = a.customer_id WHERE a.id = $1`,
      [req.params.id])
    if (!rows[0]) { res.status(404).json({ error: 'Não encontrado.' }); return }
    if (!receiptReaderEnabled()) {
      res.status(503).json({ error: 'A leitura automática está indisponível agora. Mande o comprovante pra dona do estúdio.' }); return
    }

    const b64 = String(req.body?.file_base64 ?? '').replace(/^data:[^,]*,/, '')
    const buf = Buffer.from(b64, 'base64')
    if (!buf.length) { res.status(400).json({ error: 'Anexe o comprovante.' }); return }
    if (buf.length > MAX_RECEIPT_BYTES) { res.status(413).json({ error: 'Arquivo grande demais (máx. 6 MB). Mande um print.' }); return }
    const mime = detectReceiptMime(buf, req.body?.mime)
    if (!mime) { res.status(415).json({ error: 'Mande uma imagem (print/foto) ou o PDF do comprovante.' }); return }

    const settings = (await getTenantSettings(rows[0].tenant_id))!
    const reading = await readReceipt(buf, mime)
    const result = await confirmDepositByReceipt(settings.id, rows[0].phone, reading, req.params.id)
    const message = await followUpReceipt(settings, rows[0].phone, rows[0].name ?? '', result, reading)
    const confirmed = result.ok && (result.outcome === 'confirmed' || result.outcome === 'confirmed_late' || result.outcome === 'already')
    res.json({
      status: result.ok ? result.outcome : result.reason,
      confirmed,
      message: message ?? (confirmed ? 'Sinal confirmado! Seu horário está garantido ✅' : null),
      details: result.ok ? [] : result.details,
    })
  } catch (err) {
    console.error('[appointments/receipt]', err)
    res.status(502).json({ error: 'Não consegui ler o comprovante agora. Tente de novo em instantes ou mande pra dona do estúdio.' })
  }
})

// PATCH /api/appointments/:id/deposit-paid — a dona confirma o sinal no painel
// (PIX manual sem comprovante, ou plano B se o webhook do Mercado Pago falhar)
appointmentsRouter.patch('/:id/deposit-paid', requireAuth, async (req, res) => {
  if (!req.admin) { res.status(403).json({ error: 'Só a dona do estúdio pode confirmar o sinal.' }); return }
  try {
    const outcome = await confirmDepositByOwner(req.admin.tenant_id, req.params.id)
    if (outcome === 'unknown') { res.status(404).json({ error: 'Esse agendamento não tem sinal pra confirmar.' }); return }
    if (outcome === 'late_conflict') { res.status(409).json({ error: 'O horário já foi ocupado por outra cliente. Combine um novo horário ou devolva o sinal.', outcome }); return }
    res.json({ outcome })
  } catch (err) {
    console.error('[appointments/deposit-paid]', err)
    res.status(500).json({ error: 'Erro interno.' })
  }
})

// PATCH /api/appointments/:id/cancel — admin (JWT) ou bot (apikey + studio no body)
appointmentsRouter.patch('/:id/cancel', requireAuth, async (req, res) => {
  const { reason, studio } = req.body as { reason?: string; studio?: string }

  let tenantId = req.admin?.tenant_id
  if (!tenantId) {
    if (!studio) { res.status(400).json({ error: 'Parâmetro studio é obrigatório.' }); return }
    const resolved = await resolveTenant(studio)
    if (!resolved) { res.status(404).json({ error: 'Estúdio não encontrado.' }); return }
    tenantId = resolved
  }

  const { rows } = await pool.query(
    `UPDATE appointments SET status = 'cancelled', notes = COALESCE($1, notes)
     WHERE id = $2 AND tenant_id = $3
     RETURNING id, status, date::TEXT, start_time::TEXT, customer_id, total_price,
       (SELECT name  FROM customers WHERE id = customer_id) AS client_name,
       (SELECT phone FROM customers WHERE id = customer_id) AS client_phone,
       (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
        FROM jsonb_array_elements(services) WITH ORDINALITY e) AS service_name`,
    [reason ?? null, req.params.id, tenantId]
  )
  if (!rows[0]) { res.status(404).json({ error: 'Agendamento não encontrado.' }); return }
  const r = rows[0]
  // Cobrança de sinal pendente deixa de valer
  await pool.query(`UPDATE payments SET status = 'cancelled' WHERE appointment_id = $1 AND status = 'pending'`, [r.id])

  tenantMeta(tenantId).then(({ slug, notifPhone, instance }) => {
    if (!notifPhone) return
    notifyAppt('cancel', {
      clientName:  r.client_name,
      clientPhone: r.client_phone,
      serviceName: r.service_name,
      totalPrice:  Number(r.total_price),
      date:        r.date,
      startTime:   r.start_time.slice(0, 5),
    }, notifPhone, slug, {
      tenantId: tenantId!, kind: 'notification', customerId: r.customer_id, appointmentId: r.id, instance,
    }).catch(err => console.error('[whatsapp] notify cancel failed:', err))
  }).catch(() => {})

  res.json({ id: r.id, status: r.status })
})

// PATCH /api/appointments/:id/client-cancel — público, verificado pelo telefone da cliente
appointmentsRouter.patch('/:id/client-cancel', async (req, res) => {
  const { phone } = req.body as { phone?: string }
  if (!phone) { res.status(400).json({ error: 'Telefone obrigatório.' }); return }
  const ok = await cancelByClient(req.params.id, phone)
  if (!ok) { res.status(404).json({ error: 'Agendamento não encontrado ou telefone inválido.' }); return }
  res.json({ id: req.params.id, status: 'cancelled' })
})
