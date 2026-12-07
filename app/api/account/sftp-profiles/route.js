import { getSessionUser, isSameOrigin } from '@/lib/auth'
import { ensureSftpSchema, getSftpPool, encryptSftpSecret, publicSftpProfile } from '@/lib/sftpProfiles'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function validHost(host) {
  return typeof host === 'string' && host.length <= 253 &&
    /^[a-zA-Z0-9.-]+$/.test(host) && !host.startsWith('.') && !host.endsWith('.')
}

export async function GET(request) {
  if (!isSameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })
  const user = await getSessionUser()
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 })
  try {
    await ensureSftpSchema()
    const { rows } = await getSftpPool().query(
      'SELECT id, name, host, port, username, auth_type, fingerprint, remote_dir, is_default, created_at, encrypted_secret FROM sftp_profiles WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC',
      [user.id],
    )
    return Response.json({ profiles: rows.map(publicSftpProfile) })
  } catch {
    return Response.json({ error: 'sftp_storage_unavailable' }, { status: 503 })
  }
}

export async function POST(request) {
  if (!isSameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })
  const user = await getSessionUser()
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 })
  if (!checkRateLimit(`sftp-profile:${user.id}:${getClientIp(request)}`, { limit: 10, windowMs: 60_000 }).ok) {
    return Response.json({ error: 'rate_limit' }, { status: 429 })
  }

  const body = await request.json().catch(() => null)
  const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 64) : ''
  const host = typeof body?.host === 'string' ? body.host.trim().toLowerCase() : ''
  const username = typeof body?.username === 'string' ? body.username.trim().slice(0, 128) : ''
  const port = Number(body?.port || 22)
  const fingerprint = typeof body?.fingerprint === 'string' ? body.fingerprint.replace(/^SHA256:/i, '').replace(/=+$/, '') : ''
  const remoteDir = typeof body?.remoteDir === 'string' ? body.remoteDir.trim().slice(0, 512) : '/'
  const authType = body?.authType
  const secret = authType === 'password'
    ? { password: body?.password }
    : authType === 'private_key'
      ? { privateKey: body?.privateKey, passphrase: body?.passphrase || '' }
      : null

  if (!name || !validHost(host) || !username || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !/^[A-Za-z0-9+/]{30,100}$/.test(fingerprint) || !remoteDir.startsWith('/') ||
      !secret || (authType === 'password' ? typeof secret.password !== 'string' || !secret.password : typeof secret.privateKey !== 'string' || !secret.privateKey.includes('PRIVATE KEY'))) {
    return Response.json({ error: 'invalid_profile' }, { status: 400 })
  }

  try {
    await ensureSftpSchema()
    const db = getSftpPool()
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      if (body.isDefault) await client.query('UPDATE sftp_profiles SET is_default = FALSE WHERE user_id = $1', [user.id])
      const { rows } = await client.query(
        `INSERT INTO sftp_profiles (user_id, name, host, port, username, auth_type, encrypted_secret, fingerprint, remote_dir, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING id, name, host, port, username, auth_type, fingerprint, remote_dir, is_default, created_at, encrypted_secret`,
        [user.id, name, host, port, username, authType, encryptSftpSecret(secret), fingerprint, remoteDir, Boolean(body.isDefault)],
      )
      await client.query('COMMIT')
      return Response.json({ profile: publicSftpProfile(rows[0]) }, { status: 201 })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  } catch (error) {
    const message = error?.message === 'sftp_encryption_key_missing' || error?.message === 'sftp_encryption_key_invalid'
      ? error.message : 'sftp_storage_unavailable'
    return Response.json({ error: message }, { status: 503 })
  }
}

export async function PATCH(request) {
  if (!isSameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })
  const user = await getSessionUser()
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 })
  const body = await request.json().catch(() => null)
  const id = body?.id
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: 'invalid_id' }, { status: 400 })
  try {
    await ensureSftpSchema()
    const db = getSftpPool()
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      const found = await client.query('SELECT id FROM sftp_profiles WHERE id = $1 AND user_id = $2', [id, user.id])
      if (!found.rowCount) {
        await client.query('ROLLBACK')
        return Response.json({ error: 'not_found' }, { status: 404 })
      }
      await client.query('UPDATE sftp_profiles SET is_default = FALSE WHERE user_id = $1', [user.id])
      await client.query('UPDATE sftp_profiles SET is_default = TRUE, updated_at = NOW() WHERE id = $1 AND user_id = $2', [id, user.id])
      await client.query('COMMIT')
      return Response.json({ ok: true })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  } catch {
    return Response.json({ error: 'sftp_storage_unavailable' }, { status: 503 })
  }
}

export async function DELETE(request) {
  if (!isSameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })
  const user = await getSessionUser()
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 })
  const id = new URL(request.url).searchParams.get('id')
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: 'invalid_id' }, { status: 400 })
  try {
    await ensureSftpSchema()
    const result = await getSftpPool().query('DELETE FROM sftp_profiles WHERE id = $1 AND user_id = $2', [id, user.id])
    return Response.json({ ok: true, deleted: result.rowCount === 1 })
  } catch {
    return Response.json({ error: 'sftp_storage_unavailable' }, { status: 503 })
  }
}
