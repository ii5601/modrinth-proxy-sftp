import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto'
import { cookies } from 'next/headers'
import { startSession } from './auth'
import { recordSignup, signupAllowed } from './captcha'
import { getAuthMeta, getAuthPool, setAuthMeta, ensureAuthSchema } from './authDb'
import { announceDiscordLink, setDiscordLinkedRole } from './discordBot'
import { safeNext } from './safeNext'

const COLUMNS = { github: 'github_id', telegram: 'telegram_id', discord: 'discord_id' }
const HELD_COOKIE = 'mp_gh_held'
const HELD_TTL_S = 15 * 60
const USERNAME_MAX = 24
const USERNAME_MIN = 3
const USERNAME_ATTEMPTS = 6

export function externalUsername(login) {
  return login.replace(/[^A-Za-z0-9_]/g, '_').slice(0, USERNAME_MAX).padEnd(USERNAME_MIN, '_')
}

function validExternalId(id) {
  return Number.isSafeInteger(id) || (typeof id === 'string' && /^\d{1,20}$/.test(id))
}

async function usernameTaken(username) {
  await ensureAuthSchema()
  const result = await getAuthPool().query('SELECT 1 FROM users WHERE username_lower = $1 LIMIT 1', [username.toLowerCase()])
  return result.rowCount > 0
}

async function findUserByExternal(provider, externalId) {
  await ensureAuthSchema()
  const result = await getAuthPool().query(
    `SELECT id, username FROM users WHERE ${COLUMNS[provider]} = $1 LIMIT 1`,
    [String(externalId)],
  )
  return result.rows[0] || null
}

async function linkExternal(provider, userId, externalId) {
  await ensureAuthSchema()
  const owner = await findUserByExternal(provider, externalId)
  if (owner) return String(owner.id) === String(userId)
  const column = COLUMNS[provider]
  try {
    const result = await getAuthPool().query(
      `UPDATE users SET ${column} = $1 WHERE id = $2 AND ${column} IS NULL RETURNING id`,
      [String(externalId), userId],
    )
    if (result.rowCount !== 1) return false
    announceLink(provider, externalId, userId).catch(() => {})
    return true
  } catch (error) {
    if (error?.code === '23505') return false
    throw error
  }
}

async function announceLink(provider, externalId, userId, username = null) {
  if (provider !== 'discord') return
  const result = username ? null : await getAuthPool().query('SELECT username FROM users WHERE id = $1', [userId])
  const name = username || result?.rows[0]?.username
  if (name) announceDiscordLink(externalId, name).catch(() => {})
  setDiscordLinkedRole(externalId, true).catch(() => {})
}

function usernameCandidates(login) {
  const base = externalUsername(login)
  const short = base.slice(0, USERNAME_MAX - 5)
  return [base, ...Array.from({ length: USERNAME_ATTEMPTS - 1 }, () => `${short}_${randomInt(1000, 10000)}`)]
}

async function registerExternalUser(provider, externalId, login) {
  await ensureAuthSchema()
  for (const username of usernameCandidates(login)) {
    try {
      const result = await getAuthPool().query(
        `INSERT INTO users (username, username_lower, password_hash, created_at, ${COLUMNS[provider]})
         VALUES ($1, $2, '', $3, $4) RETURNING id, username`,
        [username, username.toLowerCase(), Date.now(), String(externalId)],
      )
      const user = result.rows[0]
      announceLink(provider, externalId, user.id, username).catch(() => {})
      return user
    } catch (error) {
      if (error?.code !== '23505') throw error
      const existing = await findUserByExternal(provider, externalId)
      if (existing) return existing
    }
  }
  return null
}

async function heldSignature(payload) {
  await ensureAuthSchema()
  let secret = await getAuthMeta('github_held_secret')
  if (!secret) {
    secret = randomBytes(32).toString('hex')
    await setAuthMeta('github_held_secret', secret)
  }
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

async function holdIdentity(provider, identity, next) {
  const payload = Buffer.from(
    JSON.stringify({
      provider,
      id: identity.id,
      login: identity.login,
      next: next || '',
      exp: Date.now() + HELD_TTL_S * 1000,
    }),
  ).toString('base64url')
  const cookieStore = await cookies()
  cookieStore.set(HELD_COOKIE, `${payload}.${await heldSignature(payload)}`, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: HELD_TTL_S,
  })
}

export async function heldIdentity() {
  const [payload, signature] = ((await cookies()).get(HELD_COOKIE)?.value || '').split('.')
  if (!payload || !signature) return null
  const expected = Buffer.from(await heldSignature(payload))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null
  let data
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!validExternalId(data?.id) || typeof data.login !== 'string' || !(data.exp > Date.now())) return null
  return {
    provider: Object.hasOwn(COLUMNS, data.provider) ? data.provider : 'github',
    id: data.id,
    login: data.login,
    username: externalUsername(data.login),
    next: safeNext(data.next),
  }
}

export async function releaseIdentity() {
  const cookieStore = await cookies()
  cookieStore.set(HELD_COOKIE, '', { path: '/', maxAge: 0 })
}

export async function linkHeldIdentity(userId) {
  const held = await heldIdentity()
  if (!held) return
  await linkExternal(held.provider, userId, held.id)
  await releaseIdentity()
}

export async function createFromHeldIdentity(ip) {
  const held = await heldIdentity()
  if (!held) return 'missing'
  let user = await findUserByExternal(held.provider, held.id)
  if (!user) {
    if (!signupAllowed(ip)) return 'signup_limit'
    user = await registerExternalUser(held.provider, held.id, held.login)
    if (!user) return 'error'
    recordSignup(ip)
  }
  await releaseIdentity()
  await startSession(user.id)
  return 'session'
}

export async function unlinkExternal(provider, userId) {
  if (typeof provider !== 'string' || !Object.hasOwn(COLUMNS, provider)) return 'bad'
  await ensureAuthSchema()
  const result = await getAuthPool().query('SELECT password_hash, github_id, telegram_id, discord_id FROM users WHERE id = $1', [userId])
  const user = result.rows[0]
  const column = COLUMNS[provider]
  if (!user || user[column] === null) return 'bad'
  const otherWays = Object.values(COLUMNS).filter((name) => name !== column && user[name] !== null).length
  if (!user.password_hash && otherWays === 0) return 'last'
  await getAuthPool().query(`UPDATE users SET ${column} = NULL WHERE id = $1`, [userId])
  if (provider === 'discord') setDiscordLinkedRole(user.discord_id, false).catch(() => {})
  return 'ok'
}

export async function resolveExternalSignIn(provider, identity, { currentUser, ip, next }) {
  if (currentUser) return (await linkExternal(provider, currentUser.id, identity.id)) ? 'linked' : 'taken'

  let user = await findUserByExternal(provider, identity.id)
  if (!user) {
    if (await usernameTaken(externalUsername(identity.login))) {
      await holdIdentity(provider, identity, next)
      return 'held'
    }
    if (!signupAllowed(ip)) return 'signup_limit'
    user = await registerExternalUser(provider, identity.id, identity.login)
    if (!user) return 'error'
    recordSignup(ip)
  }

  await startSession(user.id)
  return 'session'
}
