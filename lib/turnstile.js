const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

export async function verifyTurnstile(token, remoteIp) {
  const secret = process.env.TURNSTILE_SECRET_KEY
  if (!secret) return { ok: false, reason: 'secret_not_configured', codes: [] }
  if (typeof token !== 'string' || !token) return { ok: false, reason: 'token_missing', codes: [] }
  if (token.length > 2048) return { ok: false, reason: 'token_too_large', codes: [] }

  const body = new URLSearchParams({ secret, response: token })
  if (typeof remoteIp === 'string' && remoteIp) body.set('remoteip', remoteIp)

  try {
    const response = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return { ok: false, reason: 'cloudflare_http_error', status: response.status, codes: [] }
    const result = await response.json()
    if (result.success !== true) {
      const codes = Array.isArray(result['error-codes']) ? result['error-codes'].filter((code) => typeof code === 'string') : []
      return { ok: false, reason: 'cloudflare_rejected', codes }
    }
    return { ok: true, reason: 'verified', codes: [] }
  } catch {
    return { ok: false, reason: 'cloudflare_network_error', codes: [] }
  }
}
