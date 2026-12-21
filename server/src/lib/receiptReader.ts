// Lê um comprovante de PIX (imagem ou PDF) com um modelo de visão da OpenAI.
// O modelo só EXTRAI os dados; quem confere recebedor, banco, chave, valor,
// data e se o ID já foi usado é a API (confirmDepositByReceipt).
import type { ReceiptReading } from './booking.js'

const OPENAI_URL = (process.env.OPENAI_API_URL ?? 'https://api.openai.com').replace(/\/$/, '')
const MODEL = process.env.OPENAI_RECEIPT_MODEL ?? 'gpt-4o-mini'
export const MAX_RECEIPT_BYTES = 6 * 1024 * 1024

const PROMPT = [
  'Você lê arquivos que clientes de um estúdio de beleza mandam como comprovante do sinal.',
  'Diga se é um COMPROVANTE de transferência PIX (print, foto ou PDF) e extraia os dados exatamente como aparecem.',
  'Responda SÓ com JSON:',
  '{"is_pix_receipt": true ou false,',
  ' "receiver_name": nome de quem RECEBEU (destino / favorecido / "para") ou null,',
  ' "receiver_bank": instituição de quem RECEBEU (banco de destino, ex: "NU PAGAMENTOS - IP") ou null,',
  ' "receiver_key": chave PIX de destino exatamente como aparece, inclusive com asteriscos se estiver mascarada, ou null,',
  ' "amount": valor em reais como número (ex: 40.5) ou null,',
  ' "paid_at": data e hora do pagamento no formato "DD/MM/AAAA HH:MM" ou null,',
  ' "e2e_id": ID da transação / identificador / ID E2E (normalmente começa com E e tem 32 caracteres), copiado exatamente, ou null,',
  ' "payer_name": nome de quem PAGOU (origem / "de") ou null,',
  ' "is_scheduled": true se for um PIX AGENDADO / programado / "agendamento" (ainda não pago, com data de pagamento futura), senão false}',
  'Em "paid_at" de um PIX agendado, use a data agendada.',
  'Comprovante de PIX já realizado (status "efetivado"/"concluído", com ID da transação) é is_scheduled false, mesmo que tenha algum campo com a palavra "agendamento".',
  'Não invente nem complete nada: se um campo não estiver legível, use null.',
].join('\n')

export function receiptReaderEnabled(): boolean {
  return !!process.env.OPENAI_API_KEY
}

/** Tipo aceito: imagem ou PDF (pelo mime ou pelos primeiros bytes). */
export function detectReceiptMime(buf: Buffer, declared?: string | null): 'application/pdf' | `image/${string}` | null {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  const d = (declared ?? '').toLowerCase().split(';')[0].trim()
  if (d === 'application/pdf') return 'application/pdf'
  if (/^image\/(jpeg|jpg|png|webp|heic|heif|gif)$/.test(d)) return d.replace('jpg', 'jpeg') as `image/${string}`
  return null
}

// Segunda leitura (só quando a 1ª não passa na conferência): modelo mais forte, lê melhor print borrado/foto de tela
const STRONG_MODEL = process.env.OPENAI_RECEIPT_STRONG_MODEL ?? 'gpt-4o'
const RETRY_REASONS = new Set(['mismatch', 'unreadable', 'not_receipt', 'scheduled'])

/**
 * Lê com o modelo barato e confere (`check` = confirmDepositByReceipt). Se não passou por algo
 * que pode ser erro de leitura, relê com o modelo forte e confere de novo; vale a 2ª leitura.
 */
export async function readAndCheck<R extends { ok: boolean; reason?: string }>(
  buf: Buffer, mime: 'application/pdf' | `image/${string}`, check: (r: ReceiptReading) => Promise<R>,
): Promise<{ reading: ReceiptReading; result: R }> {
  const reading = await readReceipt(buf, mime)
  const result = await check(reading)
  if (result.ok || !RETRY_REASONS.has(String(result.reason)) || STRONG_MODEL === MODEL) return { reading, result }
  try {
    const second = await readReceipt(buf, mime, STRONG_MODEL)
    return { reading: second, result: await check(second) }
  } catch (err) {
    console.error('[receipt] 2ª leitura falhou:', err)
    return { reading, result }
  }
}

export async function readReceipt(buf: Buffer, mime: 'application/pdf' | `image/${string}`, model = MODEL): Promise<ReceiptReading> {
  const key = process.env.OPENAI_API_KEY
  if (!key) throw new Error('OPENAI_API_KEY não configurada')
  const dataUrl = `data:${mime};base64,${buf.toString('base64')}`
  const content = mime === 'application/pdf'
    ? [{ type: 'file', file: { filename: 'comprovante.pdf', file_data: dataUrl } }]
    : [{ type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }]

  const res = await fetch(`${OPENAI_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model, temperature: 0, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: PROMPT }, { role: 'user', content }],
    }),
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const data: any = await res.json()
  const raw = String(data?.choices?.[0]?.message?.content ?? '')
  try {
    const parsed = JSON.parse(raw.replace(/```(json)?/g, '').trim())
    return parsed && typeof parsed === 'object' ? parsed : { is_pix_receipt: true }
  } catch {
    // Modelo respondeu fora do formato: trata como ilegível (a API pede outro print)
    return { is_pix_receipt: true }
  }
}

/** Baixa um arquivo (link da UazAPI) com limite de tamanho. */
export async function fetchReceiptFile(url: string): Promise<{ buf: Buffer; mime: string | null }> {
  if (!/^https?:\/\//i.test(url)) throw new Error('link inválido')
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`download ${res.status}`)
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > MAX_RECEIPT_BYTES) throw new Error('arquivo grande demais')
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > MAX_RECEIPT_BYTES) throw new Error('arquivo grande demais')
  return { buf, mime: res.headers.get('content-type') }
}
