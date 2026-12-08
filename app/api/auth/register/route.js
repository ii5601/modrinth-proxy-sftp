import { isSameOrigin, registerUser, startSession, validateCredentials } from '@/lib/auth'
import { recordSignup, signupAllowed, verifyCaptcha } from '@/lib/captcha'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { verifyTurnstile } from '@/lib/turnstile'
import { verifyGoogleRecaptcha } from '@/lib/googleRecaptcha'

const RATE_LIMIT = { limit: 10, windowMs: 60 * 60 * 1000 }

export async function POST(request) {
  if (!isSameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })

  const ip = getClientIp(request)
  const rate = checkRateLimit(`auth-register:${ip}`, RATE_LIMIT)
  if (!rate.ok) return Response.json({ error: 'rate_limit' }, { status: 429 })

  const body = await request.json().catch(() => null)
  if (body?.website) return Response.json({ error: 'forbidden' }, { status: 403 })
  const provider = body?.captchaProvider === 'google' ? 'google' : 'turnstile'
  const providerResult = provider === 'google'
    ? await verifyGoogleRecaptcha(body?.googleRecaptchaToken, ip)
    : await verifyTurnstile(body?.turnstileToken, ip)
  if (!providerResult.ok) {
    console.warn('[auth-captcha] provider verification failed', { provider, reason: providerResult.reason, codes: providerResult.codes, status: providerResult.status })
    return Response.json({ error: 'captcha', captcha: { provider, stage: 'provider', reason: providerResult.reason, codes: providerResult.codes } }, { status: 400 })
  }
  if (!(await signupAllowed(ip))) return Response.json({ error: 'signup_limit' }, { status: 429 })
  if (!(await verifyCaptcha(body?.captcha, 'register', ip))) {
    console.warn('[auth-captcha] proof-of-work rejected', { provider, mode: 'register' })
    return Response.json({ error: 'captcha', captcha: { provider, stage: 'proof_of_work', reason: 'invalid_or_expired_proof' } }, { status: 400 })
  }

  const username = typeof body?.username === 'string' ? body.username.trim() : ''
  const password = body?.password
  const invalid = validateCredentials(username, password)
  if (invalid) return Response.json({ error: invalid }, { status: 400 })

  const user = await registerUser(username, password)
  if (!user) return Response.json({ error: 'taken' }, { status: 409 })

  await recordSignup(ip)
  await startSession(user.id)
  return Response.json({ user: { username: user.username } })
}
