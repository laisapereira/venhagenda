import { pool } from '../db.js'
import { receiptReaderEnabled } from './receiptReader.js'

const BASE          = process.env.UAZAPI_URL
const TOKEN         = process.env.UAZAPI_TOKEN
const INSTANCE      = process.env.UAZAPI_INSTANCE   // número central (plano basic)
const SITE_BASE_URL = process.env.SITE_BASE_URL     // ex: https://venhagenda.com.br
// Tenants de demonstração (ex: estúdio público do README): nunca enviam WhatsApp de verdade
const DEMO_TENANT_IDS = new Set((process.env.DEMO_TENANT_IDS ?? '').split(',').map(Number).filter(Boolean))

type ApptEvent   = 'new' | 'reschedule' | 'cancel' | 'client_cancel' | 'late_payment'
  | 'deposit_pending'   // PIX manual: reserva feita, sinal ainda não conferido (link de um toque pra confirmar)
  | 'deposit_expiring'  // PIX manual: faltam ~15 min pro prazo e a dona ainda não confirmou

/** Link do agendamento no painel (abre direto o detalhe) e da página de pagamento da cliente. */
export function ownerApptLink(slug: string, appointmentId?: string): string | null {
  if (!SITE_BASE_URL) return null
  return `${SITE_BASE_URL}/${slug}/admin${appointmentId ? `?appt=${appointmentId}` : ''}`
}
export function payLink(appointmentId: string): string | null {
  return SITE_BASE_URL ? `${SITE_BASE_URL}/pagar/${appointmentId}` : null
}
/**
 * wa.me da dona com a mensagem pronta: no PIX manual a cliente manda o comprovante
 * direto pra ela (é o que as clientes já fazem) e a dona confirma no painel.
 */
export function ownerChatUrl(ownerPhone: string | null | undefined, appt: { date: string; startTime: string }): string | null {
  const raw = (ownerPhone ?? '').replace(/\D/g, '')
  const digits = raw.length === 10 || raw.length === 11 ? `55${raw}` : raw
  if (digits.length < 12) return null
  const text = `Oi! Segue o comprovante do sinal do meu horário de ${formatDate(appt.date)} às ${appt.startTime}`
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
}

/**
 * wa.me do bot com texto pronto: a cliente do site manda o comprovante na conversa do
 * bot, que lê e confirma (mesmo caminho de quem agenda pelo WhatsApp). Só com leitura
 * automática ligada e BOT_WHATSAPP_NUMBER definido.
 */
export function botChatUrl(appt: { date: string; startTime: string }): string | null {
  const digits = (process.env.BOT_WHATSAPP_NUMBER ?? '').replace(/\D/g, '')
  if (digits.length < 12 || !receiptReaderEnabled()) return null
  const text = `Oi! Segue o comprovante do sinal do meu horário de ${formatDate(appt.date)} às ${appt.startTime}`
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
}

export type ClientEvent =
  | 'confirmed' | 'rescheduled' | 'reminder' | 'client_cancelled'
  | 'deposit_requested'   // agendamento criado, falta pagar o sinal (manda o PIX)
  | 'deposit_paid'        // sinal caiu → agendamento confirmado
  | 'deposit_expired'     // prazo venceu sem pagamento → horário liberado

export interface SendMeta {
  tenantId:       number
  kind:           'bot' | 'notification' | 'reminder' | 'summary' | 'broadcast'
  customerId?:    string
  appointmentId?: string
  // Tenant premium envia pela instância própria; sem instance cai no número central
  instance?:      string | null
  replyToId?:     string
}

export interface ApptInfo {
  clientName:   string
  clientPhone:  string
  serviceName:  string
  totalPrice:   number
  date:         string   // YYYY-MM-DD
  startTime:    string   // HH:MM
  endTime?:     string
  oldDate?:     string   // só para evento reschedule
  oldStartTime?: string
  depositAmount?: number  // sinal (0/undefined = sem sinal)
  pixCode?:      string   // PIX copia e cola (Mercado Pago)
  pixKey?:       string   // PIX manual: chave do banco da dona
  pixReceiverName?: string
  depositProof?: string   // como o sinal foi confirmado (ex: "comprovante · ID E2E…")
  payUntil?:     string   // HH:MM limite pra pagar
  whenLabel?:    string   // "amanhã" / "hoje" (lembrete)
  appointmentId?: string  // links: painel abre o detalhe (?appt=) e página /pagar/:id da cliente
  ownerPhone?:   string | null  // PIX manual: a cliente manda o comprovante pra esse WhatsApp
}

function formatDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  const days = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']
  return `${days[new Date(y, m - 1, d).getDay()]}, ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`
}

function formatPhone(phone: string): string {
  const d = phone.replace(/\D/g, '').replace(/^55/, '')
  if (d.length === 11) return `(${d.slice(0,2)}) ${d.slice(2,7)}-${d.slice(7)}`
  if (d.length === 10) return `(${d.slice(0,2)}) ${d.slice(2,6)}-${d.slice(6)}`
  return phone
}

function formatPrice(value: number): string {
  return `R$ ${value.toFixed(2).replace('.', ',')}`
}

function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '')
  if (digits.length === 11) return `55${digits}`
  if (digits.length === 13) return digits
  return digits
}

async function recordMessage(
  meta: SendMeta,
  phone: string,
  body: string,
  instance: string,
  status: 'sent' | 'failed',
  externalId: string | null,
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO messages (tenant_id, customer_id, appointment_id, reply_to_id,
                             phone, direction, kind, body, whatsapp_instance, external_id, status)
       VALUES ($1, $2, $3, $4, $5, 'outbound', $6, $7, $8, $9, $10)`,
      [meta.tenantId, meta.customerId ?? null, meta.appointmentId ?? null, meta.replyToId ?? null,
       phone, meta.kind, body, instance, externalId, status]
    )
  } catch (err) {
    console.error('[whatsapp] falha ao gravar em messages:', err)
  }
}

export { formatDate, formatPrice, formatPhone, normalizePhone }

export async function sendText(toPhone: string, text: string, meta?: SendMeta): Promise<void> {
  if (meta && DEMO_TENANT_IDS.has(meta.tenantId)) {
    console.info(`[whatsapp] tenant demo ${meta.tenantId} — envio ignorado`)
    return
  }
  const instance = meta?.instance ?? INSTANCE
  if (!BASE || !TOKEN || !instance) {
    console.warn('[whatsapp] UAZAPI_* não configuradas — notificação ignorada')
    return
  }
  const phone = normalizePhone(toPhone)
  const res = await fetch(`${BASE}/send/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', token: TOKEN, instance },
    body: JSON.stringify({ number: phone, text }),
  })

  let externalId: string | null = null
  if (res.ok) {
    try {
      const data: any = await res.json()
      externalId = data?.id ?? data?.messageid ?? data?.key?.id ?? null
    } catch { /* resposta sem JSON — sem external_id */ }
  }

  if (meta) await recordMessage(meta, phone, text, instance, res.ok ? 'sent' : 'failed', externalId)

  if (!res.ok) throw new Error(`UazAPI ${res.status}: ${await res.text()}`)
}

export async function notifyAppt(
  event: ApptEvent,
  appt: ApptInfo,
  toPhone: string,
  studioSlug?: string,
  meta?: SendMeta,
): Promise<void> {
  const date  = formatDate(appt.date)
  const phone = formatPhone(appt.clientPhone)
  const price = formatPrice(appt.totalPrice)
  const ownerUrl = studioSlug ? ownerApptLink(studioSlug, appt.appointmentId) : null
  const link  = ownerUrl ? `\n👉 ${ownerUrl}` : ''

  let text: string
  const proof = appt.depositProof ? ` (${appt.depositProof})` : ''
  const check = appt.depositProof?.startsWith('comprovante') ? '\n🔎 Confira no extrato do seu banco.' : ''
  const deposit = appt.depositAmount ? `\n✅ Sinal pago: ${formatPrice(appt.depositAmount)}${proof}${check}` : ''
  if (event === 'new') {
    const range = appt.endTime ? ` → ${appt.endTime}` : ''
    text = `📅 *Novo agendamento!*\n👤 ${appt.clientName}\n📱 ${phone}\n✨ ${appt.serviceName}\n💰 ${price}${deposit}\n🕐 ${date} às ${appt.startTime}${range}${link}`
  } else if (event === 'deposit_pending') {
    const range = appt.endTime ? ` → ${appt.endTime}` : ''
    const confirm = ownerUrl ? `\n\nQuando o PIX cair na sua conta, toque aqui e aperte *Sinal recebido ✅*:\n👉 ${ownerUrl}` : ''
    text = `⏳ *Reserva aguardando sinal*\n👤 ${appt.clientName}\n📱 ${phone}\n✨ ${appt.serviceName}\n💰 ${price} · sinal ${formatPrice(appt.depositAmount ?? 0)}\n🕐 ${date} às ${appt.startTime}${range}\n⌛ Prazo: até as ${appt.payUntil ?? '?'}\n\n${receiptReaderEnabled() ? 'Pedi pra ela mandar o comprovante pro bot: eu confiro e confirmo sozinha, você não precisa fazer nada. Se ela te mandar direto:' : 'Ela vai te mandar o comprovante aqui no WhatsApp.'}${confirm}\n\nSe ninguém confirmar até o prazo, o horário é liberado sozinho (te aviso 15 min antes).`
  } else if (event === 'deposit_expiring') {
    const confirm = ownerUrl ? `\n\nSe ela te mandou o comprovante e o PIX caiu, confirme agora:\n👉 ${ownerUrl}` : ''
    text = `⌛ *Sinal ainda não confirmado*\n👤 ${appt.clientName}\n📱 ${phone}\n✨ ${appt.serviceName}\n🕐 ${date} às ${appt.startTime}\n💰 Sinal ${formatPrice(appt.depositAmount ?? 0)}\n\nO prazo acaba às *${appt.payUntil ?? '?'}*. Depois disso o horário é liberado sozinho.${confirm}`
  } else if (event === 'late_payment') {
    text = `⚠️ *Sinal pago depois do prazo*\n👤 ${appt.clientName}\n📱 ${phone}\n💰 ${formatPrice(appt.depositAmount ?? 0)}\n🗓️ ${date} às ${appt.startTime}\n\nO horário já tinha sido liberado e foi ocupado por outra cliente. Combine um novo horário com ela ou devolva o PIX pelo Mercado Pago.${link}`
  } else if (event === 'reschedule') {
    const range   = appt.endTime ? ` → ${appt.endTime}` : ''
    const oldLine = (appt.oldDate && appt.oldStartTime)
      ? `\n🕐 Antes: ${formatDate(appt.oldDate)} às ${appt.oldStartTime}`
      : ''
    text = `🔄 *Remarcação!*\n👤 ${appt.clientName}\n📱 ${phone}\n✨ ${appt.serviceName}\n💰 ${price}${oldLine}\n🕐 Agora: ${date} às ${appt.startTime}${range}${link}`
  } else if (event === 'client_cancel') {
    text = `❌ *Cancelamento pela cliente*\n👤 ${appt.clientName}\n📱 ${phone}\n✨ ${appt.serviceName}\n💰 ${price}\n🗓️ ${date} às ${appt.startTime}${link}`
  } else {
    text = `❌ *Cancelamento*\n👤 ${appt.clientName}\n📱 ${phone}\n✨ ${appt.serviceName}\n💰 ${price}\n🗓️ ${date} às ${appt.startTime}${link}`
  }

  await sendText(toPhone, text, meta)
}

/** "Oi, Ana! 👋" — primeiro nome como a cliente digitou no site/bot; sem nome, "Oi! 👋". */
function hi(appt: ApptInfo, emoji = ''): string {
  const first = (appt.clientName ?? '').trim().split(/\s+/)[0] ?? ''
  const name = first && /\p{L}/u.test(first)
    ? first.charAt(0).toLocaleUpperCase('pt-BR') + first.slice(1).toLocaleLowerCase('pt-BR') : ''
  return (name ? `Oi, ${name}!` : 'Oi!') + (emoji ? ' ' + emoji : '')
}

/** Mensagem com o PIX do sinal — usada pelo WhatsApp (site) e pela resposta do bot. */
export function depositRequestText(appt: ApptInfo, studioName: string): string {
  const date  = formatDate(appt.date)
  const until = appt.payUntil ? ` até as *${appt.payUntil}*` : ''
  if (appt.pixKey) {
    // PIX manual: a cliente anexa o comprovante no link (a IA confere e confirma na hora).
    // Sem leitura automática configurada, manda direto pro WhatsApp da dona, que confirma no painel.
    // Caminho principal: responder ESTA conversa com o comprovante (muitas clientes são idosas:
    // "compartilhar → WhatsApp → esta conversa" é o que elas já sabem fazer).
    const chat = ownerChatUrl(appt.ownerPhone, appt)
    const send = receiptReaderEnabled()
      ? `Depois, é só *mandar o comprovante aqui nesta conversa* 📎 (print, foto ou PDF) que eu confiro e confirmo na hora ✅\n\n💡 No app do banco, toque em *Compartilhar comprovante* → *WhatsApp* → escolha esta conversa.`
      : chat
        ? `Depois, *mande o comprovante* pro WhatsApp da *${studioName}* 👇\n${chat}\n\nAssim que ela conferir, seu horário é confirmado e eu te aviso aqui ✅`
        : `Depois, *mande o comprovante* pra *${studioName}*. Assim que ela conferir, seu horário é confirmado e eu te aviso aqui ✅`
    return `${hi(appt, '💅')} Aqui é a assistente de agenda da *${studioName}*.\n\nSeu horário está *reservado*, mas só fica *confirmado* com o sinal:\n✨ ${appt.serviceName}\n📅 ${date} às ${appt.startTime}\n\nFaça um PIX de *${formatPrice(appt.depositAmount ?? 0)}*${until}:\n🔑 Chave: *${appt.pixKey}*\n👤 ${appt.pixReceiverName ?? studioName}\n\n${send}`
  }
  return `${hi(appt, '💅')} Aqui é a assistente de agenda da *${studioName}*.\n\nSeu horário está *reservado*:\n✨ ${appt.serviceName}\n📅 ${date} às ${appt.startTime}\n\nPra confirmar, pague o sinal de *${formatPrice(appt.depositAmount ?? 0)}* via PIX${until}. Depois disso o horário é liberado.`
    + (appt.pixCode ? `\n\nPIX copia e cola 👇\n\n${appt.pixCode}` : '')
    + `\n\nAssim que o pagamento cair, eu te aviso por aqui ✅`
}

export async function notifyClient(
  event: ClientEvent,
  appt: ApptInfo,
  toPhone: string,
  studioName: string,
  contactPhone?: string | null,
  studioSlug?: string,
  meta?: SendMeta,
): Promise<void> {
  const date    = formatDate(appt.date)
  const price   = formatPrice(appt.totalPrice)
  const range   = appt.endTime ? ` → ${appt.endTime}` : ''
  const contact = contactPhone
    ? `\n\nSe tiver dúvidas, fala com a gente pelo ${formatPhone(contactPhone)} 💅`
    : '\n\nQualquer dúvida é só responder essa mensagem 💅'
  const bookLink = (SITE_BASE_URL && studioSlug)
    ? `\n📲 ${SITE_BASE_URL}/book/${studioSlug}`
    : ''

  let text: string
  if (event === 'confirmed') {
    text = `${hi(appt, '👋')} Aqui é a assistente de agenda da *${studioName}*.\n\nSeu agendamento foi confirmado!\n✨ ${appt.serviceName}\n📅 ${date} às ${appt.startTime}${range}\n💰 ${price}${contact}`
  } else if (event === 'rescheduled') {
    const oldLine = (appt.oldDate && appt.oldStartTime)
      ? `\n🕐 Antes: ${formatDate(appt.oldDate)} às ${appt.oldStartTime}`
      : ''
    text = `${hi(appt, '👋')} Aqui é a assistente de agenda da *${studioName}*.\n\nSua remarcação foi confirmada!${oldLine}\n📅 Agora: ${date} às ${appt.startTime}${range}\n✨ ${appt.serviceName}\n💰 ${price}${contact}`
  } else if (event === 'reminder') {
    const when = appt.whenLabel ? ` é *${appt.whenLabel}*` : ' está se aproximando'
    text = `${hi(appt, '🌸')} Aqui é a assistente de agenda da *${studioName}*.\n\nLembrando que seu horário${when}:\n✨ ${appt.serviceName}\n📅 ${date} às ${appt.startTime}${range}\n💰 ${price}${contact}`
  } else if (event === 'deposit_requested') {
    text = depositRequestText(appt, studioName)
  } else if (event === 'deposit_paid') {
    const rest = Math.max(0, appt.totalPrice - (appt.depositAmount ?? 0))
    text = `${hi(appt, '💅')} Aqui é a assistente de agenda da *${studioName}*.\n\nRecebemos seu sinal de *${formatPrice(appt.depositAmount ?? 0)}* e seu horário está *confirmado*!\n✨ ${appt.serviceName}\n📅 ${date} às ${appt.startTime}${range}\n💰 Restante no dia: ${formatPrice(rest)}${contact}`
  } else if (event === 'deposit_expired') {
    text = `${hi(appt)} Aqui é a assistente de agenda da *${studioName}*.\n\nO prazo pra pagar o sinal do seu horário de ${date} às ${appt.startTime} terminou, então ele foi liberado. 😕\n\nSe ainda quiser, é só agendar de novo:${bookLink}`
  } else {
    text = `${hi(appt)} Aqui é a assistente de agenda da *${studioName}*.\n\nSeu cancelamento foi confirmado.\n✨ ${appt.serviceName}\n📅 ${date} às ${appt.startTime}\n\nPara reagendar quando quiser:${bookLink} 💅`
  }

  await sendText(toPhone, text, meta)
}
