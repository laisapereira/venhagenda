// Redefine a senha de login do painel de um usuário (dona do estúdio).
// A senha é digitada no terminal sem aparecer e só o hash bcrypt vai pro banco.
//
//   cd server
//   npx tsx scripts/reset-password.ts email@da.dona "postgresql://...DATABASE_PUBLIC_URL..."
//
// Depois a dona entra com a senha nova e pode trocar no painel (Menu → Alterar senha).

import bcrypt from 'bcrypt'
import pg from 'pg'

const SALT_ROUNDS = 12

const [email, dbUrl] = process.argv.slice(2)
if (!email || !dbUrl) {
  console.error('Uso: npx tsx scripts/reset-password.ts <email> "<DATABASE_URL>"')
  process.exit(1)
}

function askHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    if (!stdin.isTTY) { reject(new Error('Rode num terminal interativo.')); return }
    process.stdout.write(question)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let value = ''
    const onData = (ch: string) => {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData)
        process.stdout.write('\n'); resolve(value)
      } else if (ch === '\u0003') {          // Ctrl+C
        process.stdout.write('\n'); process.exit(130)
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1)
      } else {
        value += ch
      }
    }
    stdin.on('data', onData)
  })
}

const pool = new pg.Pool({ connectionString: dbUrl, max: 1 })
try {
  const { rows } = await pool.query(
    `SELECT u.id, t.name AS studio FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE lower(u.email) = lower($1)`,
    [email.trim()])
  if (!rows[0]) { console.error(`Nenhum login com o e-mail ${email}.`); process.exit(1) }
  console.log(`Login encontrado: ${email} (${rows[0].studio})`)

  const pass = await askHidden('Nova senha (mín. 6 caracteres): ')
  if (pass.length < 6) { console.error('Senha curta demais.'); process.exit(1) }
  const again = await askHidden('Repita a nova senha: ')
  if (pass !== again) { console.error('As senhas não coincidem. Nada foi alterado.'); process.exit(1) }

  const hash = await bcrypt.hash(pass, SALT_ROUNDS)
  await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, rows[0].id])
  console.log('✅ Senha redefinida. Já dá pra entrar no painel com ela.')
} catch (err) {
  console.error(`Nada foi alterado: ${err instanceof Error ? err.message : err}`)
  process.exitCode = 1
} finally {
  await pool.end()
}
