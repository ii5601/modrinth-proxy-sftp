'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

export function useTurnstile(enabled = true) {
  const containerRef = useRef(null)
  const widgetIdRef = useRef(null)
  const [token, setToken] = useState('')

  const reset = useCallback(() => {
    setToken('')
    if (widgetIdRef.current !== null && window.turnstile) {
      window.turnstile.reset(widgetIdRef.current)
    }
  }, [])

  useEffect(() => {
    const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    if (!enabled) return
    if (!siteKey || !containerRef.current) return

    let cancelled = false
    let script = document.querySelector('script[data-cloudflare-turnstile]')
    let ownedScript = false

    const render = () => {
      if (cancelled || !containerRef.current || !window.turnstile || widgetIdRef.current !== null) return
      widgetIdRef.current = window.turnstile.render(containerRef.current, {
        sitekey: siteKey,
        callback: (value) => setToken(value),
        'expired-callback': () => setToken(''),
        'error-callback': () => setToken(''),
        theme: 'dark',
      })
    }

    if (window.turnstile) {
      render()
    } else {
      if (!script) {
        script = document.createElement('script')
        script.src = SCRIPT_URL
        script.async = true
        script.defer = true
        script.dataset.cloudflareTurnstile = 'true'
        ownedScript = true
      }
      script.addEventListener('load', render)
      if (ownedScript) document.head.appendChild(script)
    }

    return () => {
      cancelled = true
      if (script) script.removeEventListener('load', render)
      if (widgetIdRef.current !== null && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current)
        widgetIdRef.current = null
      }
    }
  }, [enabled])

  return { containerRef, token, reset }
}
