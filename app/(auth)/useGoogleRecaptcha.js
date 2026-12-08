'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

const SCRIPT_URL = 'https://www.google.com/recaptcha/api.js?render=explicit'

export function useGoogleRecaptcha(enabled = true) {
  const containerRef = useRef(null)
  const widgetIdRef = useRef(null)
  const [token, setToken] = useState('')
  const [status, setStatus] = useState('loading')

  const reset = useCallback(() => {
    setToken('')
    if (widgetIdRef.current !== null && window.grecaptcha) {
      window.grecaptcha.reset(widgetIdRef.current)
    }
  }, [])

  useEffect(() => {
    const siteKey = process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY
    if (!enabled) return
    if (!siteKey || !containerRef.current) {
      setStatus('unconfigured')
      return
    }

    let cancelled = false
    let script = document.querySelector('script[data-google-recaptcha]')
    let ownedScript = false

    const render = () => {
      if (cancelled || !containerRef.current || !window.grecaptcha?.render || widgetIdRef.current !== null) return
      try {
        widgetIdRef.current = window.grecaptcha.render(containerRef.current, {
          sitekey: siteKey,
          theme: 'dark',
          callback: (value) => { setToken(value); setStatus('ready') },
          'expired-callback': () => setToken(''),
          'error-callback': () => { setToken(''); setStatus('error') },
        })
        setStatus('ready')
      } catch {
        setStatus('error')
      }
    }

    if (window.grecaptcha?.render) {
      render()
    } else {
      if (!script) {
        script = document.createElement('script')
        script.src = SCRIPT_URL
        script.async = true
        script.defer = true
        script.dataset.googleRecaptcha = 'true'
        ownedScript = true
      }
      script.addEventListener('load', render)
      script.addEventListener('error', () => setStatus('error'), { once: true })
      if (ownedScript) document.head.appendChild(script)
    }

    return () => {
      cancelled = true
      if (script) script.removeEventListener('load', render)
      if (widgetIdRef.current !== null && window.grecaptcha?.reset) {
        try { window.grecaptcha.reset(widgetIdRef.current) } catch {}
        widgetIdRef.current = null
      }
    }
  }, [enabled])

  return { containerRef, token, status, reset }
}
