import cron from 'node-cron'
import { pool } from '../db.js'
import { sendText, notifyClient, formatPrice } from './whatsapp.js'
import type { SendMeta } from './whatsapp.js'
import { addDays, expireOverduePayments, todayBRT, TZ, warnExpiringDeposits } from './booking.js'

const SITE_BASE_URL = process.env.SITE_BASE_URL

interface Tenant { id: number; name: string; slug: string; phone: string; whatsapp_instance: string | null; work_days: string }
interface ApptRow { start_time: string; end_time: string; client_name: string; all_service_names: string; status: string; total_price: string; deposit_amount: string; deposit_paid: boolean }

function fmtDatePT(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  const days   = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb']
  const months = ['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez']
  return `${days[new Date(y, m - 1, d).getDay()]}, ${String(d).padStart(2,'0')} de ${months[m-1]}`
}

function isoDow(iso: string): number {
  const d = new Date(`${iso}T12:00:00`).getDay()
  return d === 0 ? 7 : d
}

/** Estúdios com número de aviso E que trabalham hoje (work_days é por estúdio). */
async function tenantsWorkingToday(): Promise<Tenant[]> {
  const { rows } = await pool.query(`
    SELECT id, name, slug, whatsapp_instance, notification_phone AS phone, work_days
    FROM tenants
    WHERE notification_phone IS NOT NULL AND notification_phone <> ''
  `)
  const dow = String(isoDow(todayBRT()))
  return (rows as Tenant[]).filter(t => t.work_days.split(',').includes(dow))
}

async function dayAppts(tenantId: number, date: string, fromTime?: string): Promise<ApptRow[]> {
  const params: unknown[] = [tenantId, date]
  let sql = `
    SELECT f.start_time::TEXT, f.end_time::TEXT, f.client_name, f.all_service_names, f.status,
           f.total_price, f.deposit_amount,
           EXISTS (SELECT 1 FROM payments p WHERE p.appointment_id = f.id AND p.status = 'approved') AS deposit_paid
    FROM appointments_full f
    WHERE f.tenant_id = $1 AND f.date = $2 AND f.status <> 'cancelled'
  `
  if (fromTime) { params.push(fromTime); sql += ` AND f.start_time >= $${params.length}::TIME` }
  sql += ' ORDER BY f.start_time'
  const { rows } = await pool.query(sql, params)
  return rows
}

/** Receita básica do dia: previsto (confirmados), sinais já pagos, pendentes de sinal. */
function revenue(appts: ApptRow[]) {
  const confirmed = appts.filter(a => a.status !== 'pending')
  return {
    expected:  confirmed.reduce((s, a) => s + Number(a.total_price), 0),
    deposits:  appts.filter(a => a.deposit_paid).reduce((s, a) => s + Number(a.deposit_amount), 0),
    pending:   appts.filter(a => a.status === 'pending').length,
    confirmed: confirmed.length,
  }
}

function adminLink(slug: string): string {
  return SITE_BASE_URL ? `\n👉 ${SITE_BASE_URL}/${slug}/admin` : ''
}

function summaryMeta(tenant: Tenant): SendMeta {
  return { tenantId: tenant.id, kind: 'summary', instance: tenant.whatsapp_instance }
}

// 07:00 — agenda do dia + receita prevista
async function sendMorning() {
  const today = todayBRT()
  for (const tenant of await tenantsWorkingToday()) {
    try {
      const appts = await dayAppts(tenant.id, today)
      const link  = adminLink(tenant.slug)
      if (appts.length === 0) {
        await sendText(tenant.phone, `🌅 *Bom dia, ${tenant.name}!*\nNenhum agendamento hoje. Bom descanso! 😊${link}`, summaryMeta(tenant))
        continue
      }
      const r = revenue(appts)
      const lines = appts.map(a =>
        `*${a.start_time.slice(0,5)}* — ${a.client_name} (${a.all_service_names})${a.status === 'pending' ? ' ⏳ sinal pendente' : ''}`).join('\n')
      const money = [
        `💰 Receita prevista: *${formatPrice(r.expected)}*`,
        r.deposits ? `✅ Sinais já recebidos: ${formatPrice(r.deposits)}` : '',
        r.pending ? `⏳ Aguardando sinal: ${r.pending}` : '',
      ].filter(Boolean).join('\n')
      const msg = `🌅 *Bom dia, ${tenant.name}!*\nSua agenda de hoje, ${fmtDatePT(today)}:\n\n${lines}\n\n👥 ${r.confirmed} cliente${r.confirmed === 1 ? '' : 's'}\n${money}${link}`
      await sendText(tenant.phone, msg, summaryMeta(tenant))
    } catch (err) {
      console.error(`[scheduledNotifs] 07:00 error — ${tenant.slug}:`, err)
    }
  }
}

// 10:00 — quantas ainda faltam hoje
async function sendMidday() {
  for (const tenant of await tenantsWorkingToday()) {
    try {
      const appts = await dayAppts(tenant.id, todayBRT(), '10:00')
      const link  = adminLink(tenant.slug)
      if (appts.length === 0) {
        await sendText(tenant.phone, `☀️ *${tenant.name}* — sem mais clientes hoje. Aproveite! 🎉${link}`, summaryMeta(tenant))
        continue
      }
      const lines = appts.map(a => `*${a.start_time.slice(0,5)}* — ${a.client_name}`).join('\n')
      await sendText(tenant.phone, `☀️ *${tenant.name}* — você tem mais ${appts.length} cliente${appts.length > 1 ? 's' : ''} hoje:\n\n${lines}${link}`, summaryMeta(tenant))
    } catch (err) {
      console.error(`[scheduledNotifs] 10:00 error — ${tenant.slug}:`, err)
    }
  }
}

// 17:30 — última cliente do dia
async function sendEvening() {
  for (const tenant of await tenantsWorkingToday()) {
    try {
      const appts = await dayAppts(tenant.id, todayBRT(), '17:30')
      if (appts.length === 0) continue   // o fechamento das 19:00 já cobre o "sem mais clientes"
      const last = appts[appts.length - 1]
      await sendText(tenant.phone, `🌆 Sua última cliente de hoje é:\n👤 *${last.client_name}*\n✨ ${last.all_service_names}\n🕐 às ${last.start_time.slice(0,5)} → ${last.end_time.slice(0,5)}${adminLink(tenant.slug)}`, summaryMeta(tenant))
    } catch (err) {
      console.error(`[scheduledNotifs] 17:30 error — ${tenant.slug}:`, err)
    }
  }
}

// 19:00 — fechamento: clientes atendidas + receita do dia + amanhã
async function sendClosing() {
  const today = todayBRT()
  for (const tenant of await tenantsWorkingToday()) {
    try {
      const appts = (await dayAppts(tenant.id, today)).filter(a => a.status !== 'pending')
      const tomorrow = (await dayAppts(tenant.id, addDays(today, 1))).filter(a => a.status !== 'pending')
      const r = revenue(appts)
      const { rows: asks } = await pool.query(
        `SELECT COALESCE(client_name, phone) AS who FROM handoffs
         WHERE tenant_id = $1 AND (created_at AT TIME ZONE '${TZ}')::DATE = $2::DATE ORDER BY created_at`,
        [tenant.id, today])
      const questions = asks.length
        ? `\n\n💬 Perguntas de clientes hoje: ${asks.length} (${[...new Set(asks.map(a => String(a.who).split(' ')[0]))].join(', ')}). Confira se respondeu todas.`
        : ''
      const next = tomorrow.length
        ? `\n\n📅 Amanhã: ${tomorrow.length} cliente${tomorrow.length > 1 ? 's' : ''}, a primeira às ${tomorrow[0].start_time.slice(0,5)}`
        : '\n\n📅 Amanhã: nenhum agendamento ainda'
      const msg = appts.length
        ? `🌙 *Fechamento de hoje, ${tenant.name}*\n\n👥 ${appts.length} cliente${appts.length > 1 ? 's' : ''} atendida${appts.length > 1 ? 's' : ''}\n💰 Receita do dia: *${formatPrice(r.expected)}*${r.deposits ? `\n✅ Já recebido em sinais: ${formatPrice(r.deposits)}\n💵 A receber no local: ${formatPrice(r.expected - r.deposits)}` : ''}${next}${questions}${adminLink(tenant.slug)}`
        : `🌙 *${tenant.name}* — hoje não teve atendimento.${next}${questions}${adminLink(tenant.slug)}`
      await sendText(tenant.phone, msg, summaryMeta(tenant))
    } catch (err) {
      console.error(`[scheduledNotifs] 19:00 error — ${tenant.slug}:`, err)
    }
  }
}

// Lembrete pra cliente: dirigido por appointments.reminder_date (calculada no
// booking a partir de services.reminder_days_before, padrão 1 dia). O `<=` +
// `date >=` dá retry no dia seguinte se o servidor estiver fora às 08:00, sem
// lembrar agendamento que já passou. Marca reminder_sent só quando o envio dá certo.
// Só 'confirmed': agendamento aguardando sinal não recebe lembrete.
async function sendClientReminders() {
  const today = todayBRT()
  const { rows } = await pool.query(`
    SELECT a.id, a.tenant_id, a.customer_id, a.date::TEXT, a.start_time::TEXT, a.end_time::TEXT,
           a.total_price,
           c.name AS client_name, c.phone AS client_phone,
           (SELECT string_agg(e.value->>'name', ' + ' ORDER BY e.ordinality)
              FROM jsonb_array_elements(a.services) WITH ORDINALITY e) AS all_service_names,
           t.name AS tenant_name, t.slug AS tenant_slug, t.whatsapp_instance,
           t.notification_phone AS contact_phone
    FROM appointments a
    JOIN customers c ON c.id = a.customer_id
    JOIN tenants   t ON t.id = a.tenant_id
    WHERE a.reminder_date <= $1 AND a.date >= $1
      AND NOT a.reminder_sent AND a.status = 'confirmed'
    ORDER BY a.tenant_id, a.start_time
  `, [today])

  for (const appt of rows) {
    try {
      const whenLabel = appt.date === today ? 'hoje' : appt.date === addDays(today, 1) ? 'amanhã' : undefined
      await notifyClient('reminder', {
        clientName:  appt.client_name,
        clientPhone: appt.client_phone,
        serviceName: appt.all_service_names,
        totalPrice:  Number(appt.total_price),
        date:        appt.date,
        startTime:   appt.start_time.slice(0, 5),
        endTime:     appt.end_time.slice(0, 5),
        whenLabel,
      }, appt.client_phone, appt.tenant_name, appt.contact_phone, appt.tenant_slug, {
        tenantId:      appt.tenant_id,
        kind:          'reminder',
        customerId:    appt.customer_id,
        appointmentId: appt.id,
        instance:      appt.whatsapp_instance,
      })
      await pool.query('UPDATE appointments SET reminder_sent = true WHERE id = $1', [appt.id])
    } catch (err) {
      console.error(`[clientReminder] appt ${appt.id}:`, err)
    }
  }
}

async function expirePayments() {
  try {
    const n = await expireOverduePayments()
    if (n) console.info(`[payments] ${n} sinal(is) vencido(s) — horários liberados`)
    const w = await warnExpiringDeposits()
    if (w) console.info(`[payments] ${w} aviso(s) de sinal perto do prazo`)
  } catch (err) {
    console.error('[payments] expiração falhou:', err)
  }
}

export const jobs = { sendMorning, sendMidday, sendEvening, sendClosing, sendClientReminders, expirePayments }

export function startScheduledNotifs() {
  cron.schedule('0 7 * * *',    sendMorning,         { timezone: TZ })
  cron.schedule('0 10 * * *',   sendMidday,          { timezone: TZ })
  cron.schedule('30 17 * * *',  sendEvening,         { timezone: TZ })
  cron.schedule('0 19 * * *',   sendClosing,         { timezone: TZ })
  cron.schedule('0 8 * * *',    sendClientReminders, { timezone: TZ })
  cron.schedule('* * * * *',    expirePayments,      { timezone: TZ })
  console.log('[scheduledNotifs] Crons: 07:00 / 10:00 / 17:30 / 19:00 (dias de trabalho de cada estúdio), 08:00 lembrete D-1, sinal vencido a cada minuto (BRT)')
}
