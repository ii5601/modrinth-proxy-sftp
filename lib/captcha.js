import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto'
import { ensureAuthSchema, getAuthPool, getOrCreateAuthMeta } from './authDb'

const DAY_MS = 24 * 60 * 60 * 1000
const CHALLENGE_TTL_MS = 5 * 60 * 1000
const FAILURE_WINDOW_MS = 15 * 60 * 1000
const LOGIN_BASE_BITS = 18
const LOGIN_MAX_BITS = 24
const REGISTER_BASE_BITS = 19
const REGISTER_MAX_BITS = 24
const LOGIN_BITS_PER_FAILURE = 2
const SIGNUPS_PER_IP_PER_DAY = 3
const SIGNUPS_PER_SUBNET_PER_DAY = 10
const NAME_FAILURE_LIMIT = 20
const MODES = new Set(['login', 'register'])

async function getSecret() {
  await ensureAuthSchema()
  return getOrCreateAuthMeta('captcha_secret', () => randomBytes(32).toString('hex'))
}

async function sign(value) {
  return createHmac('sha256', await getSecret()).update(value).digest('base64url')
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

function subnetOf(ip) {
  const value = String(ip || 'unknown').trim().toLowerCase()
  const v4 = value.match(/(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.\\d{1,3}$/)
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}`
  if (value.includes(':')) return value.split(':').slice(0, 4).join(':')
  return value
}

async function networkKeys(ip) {
  return {
    ipKey: await sign(`ip:${ip}`),
    subnetKey: await sign(`subnet:${subnetOf(ip)}`),
  }
}

async function recentSignups(ip) {
  await ensureAuthSchema()
  const { ipKey, subnetKey } = await networkKeys(ip)
  const since = Date.now() - DAY_MS
  const result = await getAuthPool().query(
    `SELECT
       COUNT(*) FILTER (WHERE ip_key = $1) AS by_ip,
       COUNT(*) FILTER (WHERE subnet_key = $2) AS by_subnet
     FROM signup_log WHERE created_at > $3`,
    [ipKey, subnetKey, since],
  )
  return {
    byIp: Number(result.rows[0]?.by_ip || 0),
    bySubnet: Number(result.rows[0]?.by_subnet || 0),
  }
}

export async function signupAllowed(ip) {
  const { byIp, bySubnet } = await recentSignups(ip)
  return byIp < SIGNUPS_PER_IP_PER_DAY && bySubnet < SIGNUPS_PER_SUBNET_PER_DAY
}

export async function recordSignup(ip) {
  await ensureAuthSchema()
  const { ipKey, subnetKey } = await networkKeys(ip)
  const now = Date.now()
  await getAuthPool().query('DELETE FROM signup_log WHERE created_at < $1', [now - DAY_MS])
  await getAuthPool().query(
    'INSERT INTO signup_log (ip_key, subnet_key, created_at) VALUES ($1, $2, $3)',
    [ipKey, subnetKey, now],
  )
}

async function nameKey(username) {
  const name = String(username || '').trim().toLowerCase()
  return name ? sign(`name:${name}`) : null
}

export async function loginNameLocked(username) {
  await ensureAuthSchema()
  const key = await nameKey(username)
  if (!key) return false
  const result = await getAuthPool().query(
    'SELECT failure_count, updated_at FROM auth_name_failures WHERE name_key = $1',
    [key],
  )
  const row = result.rows[0]
  if (!row || Date.now() - Number(row.updated_at) > FAILURE_WINDOW_MS) return false
  return Number(row.failure_count) >= NAME_FAILURE_LIMIT
}

export async function recordLoginNameFailure(username) {
  await ensureAuthSchema()
  const key = await nameKey(username)
  if (!key) return
  const now = Date.now()
  await getAuthPool().query(
    `INSERT INTO auth_name_failures (name_key, failure_count, updated_at)
     VALUES ($1, 1, $2)
     ON CONFLICT(name_key) DO UPDATE SET
       failure_count = CASE
         WHEN auth_name_failures.updated_at < $2 - $3 THEN 1
         ELSE auth_name_failures.failure_count + 1
       END,
       updated_at = $2`,
    [key, now, FAILURE_WINDOW_MS],
  )
}

export async function clearLoginNameFailures(username) {
  await ensureAuthSchema()
  const key = await nameKey(username)
  if (key) await getAuthPool().query('DELETE FROM auth_name_failures WHERE name_key = $1', [key])
}

async function recentFailures(ip) {
  await ensureAuthSchema()
  const key = await sign(`ip:${ip}`)
  const result = await getAuthPool().query(
    'SELECT failure_count, updated_at FROM auth_login_failures WHERE ip_key = $1',
    [key],
  )
  const row = result.rows[0]
  if (!row || Date.now() - Number(row.updated_at) > FAILURE_WINDOW_MS) return 0
  return Number(row.failure_count)
}

export async function recordLoginFailure(ip) {
  await ensureAuthSchema()
  const key = await sign(`ip:${ip}`)
  const now = Date.now()
  await getAuthPool().query(
    `INSERT INTO auth_login_failures (ip_key, failure_count, updated_at)
     VALUES ($1, 1, $2)
     ON CONFLICT(ip_key) DO UPDATE SET
       failure_count = CASE
         WHEN auth_login_failures.updated_at < $2 - $3 THEN 1
         ELSE auth_login_failures.failure_count + 1
       END,
       updated_at = $2`,
    [key, now, FAILURE_WINDOW_MS],
  )
}

export async function clearLoginFailures(ip) {
  await ensureAuthSchema()
  const key = await sign(`ip:${ip}`)
  await getAuthPool().query('DELETE FROM auth_login_failures WHERE ip_key = $1', [key])
}

async function difficultyFor(mode, ip) {
  if (mode === 'register') {
    return Math.min(REGISTER_MAX_BITS, REGISTER_BASE_BITS + (await recentSignups(ip)).bySubnet)
  }
  return Math.min(LOGIN_MAX_BITS, LOGIN_BASE_BITS + LOGIN_BITS_PER_FAILURE * (await recentFailures(ip)))
}

export async function createCaptcha(mode, ip) {
  if (!MODES.has(mode)) return null
  await ensureAuthSchema()
  const salt = randomBytes(12).toString('base64url')
  const bits = await difficultyFor(mode, ip)
  const payload = Buffer.from(
    JSON.stringify({
      id: randomBytes(12).toString('base64url'),
      mode,
      exp: Date.now() + CHALLENGE_TTL_MS,
      salt,
      bits,
      net: (await sign(`bind:${ip}`)).slice(0, 16),
    }),
  ).toString('base64url')

  return { token: `${payload}.${await sign(payload)}`, salt, bits }
}

function leadingZeroBits(buffer) {
  let bits = 0
  for (const byte of buffer) {
    if (byte === 0) {
      bits += 8
      continue
    }
    return bits + Math.clz32(byte) - 24
  }
  return bits
}

export async function verifyCaptcha(captcha, mode, ip) {
  const token = typeof captcha?.token === 'string' ? captcha.token : ''
  const [payload, signature] = token.split('.')
  if (!payload || !signature || !safeEqual(await sign(payload), signature)) return false

  let data
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return false
  }

  const now = Date.now()
  if (
    data.mode !== mode ||
    !MODES.has(data.mode) ||
    !Number.isFinite(data.exp) ||
    data.exp < now ||
    typeof data.id !== 'string' ||
    !safeEqual(data.net, (await sign(`bind:${ip}`)).slice(0, 16)) ||
    !Number.isInteger(data.bits) ||
    data.bits < await difficultyFor(mode, ip)
  ) return false

  const counter = String(captcha.counter ?? '')
  if (!/^\\d{1,12}$/.test(counter)) return false
  const digest = createHash('sha256').update(`${data.salt}:${counter}`).digest()
  if (leadingZeroBits(digest) < data.bits) return false

  await ensureAuthSchema()
  const pool = getAuthPool()
  await pool.query('DELETE FROM captcha_used WHERE expires_at < $1', [now])
  const used = await pool.query(
    'INSERT INTO captcha_used (challenge_id, expires_at) VALUES ($1, $2) ON CONFLICT(challenge_id) DO NOTHING',
    [data.id, data.exp],
  )
  return used.rowCount === 1
}
