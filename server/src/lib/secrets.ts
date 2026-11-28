import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

// Credenciais de terceiros por estúdio (ex: Access Token do Mercado Pago) ficam
// cifradas no banco com AES-256-GCM. A chave vem de SECRETS_KEY (qualquer string
// longa; derivamos 32 bytes com SHA-256). Sem SECRETS_KEY a API se recusa a
// salvar credenciais — nunca grava token em texto puro.
//
// Formato armazenado: v1:<iv b64>:<tag b64>:<cifra b64>

function key(): Buffer | null {
  const raw = process.env.SECRETS_KEY
  return raw ? createHash('sha256').update(raw).digest() : null
}

export function secretsEnabled(): boolean {
  return key() !== null
}

export function encryptSecret(plain: string): string {
  const k = key()
  if (!k) throw new Error('SECRETS_KEY não configurada')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', k, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':')
}

export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null
  const k = key()
  if (!k) return null
  const [v, iv, tag, data] = stored.split(':')
  if (v !== 'v1' || !iv || !tag || !data) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

/** Mostra só o fim da credencial no painel (ex: "••••3f9a"). */
export function maskSecret(plain: string | null): string | null {
  return plain ? `••••${plain.slice(-4)}` : null
}
