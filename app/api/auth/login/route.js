import { authenticateUser, isSameOrigin, startSession } from '@/lib/auth'
import {
  clearLoginFailures,
  clearLoginNameFailures,
  loginNameLocked,
  recordLoginFailure,
  recordLoginNameFailure,
  verifyCaptcha,
} from '@/lib/captcha'
import { linkHeldIdentity } from '@/lib/externalAccounts'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { verifyTurnstile } from '@/lib/turnstile'
import { verifyGoogleRecaptcha } from '@/lib/googleRecaptcha'

const RATE_LIMIT = { limit: 10, windowMs: 10 * 60 * 1000 }

export async function POST(request) {
  if (!isSameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })

  const ip = getClientIp(request)
  const rate = checkRateLimit(`auth-login:${ip}`, RATE_LIMIT)
  if (!rate.ok) return Response.json({ error: 'rate_limit' }, { status: 429 })

  const body = await request.json().catch(() => null)
  if (body?.website) return Response.json({ error: 'invalid' }, { status: 401 })
  const provider = body?.captchaProvider === 'google' ? 'google' : 'turnstile'
  const providerResult = provider === 'google'
    ? await verifyGoogleRecaptcha(body?.googleRecaptchaToken, ip)
    : await verifyTurnstile(body?.turnstileToken, ip)
  if (!providerResult.ok) {
    console.warn('[auth-captcha] provider verification failed', { provider, reason: providerResult.reason, codes: providerResult.codes, status: providerResult.status })
    return Response.json({ error: 'captcha', captcha: { provider, stage: 'provider', reason: providerResult.reason, codes: providerResult.codes } }, { status: 400 })
  }
  if (!(await verifyCaptcha(body?.captcha, 'login', ip))) {
    console.warn('[auth-captcha] proof-of-work rejected', { provider, mode: 'login' })
    return Response.json({ error: 'captcha', captcha: { provider, stage: 'proof_of_work', reason: 'invalid_or_expired_proof' } }, { status: 400 })
  }

  const username = typeof body?.username === 'string' ? body.username.trim().slice(0, 64) : ''
  const password = typeof body?.password === 'string' ? body.password.slice(0, 256) : ''

  if (await loginNameLocked(username)) return Response.json({ error: 'rate_limit' }, { status: 429 })

  const user = await authenticateUser(username, password)
  if (!user) {
    await recordLoginFailure(ip)
    await recordLoginNameFailure(username)
    return Response.json({ error: 'invalid' }, { status: 401 })
  }

  await clearLoginFailures(ip)
  await clearLoginNameFailures(username)
  await startSession(user.id)
  if (body?.linkHeld) await linkHeldIdentity(user.id)
  return Response.json({ user: { username: user.username } })
}
