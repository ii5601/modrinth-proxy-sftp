import { randomBytes, scrypt, timingSafeEqual, createHash } from 'crypto'
import { cookies } from 'next/headers'
import { ensureAuthSchema, getAuthPool } from './authDb'
import { ensureLegacyUser, deleteLegacyUser } from './db'
import { getRequestLocale } from './i18n/server'

export const SESSION_COOKIE = 'mp_session'
export const SSO_COOKIE = 'mp_sid'
export const SSO_HINT_COOKIE = 'mp_sso'
const SIGNED_COOKIE = 'mp_signed'
const NEWS_OFF_COOKIE = 'mp_news_off'
export const FESTIVE_OFF_COOKIE = 'mp_festive_off'
export const CALM_COOKIE = 'site-kitten-calm'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 128 * 1024 * 1024 }
const KEY_LENGTH = 64
const USERNAME_RE = /^[A-Za-z0-9_]{3,24}$/
const PASSWORD_MIN = 8
const PASSWORD_MAX = 128

function derive(password, salt, params) {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, params, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

export async function hashPassword(password) {
  const salt = randomBytes(16)
  const key = await derive(password, salt, SCRYPT)
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, N, r, p, salt, hash] = parts
  const expected = Buffer.from(hash, 'base64')
  const actual = await derive(password, Buffer.from(salt, 'base64'), {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  })
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export function isValidUsername(username) {
  return typeof username === 'string' && USERNAME_RE.test(username)
}

export async function renameUser(userId, username) {
  await ensureAuthSchema()
  try {
    const result = await getAuthPool().query(
      'UPDATE users SET username = $1, username_lower = $2 WHERE id = $3',
      [username, username.toLowerCase(), userId],
    )
    return result.rowCount === 1
  } catch (error) {
    if (error?.code === '23505') return false
    throw error
  }
}

export function isValidPassword(password) {
  return typeof password === 'string' && password.length >= PASSWORD_MIN && password.length <= PASSWORD_MAX
}

export async function changePassword(userId, currentPassword, nextPassword) {
  await ensureAuthSchema()
  const pool = getAuthPool()
  const { rows: [row] } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId])
  if (!row) return 'invalid'
  if (row.password_hash) {
    const ok = await verifyPassword(String(currentPassword || ''), row.password_hash)
    if (!ok) return 'invalid'
  }
  const passwordHash = await hashPassword(nextPassword)
  const keepToken = hashToken(sessionTokenFrom(await cookies()) || '')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, userId])
    await client.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [userId, keepToken])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  return 'ok'
}

export function validateCredentials(username, password) {
  if (!isValidUsername(username)) return 'username'
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    return 'password'
  }
  return null
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

export async function registerUser(username, password) {
  await ensureAuthSchema()
  const passwordHash = await hashPassword(password)
  try {
    const result = await getAuthPool().query(
      'INSERT INTO users (username, username_lower, password_hash, created_at) VALUES ($1, $2, $3, $4) RETURNING id',
      [username, username.toLowerCase(), passwordHash, Date.now()],
    )
    return { id: result.rows[0].id, username }
  } catch (error) {
    if (error?.code === '23505') return null
    throw error
  }
}

export async function authenticateUser(username, password) {
  await ensureAuthSchema()
  const { rows: [user] } = await getAuthPool().query(
    'SELECT id, username, password_hash FROM users WHERE username_lower = $1',
    [String(username || '').toLowerCase()],
  )
  if (!user) {
    await hashPassword(String(password || ''))
    return null
  }
  const ok = await verifyPassword(String(password || ''), user.password_hash)
  return ok ? { id: user.id, username: user.username } : null
}

export async function createSession(userId) {
  await ensureAuthSchema()
  const token = randomBytes(32).toString('base64url')
  const now = Date.now()
  await getAuthPool().query('DELETE FROM sessions WHERE expires_at < $1', [now])
  await getAuthPool().query(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
    [hashToken(token), userId, now, now + SESSION_TTL_MS],
  )
  const { rows: [user] } = await getAuthPool().query('SELECT id, username, password_hash, created_at FROM users WHERE id = $1', [userId])
  if (user) ensureLegacyUser(user)
  return { token, expiresAt: now + SESSION_TTL_MS }
}

export async function startSession(userId) {
  const { token } = await createSession(userId)
  await ensureAuthSchema()
  const pool = getAuthPool()
  await pool.query('UPDATE users SET locale = $1 WHERE id = $2', [await getRequestLocale(), userId])
  const { rows: [prefs] } = await pool.query(
    'SELECT hide_news_badge, hide_festive, kitten_calm FROM users WHERE id = $1',
    [userId],
  )
  await setNewsBadgeCookie(!prefs?.hide_news_badge)
  await setFestiveCookie(!prefs?.hide_festive)
  await setCalmCookie(Boolean(prefs?.kitten_calm))
  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  })
  cookieStore.set(SIGNED_COOKIE, '1', {
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  })
  setSsoCookie(cookieStore, token, SESSION_TTL_MS)
}

function ssoDomain() {
  return process.env.SESSION_COOKIE_DOMAIN || ''
}

export function sessionTokenFrom(cookieStore) {
  if (ssoDomain()) {
    const shared = cookieStore.get(SSO_COOKIE)?.value
    if (shared !== undefined) return shared
  }
  return cookieStore.get(SESSION_COOKIE)?.value
}

async function sessionRow(token) {
  if (typeof token !== 'string' || !token || token.length > 128) return null
  await ensureAuthSchema()
  const { rows: [row] } = await getAuthPool().query(
    'SELECT expires_at FROM sessions WHERE token_hash = $1 AND expires_at > $2',
    [hashToken(token), Date.now()],
  )
  if (row) ensureLegacyUser(row)
  return row || null
}

function setSsoCookie(cookieStore, token, ttlMs) {
  const domain = ssoDomain()
  if (!domain) return
  const options = {
    domain,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: Math.max(0, Math.floor(ttlMs / 1000)),
  }
  cookieStore.set(SSO_COOKIE, token, { ...options, httpOnly: true })
  cookieStore.set(SSO_HINT_COOKIE, '1', options)
}

function clearSsoCookie(cookieStore) {
  const domain = ssoDomain()
  if (!domain) return
  cookieStore.set(SSO_COOKIE, '', { domain, path: '/', maxAge: 0 })
  cookieStore.set(SSO_HINT_COOKIE, '', { domain, path: '/', maxAge: 0 })
}

export async function ensureSsoCookie() {
  if (!ssoDomain()) return
  const cookieStore = await cookies()
  const shared = cookieStore.get(SSO_COOKIE)?.value
  const local = cookieStore.get(SESSION_COOKIE)?.value
  if (shared === undefined) {
    const row = await sessionRow(local)
    if (row) {
      setSsoCookie(cookieStore, local, row.expires_at - Date.now())
    } else {
      if (local !== undefined) cookieStore.delete(SESSION_COOKIE)
      if (cookieStore.get(SIGNED_COOKIE)) cookieStore.delete(SIGNED_COOKIE)
    }
    return
  }
  const row = await sessionRow(shared)
  if (!row) {
    clearSsoCookie(cookieStore)
    if (local !== undefined) cookieStore.delete(SESSION_COOKIE)
    if (cookieStore.get(SIGNED_COOKIE)) cookieStore.delete(SIGNED_COOKIE)
    return
  }
  const maxAge = Math.max(0, Math.floor((row.expires_at - Date.now()) / 1000))
  if (local !== shared) {
    cookieStore.set(SESSION_COOKIE, shared, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge,
    })
  }
  if (cookieStore.get(SIGNED_COOKIE)?.value !== '1') {
    cookieStore.set(SIGNED_COOKIE, '1', {
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge,
    })
  }
  if (cookieStore.get(SSO_HINT_COOKIE)?.value !== '1') setSsoCookie(cookieStore, shared, row.expires_at - Date.now())
}

export async function setFestiveCookie(shown) {
  const cookieStore = await cookies()
  if (shown) {
    cookieStore.delete(FESTIVE_OFF_COOKIE)
    return
  }
  cookieStore.set(FESTIVE_OFF_COOKIE, '1', {
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  })
}

export async function setCalmCookie(calm) {
  const cookieStore = await cookies()
  const domain = ssoDomain()
  cookieStore.set(CALM_COOKIE, calm ? 'on' : 'off', {
    ...(domain ? { domain } : {}),
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  })
}

export async function setNewsBadgeCookie(shown) {
  const cookieStore = await cookies()
  if (shown) {
    cookieStore.delete(NEWS_OFF_COOKIE)
    return
  }
  cookieStore.set(NEWS_OFF_COOKIE, '1', {
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  })
}

export async function deleteAccount(userId) {
  await ensureAuthSchema()
  deleteLegacyUser(userId)
  await getAuthPool().query('DELETE FROM users WHERE id = $1', [userId])
  const cookieStore = await cookies()
  clearSsoCookie(cookieStore)
  cookieStore.delete(SESSION_COOKIE)
  cookieStore.delete(SIGNED_COOKIE)
  cookieStore.delete(NEWS_OFF_COOKIE)
  cookieStore.delete(FESTIVE_OFF_COOKIE)
}

export async function revokeSessionToken(token) {
  if (typeof token !== 'string' || !token || token.length > 128) return
  await ensureAuthSchema()
  await getAuthPool().query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)])
}

export async function endSession() {
  const cookieStore = await cookies()
  await revokeSessionToken(cookieStore.get(SESSION_COOKIE)?.value)
  await revokeSessionToken(cookieStore.get(SSO_COOKIE)?.value)
  clearSsoCookie(cookieStore)
  cookieStore.delete(SESSION_COOKIE)
  cookieStore.delete(SIGNED_COOKIE)
  cookieStore.delete(NEWS_OFF_COOKIE)
  cookieStore.delete(FESTIVE_OFF_COOKIE)
}

export async function getSessionUser() {
  return getUserBySessionToken(sessionTokenFrom(await cookies()))
}

export async function getUserBySessionToken(token) {
  if (typeof token !== 'string' || !token || token.length > 128) return null
  await ensureAuthSchema()
  const { rows: [row] } = await getAuthPool().query(
    `SELECT users.id, users.username, users.created_at, users.github_id, users.telegram_id, users.discord_id, users.discord_notify, users.telegram_notify, users.skip_download_updates, users.update_channels, users.record_history, users.hide_news_badge, users.hide_festive, users.kitten_calm, users.kitten_pets, users.pixel_badge,
       users.timezone, users.quiet_nights, users.quiet_from, users.quiet_to,
       users.mc_uuid, users.mc_name, users.mc_avatar_at, users.password_hash <> '' AS has_password
     FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = $1 AND sessions.expires_at > $2`,
    [hashToken(token), Date.now()],
  )
  if (row) ensureLegacyUser(row)
  return row || null
}

export function isSameOrigin(request) {
  const origin = request.headers.get('origin')
  if (!origin) return false
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host')
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}
