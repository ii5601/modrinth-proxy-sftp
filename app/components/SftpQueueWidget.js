'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { usePathname } from 'next/navigation'

const STORAGE_KEY = 'modrinth-black-sftp-queue-v1'
const QUEUE_EVENT = 'modrinth-sftp-queue-add'

function readQueue() {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')
    return Array.isArray(value) ? value : []
  } catch { return [] }
}

function writeQueue(items) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(items))
  window.dispatchEvent(new CustomEvent('modrinth-sftp-queue-change', { detail: items }))
}

export default function SftpQueueWidget() {
  const pathname = usePathname()
  const [items, setItems] = useState([])
  const [profiles, setProfiles] = useState([])
  const [profileId, setProfileId] = useState('')
  const [open, setOpen] = useState(false)
  const [running, setRunning] = useState(false)
  const [notice, setNotice] = useState('')
  const [ready, setReady] = useState(false)

  const refresh = useCallback(() => setItems(readQueue()), [])

  useEffect(() => {
    refresh()
    setReady(true)
    const onQueue = (event) => {
      const incoming = event.detail
      if (!incoming || !Array.isArray(incoming.files) || !incoming.files.length) return
      const next = [...readQueue(), {
        id: crypto.randomUUID(),
        title: String(incoming.title || 'Modrinth download').slice(0, 160),
        zipName: String(incoming.zipName || 'modrinth-download.zip').slice(0, 160),
        files: incoming.files.slice(0, 100).map(file => ({ url: file.url, filename: file.filename })),
        status: 'queued',
        createdAt: Date.now(),
      }]
      writeQueue(next)
      setItems(next)
      setNotice('Добавлено в очередь')
    }
    const onChange = (event) => setItems(Array.isArray(event.detail) ? event.detail : readQueue())
    window.addEventListener(QUEUE_EVENT, onQueue)
    window.addEventListener('modrinth-sftp-queue-change', onChange)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener(QUEUE_EVENT, onQueue)
      window.removeEventListener('modrinth-sftp-queue-change', onChange)
      window.removeEventListener('storage', refresh)
    }
  }, [refresh])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    fetch('/api/account/sftp-profiles', { cache: 'no-store' })
      .then(async response => {
        const data = await response.json()
        if (!response.ok) throw new Error(response.status === 401 ? 'Войди в аккаунт, чтобы использовать SFTP.' : 'Не удалось загрузить SFTP-профили.')
        if (!cancelled) {
          setProfiles(data.profiles || [])
          setProfileId(current => current || data.profiles?.find(item => item.isDefault)?.id || data.profiles?.[0]?.id || '')
        }
      })
      .catch(error => { if (!cancelled) setNotice(error.message) })
    return () => { cancelled = true }
  }, [open])

  const pending = useMemo(() => items.filter(item => item.status !== 'done'), [items])

  function remove(id) {
    const next = readQueue().filter(item => item.id !== id)
    writeQueue(next)
    setItems(next)
  }

  function clearCompleted() {
    const next = readQueue().filter(item => item.status !== 'done')
    writeQueue(next)
    setItems(next)
  }

  async function runQueue() {
    if (running || !profileId || !pending.length) return
    setRunning(true)
    setNotice('')
    try {
      for (const item of pending) {
        const current = readQueue().map(entry => entry.id === item.id ? { ...entry, status: 'uploading' } : entry)
        writeQueue(current)
        try {
          const response = await fetch('/api/sftp/transfer', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileId, files: item.files, zipName: item.zipName }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data.error || 'transfer_failed')
          const next = readQueue().map(entry => entry.id === item.id ? { ...entry, status: 'done', remoteFile: data.remoteFile, bytes: data.bytes } : entry)
          writeQueue(next)
        } catch (error) {
          const next = readQueue().map(entry => entry.id === item.id ? { ...entry, status: 'error', error: error.message } : entry)
          writeQueue(next)
        }
      }
      setNotice('Обработка очереди завершена.')
    } finally {
      setRunning(false)
    }
  }

  if (!ready || pathname === '/' || pathname === '/home' || pathname?.startsWith('/menu')) return null

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(value => !value)}
        className="fixed bottom-5 right-5 z-[180] inline-flex h-14 items-center gap-2 rounded-full border border-emerald-400/30 bg-[#151a18] px-5 text-sm font-bold text-white shadow-2xl shadow-black/40 transition hover:-translate-y-0.5 hover:bg-[#202a24]"
        aria-label="Очередь SFTP"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="size-5 text-emerald-400"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>
        Очередь
        <span className="rounded-full bg-emerald-400 px-2 py-0.5 text-xs text-black">{pending.length}</span>
      </button>

      {open && (
        <section className="fixed bottom-24 right-5 z-[181] flex max-h-[min(70vh,620px)] w-[min(440px,calc(100vw-2.5rem))] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#151719] text-white shadow-2xl">
          <header className="flex items-center justify-between border-b border-white/10 p-4">
            <div><h2 className="font-bold">Очередь SFTP</h2><p className="text-xs text-gray-400">{pending.length} заданий ожидает обработки</p></div>
            <button type="button" onClick={() => setOpen(false)} className="rounded-lg px-2 py-1 text-gray-400 hover:bg-white/10" aria-label="Закрыть">✕</button>
          </header>
          <div className="space-y-3 overflow-y-auto p-4">
            <label className="block text-xs font-semibold text-gray-400">Сервер назначения
              <select value={profileId} onChange={event => setProfileId(event.target.value)} className="mt-1 w-full rounded-xl border border-white/10 bg-[#222629] p-3 text-sm text-white">
                <option value="">Выбери SFTP-профиль</option>
                {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name} — {profile.host}</option>)}
              </select>
            </label>
            {items.length === 0 ? <p className="py-8 text-center text-sm text-gray-500">Очередь пока пуста. Добавь файлы через кнопку в окне скачивания.</p> : items.map(item => (
              <article key={item.id} className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0"><p className="truncate text-sm font-semibold">{item.title}</p><p className="mt-1 text-xs text-gray-400">{item.files.length} файл(ов) · {item.zipName}</p></div>
                  <span className={item.status === 'done' ? 'text-xs text-emerald-400' : item.status === 'error' ? 'text-xs text-red-400' : item.status === 'uploading' ? 'text-xs text-sky-400' : 'text-xs text-gray-400'}>{item.status === 'done' ? 'Готово' : item.status === 'error' ? 'Ошибка' : item.status === 'uploading' ? 'Передача…' : 'В очереди'}</span>
                </div>
                {item.remoteFile && <p className="mt-2 break-all text-[11px] text-emerald-300">{item.remoteFile}</p>}
                {item.error && <p className="mt-2 break-words text-[11px] text-red-300">{item.error}</p>}
                <div className="mt-2 flex justify-end"><button type="button" disabled={running} onClick={() => remove(item.id)} className="text-xs text-gray-500 hover:text-red-300">Убрать</button></div>
              </article>
            ))}
          </div>
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 p-4">
            <button type="button" onClick={clearCompleted} disabled={running} className="text-xs text-gray-400 hover:text-white">Очистить завершённые</button>
            <button type="button" onClick={runQueue} disabled={running || !profileId || !pending.length} className="rounded-xl bg-emerald-400 px-4 py-2.5 text-sm font-bold text-black disabled:opacity-40">{running ? 'Передача…' : 'Начать передачу'}</button>
          </footer>
          {notice && <p role="status" className="border-t border-white/10 px-4 py-2 text-xs text-gray-300">{notice}</p>}
        </section>
      )}
    </>
  )
}
