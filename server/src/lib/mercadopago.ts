import { createHmac, timingSafeEqual } from 'node:crypto'

// Cliente mínimo da API do Mercado Pago para PIX (sem SDK — só fetch).
// Cada estúdio usa o PRÓPRIO Access Token: o sinal cai direto na conta dela.
// Docs: https://www.mercadopago.com.br/developers/pt/reference/payments/_payments/post

const API = process.env.MP_API_URL ?? 'https://api.mercadopago.com'

export interface MpPayment {
  id: number
  status: string               // pending | approved | rejected | cancelled | refunded | ...
  transaction_amount: number
  external_reference: string | null
  date_approved: string | null
  point_of_interaction?: {
    transaction_data?: { qr_code?: string; qr_code_base64?: string; ticket_url?: string }
  }
}

async function call<T>(token: string, method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }
  if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey
  const res = await fetch(`${API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
  const text = await res.text()
  if (!res.ok) throw new Error(`Mercado Pago ${res.status}: ${text.slice(0, 300)}`)
  return JSON.parse(text) as T
}

/** Data no formato que o MP exige: 2026-11-28T15:30:00.000-03:00 */
function mpDate(d: Date): string {
  const local = new Date(d.getTime() - 3 * 60 * 60 * 1000)
  return local.toISOString().replace('Z', '-03:00')
}

export interface CreatePixInput {
  token: string
  appointmentId: string   // vira external_reference e chave de idempotência
  amount: number
  description: string
  payerName: string
  payerPhone: string
  expiresAt: Date         // quando o NOSSO prazo vence
  notificationUrl?: string
}

export async function createPixPayment(input: CreatePixInput): Promise<MpPayment> {
  // O MP exige validade mínima de 30 min para PIX. Se o prazo do estúdio for
  // menor, o QR vale 30 min lá, mas a nossa cron cancela a cobrança no prazo.
  const minExpiry = new Date(Date.now() + 31 * 60 * 1000)
  const expiry = input.expiresAt > minExpiry ? input.expiresAt : minExpiry

  const domain = process.env.MP_PAYER_EMAIL_DOMAIN
    ?? (process.env.SITE_BASE_URL ? new URL(process.env.SITE_BASE_URL).host : 'venhagenda.com.br')

  return call<MpPayment>(input.token, 'POST', '/v1/payments', {
    transaction_amount: Number(input.amount.toFixed(2)),
    description: input.description.slice(0, 250),
    payment_method_id: 'pix',
    external_reference: input.appointmentId,
    date_of_expiration: mpDate(expiry),
    // PIX exige e-mail do pagador; a cliente não tem conta (zero login), então
    // usamos um endereço técnico por telefone no domínio do produto.
    payer: { email: `cliente+${input.payerPhone}@${domain}`, first_name: input.payerName.split(' ')[0] },
    ...(input.notificationUrl ? { notification_url: input.notificationUrl } : {}),
  }, `appt-${input.appointmentId}`)
}

export function getPayment(token: string, paymentId: string): Promise<MpPayment> {
  return call<MpPayment>(token, 'GET', `/v1/payments/${encodeURIComponent(paymentId)}`)
}

export async function cancelPayment(token: string, paymentId: string): Promise<void> {
  await call(token, 'PUT', `/v1/payments/${encodeURIComponent(paymentId)}`, { status: 'cancelled' })
}

/**
 * Valida o header x-signature do webhook ("ts=...,v1=...").
 * Manifesto: id:<data.id>;request-id:<x-request-id>;ts:<ts>;  (HMAC-SHA256 com o segredo)
 * https://www.mercadopago.com.br/developers/pt/docs/your-integrations/notifications/webhooks
 */
export function verifyWebhookSignature(opts: {
  secret: string
  signatureHeader: string | undefined
  requestId: string | undefined
  dataId: string | undefined
  maxAgeSeconds?: number
}): boolean {
  if (!opts.signatureHeader) return false
  const parts = Object.fromEntries(
    opts.signatureHeader.split(',').map(p => p.trim().split('=') as [string, string]).filter(p => p.length === 2)
  )
  const ts = parts.ts
  const v1 = parts.v1
  if (!ts || !v1) return false

  // Anti-replay: o ts do MP vem em milissegundos
  const maxAge = opts.maxAgeSeconds ?? 10 * 60
  const tsMs = Number(ts) > 1e12 ? Number(ts) : Number(ts) * 1000
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > maxAge * 1000) return false

  let manifest = ''
  if (opts.dataId) manifest += `id:${/^[a-z0-9]+$/i.test(opts.dataId) ? opts.dataId.toLowerCase() : opts.dataId};`
  if (opts.requestId) manifest += `request-id:${opts.requestId};`
  manifest += `ts:${ts};`

  const expected = createHmac('sha256', opts.secret).update(manifest).digest('hex')
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(v1, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}
