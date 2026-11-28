import type { PoolClient } from 'pg'
import { pool } from '../db.js'
import { decryptSecret } from './secrets.js'
import { cancelPayment, createPixPayment, getPayment, type MpPayment } from './mercadopago.js'
import { notifyAppt, notifyClient, type ApptInfo, type SendMeta } from './whatsapp.js'

// Regras de agendamento num lugar só — usadas pelo site (/book), painel, API
// pública e pelo bot (/api/bot/turn). O LLM do n8n nunca marca horário: ele só
// devolve intenção + dados, e tudo passa por aqui.

export const TZ = 'America/Sao_Paulo'

export function todayBRT(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: TZ })
}
export function timeBRT(d: Date = new Date()): string {
  return d.toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false })
}
export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  return dt.toISOString().slice(0, 10)
}
export function addMinutes(time: string, minutes: number): string {
  const [h, m] = time.split(':').map(Number)
  const total = h * 60 + m + minutes
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

// ── configurações do estúdio ──────────────────────────────────────────────────

export interface TenantSettings {
  id: number
  name: string
  slug: string
  notifPhone: string | null
  instance: string | null
  allowReschedule: boolean
  depositPercent: number
  paymentTimeoutMin: number
  mpToken: string | null
  mpWebhookSecret: string | null
}

export async function getTenantSettings(tenantId: number, db: Pick<PoolClient, 'query'> = pool): Promise<TenantSettings | null> {
  const { rows } = await db.query(
    `SELECT id, name, slug, notification_phone, whatsapp_instance, allow_reschedule,
            deposit_percent, payment_timeout_min, mp_access_token_enc, mp_webhook_secret_enc
     FROM tenants WHERE id = $1`, [tenantId])
  const t = rows[0]
  if (!t) return null
  return {
    id: t.id,
    name: t.name,
    slug: t.slug,
    notifPhone: t.notification_phone || null,
    instance: t.whatsapp_instance ?? null,
    allowReschedule: t.allow_reschedule,
    depositPercent: t.deposit_percent,
    paymentTimeoutMin: t.payment_timeout_min,
    mpToken: decryptSecret(t.mp_access_token_enc),
    mpWebhookSecret: decryptSecret(t.mp_webhook_secret_enc),
  }
}

/** O estúdio cobra sinal de verdade? (percentual > 0 E Mercado Pago conectado) */
export function depositActive(t: TenantSettings): boolean {
  return t.depositPercent > 0 && !!t.mpToken
}

// ── criar agendamento ─────────────────────────────────────────────────────────

export type CreatedVia = 'panel' | 'bot' | 'api' | 'website'

export interface BookingInput {
  tenantId: number
  clientName: string
  phone: string
  serviceIds?: number[]
  serviceId?: number
  serviceSlug?: string
  date: string        // YYYY-MM-DD
  startTime: string   // HH:MM
  createdVia: CreatedVia
  rescheduleId?: string
}

export interface PaymentInfo {
  amount: number
  pixCode: string | null
  pixQrBase64: string | null
  ticketUrl: string | null
  expiresAt: string      // ISO
  payUntil: string       // HH:MM (BRT)
}

export interface BookedAppointment {
  id: string
  status: 'pending' | 'confirmed'
  serviceSlug: string | null
  serviceNames: string
  date: string
  startTime: string
  endTime: string
  totalPrice: number
  depositAmount: number
  customerId: string
}

export type BookingResult =
  | { ok: true; appointment: BookedAppointment; payment: PaymentInfo | null }
  | { ok: false; status: number; code: string; error: string }

const fail = (status: number, code: string, error: string): BookingResult => ({ ok: false, status, code, error })

const SVC_COLS = 'id, slug, name, duration, price, emoji, color, reminder_days_before'

export function normalizeBRPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '')
  return digits.length === 10 || digits.length === 11 ? `55${digits}` : digits
}

export async function createBooking(input: BookingInput): Promise<BookingResult> {
  const settings = await getTenantSettings(input.tenantId)
  if (!settings) return fail(404, 'tenant_not_found', 'Estúdio não encontrado.')

  const phone = normalizeBRPhone(input.phone)
  const clientName = input.clientName?.trim()
  if (!phone || phone.length < 12 || !clientName) return fail(400, 'invalid', 'Nome e telefone são obrigatórios.')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !/^\d{2}:\d{2}/.test(input.startTime)) {
    return fail(400, 'invalid', 'Data ou horário em formato inválido.')
  }
  if (input.rescheduleId && !settings.allowReschedule && input.createdVia !== 'panel') {
    return fail(403, 'reschedule_disabled', 'Este estúdio não faz remarcação. Cancele e agende um novo horário.')
  }

  // Serviços
  let svcs: any[]
  if (input.serviceIds?.length) {
    const ids = [...new Set(input.serviceIds.map(Number))]
    const { rows } = await pool.query(
      `SELECT ${SVC_COLS} FROM services WHERE id = ANY($1) AND tenant_id = $2 AND active = true ORDER BY array_position($1::INT[], id)`,
      [ids, input.tenantId])
    if (rows.length !== ids.length) return fail(400, 'service_not_found', 'Um ou mais serviços não encontrados.')
    svcs = rows
  } else if (input.serviceId != null || input.serviceSlug) {
    const { rows } = input.serviceId != null
      ? await pool.query(`SELECT ${SVC_COLS} FROM services WHERE id = $1 AND tenant_id = $2 AND active = true`, [input.serviceId, input.tenantId])
      : await pool.query(`SELECT ${SVC_COLS} FROM services WHERE slug = $1 AND tenant_id = $2 AND active = true`, [input.serviceSlug, input.tenantId])
    if (!rows[0]) return fail(400, 'service_not_found', 'Serviço não encontrado ou inativo.')
    svcs = rows
  } else {
    return fail(400, 'invalid', 'Informe o serviço.')
  }

  // Snapshot congelado no momento do booking (histórico não muda se o serviço mudar)
  const snapshot = svcs.map((s: any) => ({
    id: s.id, name: s.name, price: Number(s.price), duration: s.duration, emoji: s.emoji, color: s.color,
  }))
  const totalDuration = snapshot.reduce((sum, s) => sum + s.duration, 0)
  const totalPrice    = snapshot.reduce((sum, s) => sum + s.price, 0)
  const reminderDays  = Math.max(...svcs.map((s: any) => s.reminder_days_before))
  const serviceNames  = snapshot.map(s => s.name).join(' + ')
  const startTime     = input.startTime.slice(0, 5)
  const endTime       = addMinutes(startTime, totalDuration)

  const conn = await pool.connect()
  let apptId: string
  let customerId: string
  let status: 'pending' | 'confirmed'
  let depositAmount = 0
  let oldAppt: { date: string; start_time: string } | null = null
  try {
    await conn.query('BEGIN')

    // Customer global: mesma pessoa em N tenants (tenant_ids é a lista)
    const customerRes = await conn.query(
      `INSERT INTO customers (name, phone, tenant_ids) VALUES ($2, $3, ARRAY[$1::INT])
       ON CONFLICT (phone) DO UPDATE SET
         name = EXCLUDED.name,
         tenant_ids = CASE WHEN $1::INT = ANY(customers.tenant_ids)
                           THEN customers.tenant_ids
                           ELSE array_append(customers.tenant_ids, $1::INT) END
       RETURNING id`,
      [input.tenantId, clientName, phone])
    customerId = customerRes.rows[0].id

    // Remarcação: libera o horário antigo ANTES de checar disponibilidade
    // (permite empurrar o mesmo horário 30 min pra frente, por exemplo)
    let carriedPaymentId: string | null = null
    if (input.rescheduleId) {
      const { rows: old } = await conn.query(
        `UPDATE appointments SET status = 'cancelled', notes = COALESCE(notes || ' · ', '') || 'Remarcado'
         WHERE id = $1 AND customer_id = $2 AND tenant_id = $3 AND status <> 'cancelled'
         RETURNING date::TEXT, start_time::TEXT, deposit_amount`,
        [input.rescheduleId, customerId, input.tenantId])
      if (!old[0]) { await conn.query('ROLLBACK'); return fail(404, 'not_found', 'Agendamento para remarcar não encontrado.') }
      oldAppt = old[0]
      // Sinal já pago acompanha o novo horário
      const { rows: paid } = await conn.query(
        `SELECT id FROM payments WHERE appointment_id = $1 AND status = 'approved'`, [input.rescheduleId])
      if (paid[0]) { carriedPaymentId = paid[0].id; depositAmount = Number(old[0].deposit_amount) }
    }

    // Respeita expediente, almoço, bloqueios e horários passados.
    // O painel pode encaixar fora da grade (a dona manda na agenda dela).
    if (input.createdVia !== 'panel') {
      const { rows: ok } = await conn.query(
        `SELECT 1 FROM available_slots($1::DATE, NULL, $2::INT, $3::INT) WHERE slot_time = $4::TIME`,
        [input.date, input.tenantId, totalDuration, startTime])
      if (!ok[0]) { await conn.query('ROLLBACK'); return fail(409, 'slot_unavailable', 'Esse horário não está disponível.') }
    }

    const needDeposit = input.createdVia !== 'panel' && depositActive(settings) && !carriedPaymentId
    if (needDeposit) depositAmount = Math.round(totalPrice * settings.depositPercent) / 100
    status = needDeposit ? 'pending' : 'confirmed'

    const { rows } = await conn.query(
      `INSERT INTO appointments (tenant_id, customer_id, services, total_price, total_duration,
                                 date, start_time, end_time, status, created_via, reminder_date, deposit_amount)
       SELECT $1, $2, $3::JSONB, $4, $5, $6, $7::TIME, $8::TIME, $9, $10, $6::DATE - $11::INT, $12
       WHERE NOT EXISTS (
         SELECT 1 FROM appointments
         WHERE tenant_id = $1 AND date = $6 AND status <> 'cancelled'
           AND start_time < $8::TIME AND end_time > $7::TIME
       )
       RETURNING id`,
      [input.tenantId, customerId, JSON.stringify(snapshot), totalPrice, totalDuration,
       input.date, startTime, endTime, status, input.createdVia, reminderDays, depositAmount])
    if (!rows[0]) { await conn.query('ROLLBACK'); return fail(409, 'slot_taken', 'Horário já ocupado.') }
    apptId = rows[0].id

    if (carriedPaymentId) {
      await conn.query('UPDATE payments SET appointment_id = $1 WHERE id = $2', [apptId, carriedPaymentId])
    }
    await conn.query('COMMIT')
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    conn.release()
  }

  const appointment: BookedAppointment = {
    id: apptId, status, serviceSlug: svcs[0].slug ?? null, serviceNames,
    date: input.date, startTime, endTime, totalPrice, depositAmount, customerId,
  }

  // Sinal: gera o PIX depois do COMMIT (chamada externa fora da transação)
  let payment: PaymentInfo | null = null
  if (status === 'pending') {
    const expiresAt = new Date(Date.now() + settings.paymentTimeoutMin * 60 * 1000)
    try {
      const apiBase = process.env.API_PUBLIC_URL
      const mp = await createPixPayment({
        token: settings.mpToken!,
        appointmentId: apptId,
        amount: depositAmount,
        description: `Sinal ${serviceNames} — ${settings.name}`,
        payerName: clientName,
        payerPhone: phone,
        expiresAt,
        notificationUrl: apiBase ? `${apiBase}/api/payments/mercadopago/webhook?tenant=${settings.slug}` : undefined,
      })
      const td = mp.point_of_interaction?.transaction_data ?? {}
      await pool.query(
        `INSERT INTO payments (tenant_id, appointment_id, external_id, amount, pix_qr_code, pix_qr_base64, ticket_url, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [input.tenantId, apptId, String(mp.id), depositAmount, td.qr_code ?? null, td.qr_code_base64 ?? null, td.ticket_url ?? null, expiresAt])
      payment = {
        amount: depositAmount,
        pixCode: td.qr_code ?? null,
        pixQrBase64: td.qr_code_base64 ?? null,
        ticketUrl: td.ticket_url ?? null,
        expiresAt: expiresAt.toISOString(),
        payUntil: timeBRT(expiresAt),
      }
    } catch (err) {
      console.error('[booking] falha ao gerar PIX:', err)
      await pool.query(
        `UPDATE appointments SET status = 'cancelled', notes = 'Falha ao gerar o PIX do sinal' WHERE id = $1`, [apptId])
      return fail(502, 'payment_failed', 'Não foi possível gerar o PIX agora. Tente de novo em instantes.')
    }
  }

  // Avisos (assíncronos). Pelo bot, a própria resposta da conversa já é a confirmação.
  const info: ApptInfo = {
    clientName, clientPhone: phone, serviceName: serviceNames, totalPrice,
    date: input.date, startTime, endTime, depositAmount: depositAmount || undefined,
    ...(oldAppt ? { oldDate: oldAppt.date, oldStartTime: oldAppt.start_time.slice(0, 5) } : {}),
    ...(payment ? { pixCode: payment.pixCode ?? undefined, payUntil: payment.payUntil } : {}),
  }
  const meta: SendMeta = { tenantId: settings.id, kind: 'notification', customerId, appointmentId: apptId, instance: settings.instance }
  const notifyClientToo = input.createdVia !== 'bot'

  if (status === 'confirmed') {
    if (settings.notifPhone) {
      notifyAppt(input.rescheduleId ? 'reschedule' : 'new', info, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] notify admin failed:', err))
    }
    if (notifyClientToo) {
      notifyClient(input.rescheduleId ? 'rescheduled' : 'confirmed', info, phone, settings.name, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] notify client failed:', err))
    }
  } else if (notifyClientToo) {
    // Pendente: a dona só é avisada quando o sinal cair (evita ruído)
    notifyClient('deposit_requested', info, phone, settings.name, settings.notifPhone, settings.slug, meta)
      .catch(err => console.error('[whatsapp] notify deposit failed:', err))
  }

  return { ok: true, appointment, payment }
}

// ── pagamento confirmado (webhook ou checagem da cron) ────────────────────────

export type PaymentOutcome = 'confirmed' | 'confirmed_late' | 'late_conflict' | 'already' | 'ignored' | 'unknown' | 'amount_mismatch'

export async function applyProviderPayment(tenantId: number, mp: MpPayment): Promise<PaymentOutcome> {
  if (mp.status !== 'approved') return 'ignored'

  const conn = await pool.connect()
  let outcome: PaymentOutcome
  let row: any
  try {
    await conn.query('BEGIN')
    const { rows } = await conn.query(
      `SELECT p.id, p.status, p.amount, p.appointment_id,
              a.status AS appt_status, a.date::TEXT AS date, a.start_time::TEXT AS start_time,
              a.end_time::TEXT AS end_time, a.total_price, a.deposit_amount, a.customer_id,
              c.name AS client_name, c.phone AS client_phone,
              (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
                 FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS service_names
       FROM payments p
       JOIN appointments a ON a.id = p.appointment_id
       JOIN customers    c ON c.id = a.customer_id
       WHERE p.tenant_id = $1 AND p.provider = 'mercadopago'
         AND (p.external_id = $2 OR p.appointment_id::TEXT = $3)
       FOR UPDATE OF p, a`,
      [tenantId, String(mp.id), mp.external_reference ?? ''])
    row = rows[0]
    if (!row) { await conn.query('ROLLBACK'); return 'unknown' }

    if (row.status === 'approved' || row.status === 'refund_needed') {
      await conn.query('COMMIT'); return 'already'
    }
    if (Number(mp.transaction_amount) + 0.009 < Number(row.amount)) {
      await conn.query('ROLLBACK')
      console.error(`[payments] valor pago ${mp.transaction_amount} < sinal ${row.amount} (pagamento ${mp.id})`)
      return 'amount_mismatch'
    }

    if (row.appt_status === 'pending') {
      await conn.query(`UPDATE appointments SET status = 'confirmed' WHERE id = $1`, [row.appointment_id])
      outcome = 'confirmed'
    } else if (row.appt_status === 'cancelled') {
      // Pagou depois que o prazo venceu: reconfirma se o horário ainda está livre
      const { rows: clash } = await conn.query(
        `SELECT 1 FROM appointments
         WHERE tenant_id = $1 AND date = $2 AND id <> $3 AND status <> 'cancelled'
           AND start_time < $4::TIME AND end_time > $5::TIME`,
        [tenantId, row.date, row.appointment_id, row.end_time, row.start_time])
      if (clash[0]) {
        outcome = 'late_conflict'
      } else {
        await conn.query(`UPDATE appointments SET status = 'confirmed', notes = NULL WHERE id = $1`, [row.appointment_id])
        outcome = 'confirmed_late'
      }
    } else {
      outcome = 'already'
    }

    await conn.query(
      `UPDATE payments SET status = $2, paid_at = COALESCE($3::TIMESTAMPTZ, NOW()), external_id = COALESCE(external_id, $4)
       WHERE id = $1`,
      [row.id, outcome === 'late_conflict' ? 'refund_needed' : 'approved', mp.date_approved, String(mp.id)])
    await conn.query('COMMIT')
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    conn.release()
  }

  const settings = await getTenantSettings(tenantId)
  if (settings) {
    const info: ApptInfo = {
      clientName: row.client_name, clientPhone: row.client_phone, serviceName: row.service_names,
      totalPrice: Number(row.total_price), date: row.date, startTime: row.start_time.slice(0, 5),
      endTime: row.end_time.slice(0, 5), depositAmount: Number(row.amount),
    }
    const meta: SendMeta = { tenantId, kind: 'notification', customerId: row.customer_id, appointmentId: row.appointment_id, instance: settings.instance }
    if (outcome === 'confirmed' || outcome === 'confirmed_late') {
      notifyClient('deposit_paid', info, row.client_phone, settings.name, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] deposit_paid failed:', err))
      if (settings.notifPhone) {
        notifyAppt('new', info, settings.notifPhone, settings.slug, meta)
          .catch(err => console.error('[whatsapp] notify admin failed:', err))
      }
    } else if (outcome === 'late_conflict' && settings.notifPhone) {
      notifyAppt('late_payment', info, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] late_payment failed:', err))
    }
  }
  return outcome
}

// ── prazo do sinal vencido (cron a cada minuto) ───────────────────────────────

export async function expireOverduePayments(): Promise<number> {
  const { rows } = await pool.query(
    `SELECT id, tenant_id, external_id FROM payments
     WHERE status = 'pending' AND expires_at < NOW()
     ORDER BY expires_at LIMIT 50`)
  let expired = 0

  for (const p of rows) {
    try {
      const settings = await getTenantSettings(p.tenant_id)
      // Antes de cancelar, pergunta ao Mercado Pago: o webhook pode ter se perdido
      if (settings?.mpToken && p.external_id) {
        try {
          const mp = await getPayment(settings.mpToken, p.external_id)
          if (mp.status === 'approved') { await applyProviderPayment(p.tenant_id, mp); continue }
        } catch (err) {
          console.warn(`[payments] não consegui consultar ${p.external_id} antes de expirar:`, err)
        }
      }

      const conn = await pool.connect()
      let appt: any = null
      try {
        await conn.query('BEGIN')
        const { rows: pr } = await conn.query(
          `UPDATE payments SET status = 'expired' WHERE id = $1 AND status = 'pending' RETURNING appointment_id`, [p.id])
        if (pr[0]) {
          const { rows: ar } = await conn.query(
            `UPDATE appointments a SET status = 'cancelled', notes = 'Sinal não pago no prazo'
             FROM customers c
             WHERE a.id = $1 AND a.status = 'pending' AND c.id = a.customer_id
             RETURNING a.id, a.customer_id, a.date::TEXT, a.start_time::TEXT, a.total_price, c.name, c.phone,
               (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
                  FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS service_names`,
            [pr[0].appointment_id])
          appt = ar[0] ?? null
        }
        await conn.query('COMMIT')
      } catch (e) {
        await conn.query('ROLLBACK').catch(() => {})
        throw e
      } finally {
        conn.release()
      }
      if (!appt) continue
      expired++

      if (settings?.mpToken && p.external_id) {
        cancelPayment(settings.mpToken, p.external_id).catch(err => console.warn('[payments] cancelamento no MP falhou:', err))
      }
      if (settings) {
        notifyClient('deposit_expired', {
          clientName: appt.name, clientPhone: appt.phone, serviceName: appt.service_names,
          totalPrice: Number(appt.total_price), date: appt.date, startTime: appt.start_time.slice(0, 5),
        }, appt.phone, settings.name, settings.notifPhone, settings.slug, {
          tenantId: settings.id, kind: 'notification', customerId: appt.customer_id, appointmentId: appt.id, instance: settings.instance,
        }).catch(err => console.error('[whatsapp] deposit_expired failed:', err))
      }
    } catch (err) {
      console.error(`[payments] expirar ${p.id}:`, err)
    }
  }
  return expired
}

// ── cancelamento pela cliente (bot e área da cliente) ─────────────────────────

export async function cancelByClient(appointmentId: string, phone: string, tenantId?: number): Promise<boolean> {
  const raw = normalizeBRPhone(phone)
  const { rows } = await pool.query(
    `UPDATE appointments a
     SET status = 'cancelled'
     FROM customers c
     WHERE a.id = $1
       AND a.status <> 'cancelled'
       AND a.customer_id = c.id
       AND (c.phone = $2 OR c.phone = RIGHT($2, 11) OR c.phone = '55' || RIGHT($2, 11))
       AND ($3::INT IS NULL OR a.tenant_id = $3)
     RETURNING a.id, a.tenant_id, a.customer_id, a.date::TEXT, a.start_time::TEXT, a.total_price,
       c.name AS client_name, c.phone AS client_phone,
       (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
        FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS service_name`,
    [appointmentId, raw, tenantId ?? null])
  const r = rows[0]
  if (!r) return false

  // Cobrança pendente deixa de valer
  const { rows: pend } = await pool.query(
    `UPDATE payments SET status = 'cancelled' WHERE appointment_id = $1 AND status = 'pending' RETURNING external_id`, [r.id])
  const settings = await getTenantSettings(r.tenant_id)
  if (settings?.mpToken && pend[0]?.external_id) {
    cancelPayment(settings.mpToken, pend[0].external_id).catch(() => {})
  }
  if (settings) {
    const info: ApptInfo = {
      clientName: r.client_name, clientPhone: r.client_phone, serviceName: r.service_name,
      totalPrice: Number(r.total_price), date: r.date, startTime: r.start_time.slice(0, 5),
    }
    const meta: SendMeta = { tenantId: r.tenant_id, kind: 'notification', customerId: r.customer_id, appointmentId: r.id, instance: settings.instance }
    if (settings.notifPhone) {
      notifyAppt('client_cancel', info, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] notify admin client_cancel failed:', err))
    }
    if (tenantId == null) {
      // Pela área da cliente manda confirmação; pelo bot a resposta da conversa já confirma
      notifyClient('client_cancelled', info, r.client_phone, settings.name, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] notify client cancel failed:', err))
    }
  }
  return true
}
