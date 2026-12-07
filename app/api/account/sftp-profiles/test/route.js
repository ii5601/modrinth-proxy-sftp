import { Client } from 'ssh2'
import { getSessionUser, isSameOrigin } from '@/lib/auth'
import { getOwnedSftpProfile } from '@/lib/sftpProfiles'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function testConnection(profile) {
  return new Promise((resolve, reject) => {
    const client = new Client()
    const secret = profile.secret || {}
    const fingerprint = String(profile.fingerprint || '').replace(/^SHA256:/i, '').replace(/=+$/, '')
    const config = {
      host: profile.host,
      port: Number(profile.port || 22),
      username: profile.username,
      readyTimeout: 12000,
      hostHash: 'sha256',
      hostVerifier: (hash) => String(hash).replace(/=+$/, '') === fingerprint,
    }
    if (profile.authType === 'password') config.password = secret.password
    else {
      config.privateKey = Buffer.from(secret.privateKey || '', 'utf8')
      if (secret.passphrase) config.passphrase = secret.passphrase
    }
    const timer = setTimeout(() => {
      client.end()
      reject(new Error('timeout'))
    }, 15000)
    client.once('ready', () => {
      clearTimeout(timer)
      client.end()
      resolve(true)
    })
    client.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    client.connect(config)
  })
}

export async function POST(request) {
  if (!isSameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })
  const user = await getSessionUser()
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 })
  if (!checkRateLimit(`sftp-test:${user.id}:${getClientIp(request)}`, { limit: 5, windowMs: 60_000 }).ok) {
    return Response.json({ error: 'rate_limit' }, { status: 429 })
  }
  const body = await request.json().catch(() => null)
  if (typeof body?.profileId !== 'string') return Response.json({ error: 'invalid_profile' }, { status: 400 })
  try {
    const profile = await getOwnedSftpProfile(user.id, body.profileId)
    if (!profile) return Response.json({ error: 'profile_not_found' }, { status: 404 })
    await testConnection(profile)
    return Response.json({ ok: true })
  } catch {
    return Response.json({ error: 'connection_failed' }, { status: 502 })
  }
}
