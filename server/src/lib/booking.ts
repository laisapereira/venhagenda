import type { PoolClient } from 'pg'
import { pool } from '../db.js'
import { decryptSecret } from './secrets.js'
import { cancelPayment, createPixPayment, getPayment, type MpPayment } from './mercadopago.js'
import { formatPhone, notifyAppt, notifyClient, botChatUrl, ownerApptLink, ownerChatUrl, sendText, type ApptInfo, type SendMeta } from './whatsapp.js'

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
  paymentMode: 'mercadopago' | 'pix_manual'
  pixKey: string | null
  pixReceiverName: string | null
  pixBank: string | null
}

export async function getTenantSettings(tenantId: number, db: Pick<PoolClient, 'query'> = pool): Promise<TenantSettings | null> {
  const { rows } = await db.query(
    `SELECT id, name, slug, notification_phone, whatsapp_instance, allow_reschedule,
            deposit_percent, payment_timeout_min, mp_access_token_enc, mp_webhook_secret_enc,
            payment_mode, pix_key, pix_receiver_name, pix_bank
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
    paymentMode: t.payment_mode === 'pix_manual' ? 'pix_manual' : 'mercadopago',
    pixKey: t.pix_key || null,
    pixReceiverName: t.pix_receiver_name || null,
    pixBank: t.pix_bank || null,
  }
}

/** O estúdio cobra sinal de verdade? (percentual > 0 e o meio de pagamento configurado) */
export function depositActive(t: TenantSettings): boolean {
  if (t.depositPercent <= 0) return false
  return t.paymentMode === 'pix_manual' ? !!t.pixKey && !!t.pixReceiverName : !!t.mpToken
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
  mode: 'mercadopago' | 'pix_manual'
  amount: number
  pixKey?: string | null         // pix_manual: chave do banco da dona
  receiverName?: string | null   // pix_manual: nome do recebedor
  ownerChatUrl?: string | null   // pix_manual: wa.me da dona pra mandar o comprovante
  botChatUrl?: string | null     // pix_manual: wa.me do bot (lê o comprovante) — caminho principal no site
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

/**
 * Telefone canônico: 55 + DDD + número, celular SEMPRE com o 9.
 * Contas antigas de WhatsApp chegam sem o 9 (557193022817) e no site a cliente digita
 * com ele (5571993022817): sem isso, viram duas pessoas (migration 010 acertou o legado).
 * Celular = número local começando com 6–9; fixo (2–5) fica como está.
 */
export function normalizeBRPhone(phone: string): string {
  let d = phone.replace(/\D/g, '')
  if (d.length === 10 || d.length === 11) d = `55${d}`
  if (d.length === 12 && d.startsWith('55') && /[6-9]/.test(d[4])) d = `${d.slice(0, 4)}9${d.slice(4)}`
  return d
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
  if (status === 'pending' && settings.paymentMode === 'pix_manual') {
    // PIX manual: sem chamada externa. A cliente paga na chave e manda o comprovante.
    const expiresAt = new Date(Date.now() + settings.paymentTimeoutMin * 60 * 1000)
    await pool.query(
      `INSERT INTO payments (tenant_id, appointment_id, provider, amount, expires_at) VALUES ($1, $2, 'pix_manual', $3, $4)`,
      [input.tenantId, apptId, depositAmount, expiresAt])
    payment = {
      mode: 'pix_manual', amount: depositAmount, pixKey: settings.pixKey, receiverName: settings.pixReceiverName,
      ownerChatUrl: ownerChatUrl(settings.notifPhone, { date: input.date, startTime }),
      botChatUrl: botChatUrl({ date: input.date, startTime }),
      pixCode: null, pixQrBase64: null, ticketUrl: null,
      expiresAt: expiresAt.toISOString(), payUntil: timeBRT(expiresAt),
    }
  } else if (status === 'pending') {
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
        mode: 'mercadopago',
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
    date: input.date, startTime, endTime, depositAmount: depositAmount || undefined, appointmentId: apptId,
    ...(oldAppt ? { oldDate: oldAppt.date, oldStartTime: oldAppt.start_time.slice(0, 5) } : {}),
    ...(payment ? {
      pixCode: payment.pixCode ?? undefined, payUntil: payment.payUntil,
      pixKey: payment.pixKey ?? undefined, pixReceiverName: payment.receiverName ?? undefined,
      ownerPhone: settings.notifPhone,
    } : {}),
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
  } else {
    // Pendente. Mercado Pago: a dona só é avisada quando o sinal cair (evita ruído).
    // PIX manual: a cliente pode mandar o comprovante pra ela mesma — então a dona já
    // recebe a reserva com o link de um toque pra confirmar quando vir o PIX no extrato.
    if (payment?.mode === 'pix_manual' && settings.notifPhone) {
      notifyAppt('deposit_pending', info, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] notify deposit_pending failed:', err))
    }
    if (notifyClientToo) {
      notifyClient('deposit_requested', info, phone, settings.name, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] notify deposit failed:', err))
    }
  }

  return { ok: true, appointment, payment }
}

// ── sinal pago: um caminho só pra webhook do MP, comprovante e dona ──────────

export type PaymentOutcome =
  | 'confirmed' | 'confirmed_late' | 'late_conflict' | 'already'
  | 'ignored' | 'unknown' | 'amount_mismatch' | 'receipt_reused'

export interface ReceiptData {
  e2e: string
  payer: string | null
  amount: number
  paidAt: string | null   // ISO
}

interface SettleInput {
  tenantId: number
  /** Como achar a cobrança */
  where: { paymentId?: string; externalId?: string; appointmentId?: string }
  verifiedBy: 'webhook' | 'receipt' | 'owner'
  amountPaid?: number       // confere com o sinal quando informado
  paidAt?: string | null
  externalId?: string
  receipt?: ReceiptData
}

async function settleDeposit(input: SettleInput): Promise<PaymentOutcome> {
  const conn = await pool.connect()
  let outcome: PaymentOutcome
  let row: any
  try {
    await conn.query('BEGIN')
    const { rows } = await conn.query(
      `SELECT p.id, p.status, p.amount, p.appointment_id,
              a.status AS appt_status, a.date::TEXT AS date, a.start_time::TEXT AS start_time,
              a.end_time::TEXT AS end_time, a.total_price, a.customer_id,
              c.name AS client_name, c.phone AS client_phone,
              (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
                 FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS service_names
       FROM payments p
       JOIN appointments a ON a.id = p.appointment_id
       JOIN customers    c ON c.id = a.customer_id
       WHERE p.tenant_id = $1
         AND (p.id::TEXT = $2 OR (p.external_id IS NOT NULL AND p.external_id = $3) OR p.appointment_id::TEXT = $4)
       FOR UPDATE OF p, a`,
      [input.tenantId, input.where.paymentId ?? '', input.where.externalId ?? '', input.where.appointmentId ?? ''])
    row = rows[0]
    if (!row) { await conn.query('ROLLBACK'); return 'unknown' }

    if (row.status === 'approved' || row.status === 'refund_needed') {
      await conn.query('COMMIT'); return 'already'
    }
    if (input.amountPaid != null && input.amountPaid + 0.009 < Number(row.amount)) {
      await conn.query('ROLLBACK')
      console.error(`[payments] valor pago ${input.amountPaid} < sinal ${row.amount} (cobrança ${row.id})`)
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
        [input.tenantId, row.date, row.appointment_id, row.end_time, row.start_time])
      if (clash[0]) {
        outcome = 'late_conflict'
      } else {
        await conn.query(`UPDATE appointments SET status = 'confirmed', notes = NULL WHERE id = $1`, [row.appointment_id])
        outcome = 'confirmed_late'
      }
    } else {
      outcome = 'already'
    }

    const r = input.receipt
    await conn.query(
      `UPDATE payments SET status = $2, paid_at = COALESCE($3::TIMESTAMPTZ, NOW()),
         external_id = COALESCE(external_id, $4), verified_by = $5,
         receipt_e2e = COALESCE($6, receipt_e2e), receipt_payer = COALESCE($7, receipt_payer),
         receipt_amount = COALESCE($8, receipt_amount), receipt_paid_at = COALESCE($9::TIMESTAMPTZ, receipt_paid_at)
       WHERE id = $1`,
      [row.id, outcome === 'late_conflict' ? 'refund_needed' : 'approved', input.paidAt ?? null,
       input.externalId ?? null, input.verifiedBy,
       r?.e2e ?? null, r?.payer ?? null, r?.amount ?? null, r?.paidAt ?? null])
    await conn.query('COMMIT')
  } catch (e: any) {
    await conn.query('ROLLBACK').catch(() => {})
    if (e?.code === '23505' && String(e?.constraint ?? '').includes('receipt_e2e')) return 'receipt_reused'
    throw e
  } finally {
    conn.release()
  }

  const settings = await getTenantSettings(input.tenantId)
  if (settings) {
    const info: ApptInfo = {
      clientName: row.client_name, clientPhone: row.client_phone, serviceName: row.service_names,
      totalPrice: Number(row.total_price), date: row.date, startTime: row.start_time.slice(0, 5),
      endTime: row.end_time.slice(0, 5), depositAmount: Number(row.amount), appointmentId: row.appointment_id,
      depositProof: input.verifiedBy === 'receipt' ? `comprovante · ID ${input.receipt?.e2e ?? '?'}`
        : input.verifiedBy === 'owner' ? 'confirmado por você' : undefined,
    }
    const meta: SendMeta = { tenantId: input.tenantId, kind: 'notification', customerId: row.customer_id, appointmentId: row.appointment_id, instance: settings.instance }
    if (outcome === 'confirmed' || outcome === 'confirmed_late') {
      notifyClient('deposit_paid', info, row.client_phone, settings.name, settings.notifPhone, settings.slug, meta)
        .catch(err => console.error('[whatsapp] deposit_paid failed:', err))
      // Confirmado pela própria dona no painel: ela já sabe, não precisa de aviso
      if (settings.notifPhone && input.verifiedBy !== 'owner') {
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

/** Webhook do Mercado Pago (ou checagem da cron): só pagamento aprovado conta. */
export async function applyProviderPayment(tenantId: number, mp: MpPayment): Promise<PaymentOutcome> {
  if (mp.status !== 'approved') return 'ignored'
  return settleDeposit({
    tenantId, verifiedBy: 'webhook',
    where: { externalId: String(mp.id), appointmentId: mp.external_reference ?? undefined },
    amountPaid: Number(mp.transaction_amount), paidAt: mp.date_approved, externalId: String(mp.id),
  })
}

/** A dona marcou "Sinal recebido" no painel (vale pra PIX manual e como plano B do MP). */
export async function confirmDepositByOwner(tenantId: number, appointmentId: string): Promise<PaymentOutcome> {
  return settleDeposit({ tenantId, verifiedBy: 'owner', where: { appointmentId } })
}

// ── comprovante PIX lido pelo n8n (modelo de visão) ──────────────────────────

/** O que o modelo de visão extraiu da imagem (formato do JSON pedido no n8n). */
export interface ReceiptReading {
  is_pix_receipt?: boolean
  receiver_name?: string | null
  amount?: number | string | null
  paid_at?: string | null          // "2026-11-28T14:05" ou "28/11/2026 14:05"
  e2e_id?: string | null
  payer_name?: string | null
  receiver_bank?: string | null    // instituição de destino ("Nu Pagamentos S.A.")
  receiver_key?: string | null     // chave de destino, às vezes mascarada ("•••.456.789-••")
  is_scheduled?: boolean | null    // PIX AGENDADO: ainda não saiu da conta (não confirma)
}

const NAME_STOP = new Set(['da', 'de', 'do', 'das', 'dos', 'e'])
const nameTokens = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(t => t && !NAME_STOP.has(t))

/**
 * O nome no comprovante é o da dona? Bancos abreviam ("MICHELLE C S CORREIA"),
 * então: 1º nome igual + pelo menos mais um nome (inteiro ou pela inicial).
 */
export function receiverMatches(configured: string, read: string): boolean {
  const want = nameTokens(configured)
  const got = nameTokens(read)
  if (!want.length || !got.length || !got.includes(want[0])) return false
  const rest = want.slice(1)
  if (!rest.length) return true
  return rest.some(w => got.includes(w) || got.some(g => g.length === 1 && g === w[0]))
}

const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

// Nome comercial ↔ razão social que aparece no comprovante
const BANK_ALIASES: [string, RegExp][] = [
  ['nubank',        /\bnu ?bank\b|\bnu pagamentos\b|\bnu financeira\b|^nu$/],
  ['mercadopago',   /\bmercado ?pago\b/],
  ['picpay',        /\bpic ?pay\b/],
  ['inter',         /\b(banco )?inter\b/],
  ['c6',            /\bc6\b/],
  ['pagbank',       /\bpag ?bank\b|\bpag ?seguro\b/],
  ['caixa',         /\bcaixa\b|\bcef\b/],
  ['bb',            /\bbanco do brasil\b|^bb$/],
  ['itau',          /\bitau\b/],
  ['bradesco',      /\bbradesco\b|\bnext\b/],
  ['santander',     /\bsantander\b/],
  ['sicoob',        /\bsicoob\b|\bbancoob\b/],
  ['sicredi',       /\bsicredi\b/],
  ['neon',          /\bneon\b/],
  ['original',      /\boriginal\b/],
  ['will',          /\bwill ?bank\b/],
  ['btg',           /\bbtg\b/],
  ['xp',            /\bxp\b/],
  ['stone',         /\bstone\b/],
  ['infinitepay',   /\binfinite ?pay\b|\bcloudwalk\b/],
]
const BANK_FILLER = new Set(['banco', 'bco', 'sa', 's', 'a', 'instituicao', 'de', 'do', 'da', 'pagamento', 'pagamentos', 'ip', 'ltda', 'me', 'financeira', 'multiplo', 'digital', 'bank'])

function bankId(s: string): string | null {
  const t = plain(s).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  for (const [id, re] of BANK_ALIASES) if (re.test(t)) return id
  return null
}

/** O banco de destino lido no comprovante é o banco da dona? ("Nubank" ≈ "NU PAGAMENTOS - IP") */
export function bankMatches(configured: string, read: string): boolean {
  const a = bankId(configured), b = bankId(read)
  if (a && b) return a === b
  // Banco fora da lista: algum nome significativo em comum
  const toks = (s: string) => plain(s).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length >= 3 && !BANK_FILLER.has(w))
  const want = toks(configured)
  return toks(read).some(w => want.includes(w))
}

const MASK = /[*•●∗·]/
/**
 * A chave lida bate com a cadastrada? Bancos mascaram ("•••.456.789-••",
 * "mi****@icloud.com"): cada trecho mascarado vira curinga e o visível tem que bater.
 * Retorna null quando não dá pra conferir (nada visível).
 */
export function keyMatches(configured: string, read: string): boolean | null {
  const numeric = /^[\d\s.()+/-]+$/.test(configured.trim())
  const clean = (s: string) => numeric ? s.replace(/[\s.()+/-]/g, '') : plain(s).replace(/\s/g, '')
  const r = clean(read)
  const visible = r.replace(new RegExp(MASK.source, 'g'), '')
  if (visible.length < 3) return null
  const pattern = new RegExp('^' + r.split(new RegExp(`${MASK.source}+`)).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
  const c = clean(configured)
  // Celular: com ou sem o 55 na frente
  const candidates = numeric ? [c, c.replace(/^55(?=\d{10,11}$)/, ''), /^\d{10,11}$/.test(c) ? `55${c}` : c] : [c]
  return candidates.some(x => pattern.test(x))
}

function parseAmount(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const s = v.replace(/[^\d,.-]/g, '')
  const n = Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** "28/11/2026 14:05" | "2026-11-28T14:05" → Date (horário de Brasília) */
function parseBRDateTime(v: string | null | undefined): Date | null {
  if (!v) return null
  let m = v.match(/(\d{2})\/(\d{2})\/(\d{4})\D+(\d{1,2}):(\d{2})/)
  if (m) return new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4].padStart(2, '0')}:${m[5]}:00-03:00`)
  m = v.match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/)
  if (m) return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4].padStart(2, '0')}:${m[5]}:00${/[+-]\d{2}:?\d{2}$|Z$/.test(v) ? '' : '-03:00'}`)
  return null
}

export type ReceiptResult =
  | { ok: true; outcome: PaymentOutcome; amount: number; appointment: { date: string; startTime: string; services: string } }
  | { ok: false; reason: 'not_receipt' | 'no_pending' | 'mismatch' | 'reused' | 'unreadable' | 'scheduled'; details: string[]; appointmentId?: string }

/**
 * Confere o comprovante lido e confirma o sinal. `appointmentId` restringe a um
 * agendamento (página /pagar/:id); sem ele, vale a cobrança manual mais recente da cliente (bot).
 */
export async function confirmDepositByReceipt(tenantId: number, phone: string, reading: ReceiptReading, appointmentId?: string): Promise<ReceiptResult> {
  if (!reading.is_pix_receipt) return { ok: false, reason: 'not_receipt', details: [] }
  const settings = await getTenantSettings(tenantId)
  if (!settings) return { ok: false, reason: 'no_pending', details: [] }

  // Cobrança manual dessa cliente ainda aberta (ou vencida há pouco: pagou atrasado)
  const { rows } = await pool.query(
    `SELECT p.id, p.amount, p.created_at, p.status, a.id AS appointment_id, a.date::TEXT AS date, LEFT(a.start_time::TEXT, 5) AS start_time,
            (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
               FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS services
     FROM payments p
     JOIN appointments a ON a.id = p.appointment_id
     JOIN customers    c ON c.id = a.customer_id
     WHERE p.tenant_id = $1 AND c.phone = $2 AND p.provider = 'pix_manual'
       AND p.status IN ('pending', 'expired') AND a.date >= $3
       AND ($4 = '' OR a.id::TEXT = $4)
     ORDER BY (p.status = 'pending') DESC, p.created_at DESC
     LIMIT 1`, [tenantId, normalizeBRPhone(phone), todayBRT(), appointmentId ?? ''])
  const pay = rows[0]
  if (!pay) return { ok: false, reason: 'no_pending', details: [] }

  const details: string[] = []
  const amount = parseAmount(reading.amount)
  const paidAt = parseBRDateTime(reading.paid_at)
  const e2e = String(reading.e2e_id ?? '').replace(/\s/g, '')

  // PIX agendado pra depois (data futura): o dinheiro ainda não saiu. Não confirma; a dona acompanha.
  // A IA às vezes marca "agendado" em comprovante comum (Caixa tem campo de agendamento):
  // com data que já passou, vale como pago. Sem data legível, fica como agendado.
  const latest = Date.now() + 10 * 60 * 1000
  if ((paidAt && paidAt.getTime() > latest) || (reading.is_scheduled && !paidAt)) {
    const when = paidAt ? ` pra ${paidAt.toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}` : ''
    return { ok: false, reason: 'scheduled', details: [`PIX agendado${when}, ainda não foi pago`], appointmentId: pay.appointment_id }
  }

  if (!e2e || e2e.length < 20) details.push('ID da transação não está legível')
  if (amount == null) details.push('valor não está legível')
  else if (amount + 0.009 < Number(pay.amount)) details.push(`valor ${formatBRL(amount)} menor que o sinal de ${formatBRL(Number(pay.amount))}`)
  if (!reading.receiver_name || !settings.pixReceiverName || !receiverMatches(settings.pixReceiverName, reading.receiver_name)) {
    details.push(`recebedor "${reading.receiver_name ?? '?'}" não é ${settings.pixReceiverName ?? 'a dona'}`)
  }
  // Banco e chave de destino: só conferem quando aparecem no comprovante
  if (reading.receiver_bank && settings.pixBank && !bankMatches(settings.pixBank, reading.receiver_bank)) {
    details.push(`banco de destino "${reading.receiver_bank}" não é ${settings.pixBank}`)
  }
  if (reading.receiver_key && settings.pixKey && keyMatches(settings.pixKey, reading.receiver_key) === false) {
    details.push(`chave de destino "${reading.receiver_key}" não é a chave cadastrada`)
  }
  if (!paidAt) details.push('data/hora não estão legíveis')
  else {
    // Pagou pra uma reserva que venceu e reservou de novo: vale desde a 1ª tentativa (últimas 48 h).
    // O ID E2E único impede usar o mesmo comprovante duas vezes.
    const { rows: first } = await pool.query(
      `SELECT MIN(p.created_at) AS at FROM payments p
         JOIN appointments a ON a.id = p.appointment_id JOIN customers c ON c.id = a.customer_id
        WHERE p.tenant_id = $1 AND c.phone = $2 AND p.provider = 'pix_manual'
          AND p.created_at > $3::timestamptz - INTERVAL '48 hours'`,
      [tenantId, normalizeBRPhone(phone), pay.created_at])
    const since = Math.min(new Date(pay.created_at).getTime(), first[0]?.at ? new Date(first[0].at).getTime() : Infinity)
    const earliest = since - 10 * 60 * 1000   // tolerância de relógio
    if (paidAt.getTime() < earliest) {
      const when = paidAt.toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      details.push(`comprovante é de ${when}, antes da reserva (pode ser de outro pagamento)`)
    }
  }
  if (details.length) {
    const unreadable = details.every(d => d.includes('legível'))
    return { ok: false, reason: unreadable ? 'unreadable' : 'mismatch', details, appointmentId: pay.appointment_id }
  }

  const outcome = await settleDeposit({
    tenantId, verifiedBy: 'receipt', where: { paymentId: pay.id }, amountPaid: amount!,
    paidAt: paidAt!.toISOString(),
    receipt: { e2e, payer: reading.payer_name ?? null, amount: amount!, paidAt: paidAt!.toISOString() },
  })
  if (outcome === 'receipt_reused') return { ok: false, reason: 'reused', details: ['esse comprovante já foi usado'], appointmentId: pay.appointment_id }
  if (outcome === 'amount_mismatch') return { ok: false, reason: 'mismatch', details: ['valor menor que o sinal'], appointmentId: pay.appointment_id }
  return { ok: true, outcome, amount: amount!, appointment: { date: pay.date, startTime: pay.start_time, services: pay.services } }
}

const formatBRL = (n: number) => `R$ ${n.toFixed(2).replace('.', ',')}`

/** Uma linha pro histórico/aviso com o que foi lido do comprovante. */
export function receiptSummary(r: ReceiptReading): string {
  return r.is_pix_receipt
    ? `[comprovante] ${r.amount ?? '?'} · ${r.receiver_name ?? '?'}${r.receiver_bank ? ` (${r.receiver_bank})` : ''} · ${r.paid_at ?? '?'} · E2E ${r.e2e_id ?? '?'}`
    : '[arquivo que não é comprovante]'
}

/**
 * Depois da conferência: o texto pra cliente (WhatsApp ou tela) e, quando precisa,
 * o aviso pra dona (vira pergunta do dia em `handoffs`, sem pausar o bot).
 * Confirmado não gera texto aqui: settleDeposit já avisou as duas.
 */
export async function followUpReceipt(
  t: TenantSettings, phone: string, clientName: string, result: ReceiptResult, reading: ReceiptReading,
): Promise<string | null> {
  const summary = receiptSummary(reading)
  const tellOwner = async (title: string, lines: string[]) => {
    await pool.query(`INSERT INTO handoffs (tenant_id, phone, client_name, question) VALUES ($1, $2, $3, $4)`,
      [t.id, phone, clientName || null, `${title}: ${lines.join('; ')}`.slice(0, 1000)])
    if (!t.notifPhone) return
    const link = ownerApptLink(t.slug, result.ok ? undefined : result.appointmentId)
    await sendText(t.notifPhone,
      `🧾 *${title}*\n👤 ${clientName || 'Cliente'}\n📱 ${formatPhone(phone)}\n\n${lines.map(l => `• ${l}`).join('\n')}\n\n` +
      `Confira no extrato. Se o PIX caiu, confirme: abra o agendamento → *Sinal recebido ✅*.` +
      (link ? `\n👉 ${link}` : '') + `\nFalar com ela: https://wa.me/${phone}`,
      { tenantId: t.id, kind: 'notification', instance: t.instance }).catch(err => console.error('[receipt] aviso à dona falhou:', err))
  }

  if (result.ok) {
    if (result.outcome === 'already') return 'Esse sinal já está confirmado ✅ Te espero no dia! 💅'
    if (result.outcome === 'late_conflict') {
      return `Recebi seu comprovante 🙏 mas o prazo do sinal tinha passado e o horário já foi ocupado 😕 Avisei a ${t.name}: ela vai te chamar pra combinar outro horário ou devolver o PIX.`
    }
    return null
  }
  switch (result.reason) {
    case 'not_receipt':
      return `Isso não parece um *comprovante de PIX* 🤔 Manda o print ou o PDF do comprovante do sinal. Se quiser falar com a ${t.name}, é só pedir.`
    case 'no_pending':
      await tellOwner('Comprovante sem sinal pendente', [summary])
      return `Recebi o comprovante 🙏 mas não achei nenhum horário seu aguardando sinal aqui. Passei pra ${t.name} conferir.`
    case 'unreadable':
      return `Não consegui ler direito o comprovante 😅 Manda um *print* da tela do comprovante ou o *PDF*, mostrando o valor, a data e o *ID da transação* 🙏`
    case 'reused':
      await tellOwner('Comprovante repetido', [summary, 'esse ID de transação já confirmou outro sinal'])
      return 'Esse comprovante já foi usado em outro agendamento 🤔 Se foi engano, manda o comprovante do PIX desse horário.'
    case 'mismatch': {
      const until = await holdForOwnerReview(result.appointmentId)
      await tellOwner('Comprovante pra conferir', [...result.details, summary, ...(until ? [`segurei o horário até as ${until} pra você conferir`] : [])])
      // Detalhes (recebedor, chave, data…) só pra dona: pra cliente assusta à toa quando foi erro de leitura
      return `Recebi seu comprovante 🙏 Não consegui confirmar sozinha, então passei pra ${t.name} conferir` +
        (until ? ` e segurei seu horário até as *${until}*` : '') + ` — assim que ela ver o PIX, seu horário é confirmado 💅`
    }
    case 'scheduled': {
      const until = await holdForOwnerReview(result.appointmentId)
      await tellOwner('PIX agendado (ainda não caiu)', [...result.details, summary, ...(until ? [`segurei o horário até as ${until}`] : [])])
      return `Esse comprovante é de um *PIX agendado* 📅 — o dinheiro ainda não saiu da sua conta, então ainda não dá pra confirmar.` +
        (until ? ` Segurei seu horário até as *${until}*.` : '') +
        ` Se puder, faça o PIX *na hora* e me manda o novo comprovante. Avisei a ${t.name} também 💅`
    }
  }
}

/**
 * Comprovante foi pra dona conferir: estende o prazo do sinal (pra o horário não ser
 * liberado enquanto ela confere) — +2 h, sem passar de 30 min antes do atendimento.
 * Devolve o novo prazo "HH:MM" ou null (sinal já vencido/pago, ou não deu pra estender).
 */
export async function holdForOwnerReview(appointmentId?: string): Promise<string | null> {
  if (!appointmentId) return null
  const { rows } = await pool.query(
    `UPDATE payments p SET expires_at = GREATEST(p.expires_at,
        LEAST(NOW() + INTERVAL '2 hours', ((a.date + a.start_time) AT TIME ZONE $2) - INTERVAL '30 minutes'))
       FROM appointments a
      WHERE p.appointment_id = a.id AND a.id = $1 AND p.status = 'pending' AND a.status = 'pending'
      RETURNING p.expires_at`, [appointmentId, TZ])
  return rows[0] ? timeBRT(new Date(rows[0].expires_at)) : null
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

/**
 * PIX manual: ~15 min antes do prazo, se a dona ainda não confirmou o sinal, avisa ela
 * (a cliente pode ter mandado o comprovante e ela não viu). Um aviso por reserva:
 * o próprio registro em `messages` serve de controle.
 */
// Reforço em memória: se a gravação em messages falhar, não manda de novo nesse processo
const warnedExpiring = new Set<string>()
export const EXPIRING_TITLE = '⌛ *Sinal ainda não confirmado*'
export async function warnExpiringDeposits(): Promise<number> {
  const { rows } = await pool.query(
    `SELECT p.tenant_id, p.amount, p.expires_at, a.id, a.customer_id, a.date::TEXT AS date,
            LEFT(a.start_time::TEXT, 5) AS start_time, a.total_price, c.name, c.phone,
            (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
               FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS service_names
       FROM payments p
       JOIN appointments a ON a.id = p.appointment_id AND a.status = 'pending'
       JOIN customers    c ON c.id = a.customer_id
      WHERE p.provider = 'pix_manual' AND p.status = 'pending'
        AND p.expires_at > NOW() AND p.expires_at <= NOW() + INTERVAL '15 minutes'
        AND p.created_at < NOW() - INTERVAL '5 minutes'
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.appointment_id = a.id AND m.body LIKE $1)
      LIMIT 50`, [`${EXPIRING_TITLE}%`])
  let sent = 0
  for (const r of rows) {
    if (warnedExpiring.has(r.id)) continue
    warnedExpiring.add(r.id)
    const settings = await getTenantSettings(r.tenant_id)
    if (!settings?.notifPhone) continue
    await notifyAppt('deposit_expiring', {
      clientName: r.name, clientPhone: r.phone, serviceName: r.service_names, totalPrice: Number(r.total_price),
      date: r.date, startTime: r.start_time, depositAmount: Number(r.amount),
      payUntil: timeBRT(new Date(r.expires_at)), appointmentId: r.id,
    }, settings.notifPhone, settings.slug, {
      tenantId: settings.id, kind: 'notification', customerId: r.customer_id, appointmentId: r.id, instance: settings.instance,
    }).then(() => { sent++ }).catch(err => console.error('[whatsapp] deposit_expiring failed:', err))
  }
  return sent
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
