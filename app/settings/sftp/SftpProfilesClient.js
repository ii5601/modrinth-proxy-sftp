'use client'

import { useEffect, useState } from 'react'

const field = 'w-full rounded-xl border border-gray-700 bg-black/20 px-3 py-2.5 text-sm text-white outline-none focus:border-modrinth-green'
const button = 'rounded-xl px-4 py-2 text-sm font-bold transition-opacity disabled:opacity-50'
const initial = { name: '', host: '', port: '22', username: '', fingerprint: '', remoteDir: '/', authType: 'password', password: '', privateKey: '', passphrase: '', isDefault: true }

export default function SftpProfilesClient() {
  const [profiles, setProfiles] = useState([])
  const [form, setForm] = useState(initial)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [notice, setNotice] = useState('')

  async function load() {
    setLoading(true)
    try {
      const response = await fetch('/api/account/sftp-profiles', { cache: 'no-store' })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Не удалось загрузить профили')
      setProfiles(data.profiles || [])
    } catch (error) {
      setNotice(error.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  function change(key, value) {
    setForm((current) => ({ ...current, [key]: value }))
  }

  async function save(event) {
    event.preventDefault()
    setSaving(true)
    setNotice('')
    try {
      const response = await fetch('/api/account/sftp-profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...form, port: Number(form.port) }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Не удалось сохранить профиль')
      setForm(initial)
      setNotice('Профиль сохранён. Теперь проверь подключение.')
      await load()
    } catch (error) {
      setNotice(error.message)
    } finally {
      setSaving(false)
    }
  }

  async function action(profile, kind) {
    setBusyId(profile.id)
    setNotice('')
    try {
      const response = await fetch(kind === 'delete' ? `/api/account/sftp-profiles?id=${encodeURIComponent(profile.id)}` : kind === 'default' ? '/api/account/sftp-profiles' : '/api/account/sftp-profiles/test', {
        method: kind === 'delete' ? 'DELETE' : kind === 'default' ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        ...(kind === 'delete' ? {} : { body: JSON.stringify({ profileId: profile.id, id: profile.id }) }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(kind === 'test' ? 'Не удалось подключиться. Проверь хост, fingerprint и учётные данные.' : data.error || 'Операция не выполнена')
      setNotice(kind === 'test' ? 'Подключение успешно!' : kind === 'delete' ? 'Профиль удалён.' : 'Профиль выбран по умолчанию.')
      await load()
    } catch (error) {
      setNotice(error.message)
    } finally {
      setBusyId('')
    }
  }

  return (
    <div className="space-y-5">
      <section className="universal-card settings-section">
        <div className="mb-4">
          <h2 className="text-xl font-bold text-white">SFTP-профили</h2>
          <p className="mt-1 text-sm text-gray-400">Добавляй собственные серверы. Пароли и приватные ключи шифруются перед сохранением в базе.</p>
        </div>
        {loading ? <p className="text-sm text-gray-500">Загрузка профилей…</p> : profiles.length ? (
          <div className="space-y-3">
            {profiles.map((profile) => (
              <div key={profile.id} className="rounded-xl border border-gray-800 bg-black/15 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-bold text-white">{profile.name}</h3>
                      {profile.isDefault ? <span className="rounded-full bg-modrinth-green/15 px-2 py-0.5 text-xs font-semibold text-modrinth-green">По умолчанию</span> : null}
                    </div>
                    <p className="mt-1 break-all text-sm text-gray-400">{profile.username}@{profile.host}:{profile.port}</p>
                    <p className="mt-1 text-xs text-gray-600">Папка: {profile.remoteDir} · {profile.authType === 'password' ? 'Пароль' : 'SSH-ключ'}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button className={`${button} border border-gray-700 text-gray-200 hover:border-modrinth-green`} disabled={busyId === profile.id} onClick={() => action(profile, 'test')}>Проверить</button>
                    {!profile.isDefault ? <button className={`${button} border border-gray-700 text-gray-200`} disabled={busyId === profile.id} onClick={() => action(profile, 'default')}>По умолчанию</button> : null}
                    <button className={`${button} border border-red-900/70 text-red-300`} disabled={busyId === profile.id} onClick={() => action(profile, 'delete')}>Удалить</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : <p className="text-sm text-gray-500">Пока нет сохранённых профилей.</p>}
      </section>

      <section className="universal-card settings-section">
        <h2 className="mb-4 text-xl font-bold text-white">Добавить сервер</h2>
        <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm text-gray-300">Название<input className={field} required maxLength={64} value={form.name} onChange={(e) => change('name', e.target.value)} placeholder="Мой сервер" /></label>
          <label className="space-y-1 text-sm text-gray-300">Хост<input className={field} required value={form.host} onChange={(e) => change('host', e.target.value)} placeholder="sftp.example.com" /></label>
          <label className="space-y-1 text-sm text-gray-300">Порт<input className={field} type="number" min="1" max="65535" required value={form.port} onChange={(e) => change('port', e.target.value)} /></label>
          <label className="space-y-1 text-sm text-gray-300">Пользователь<input className={field} required value={form.username} onChange={(e) => change('username', e.target.value)} /></label>
          <label className="space-y-1 text-sm text-gray-300 sm:col-span-2">SHA-256 fingerprint SSH-сервера<input className={field} required value={form.fingerprint} onChange={(e) => change('fingerprint', e.target.value)} placeholder="SHA256:..." /><span className="block text-xs text-gray-500">Fingerprint проверяется при каждом подключении. Не отключай эту проверку.</span></label>
          <label className="space-y-1 text-sm text-gray-300 sm:col-span-2">Удалённая папка<input className={field} required value={form.remoteDir} onChange={(e) => change('remoteDir', e.target.value)} placeholder="/" /></label>
          <label className="space-y-1 text-sm text-gray-300">Тип авторизации<select className={field} value={form.authType} onChange={(e) => change('authType', e.target.value)}><option value="password">Пароль</option><option value="private_key">Приватный SSH-ключ</option></select></label>
          <label className="flex items-center gap-2 self-end pb-2 text-sm text-gray-300"><input type="checkbox" checked={form.isDefault} onChange={(e) => change('isDefault', e.target.checked)} />Сделать профилем по умолчанию</label>
          {form.authType === 'password' ? (
            <label className="space-y-1 text-sm text-gray-300 sm:col-span-2">Пароль<input className={field} type="password" autoComplete="new-password" required value={form.password} onChange={(e) => change('password', e.target.value)} /></label>
          ) : (
            <>
              <label className="space-y-1 text-sm text-gray-300 sm:col-span-2">Приватный ключ (PEM)<textarea className={field} rows={6} required value={form.privateKey} onChange={(e) => change('privateKey', e.target.value)} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" /></label>
              <label className="space-y-1 text-sm text-gray-300 sm:col-span-2">Passphrase (если есть)<input className={field} type="password" autoComplete="new-password" value={form.passphrase} onChange={(e) => change('passphrase', e.target.value)} /></label>
            </>
          )}
          <div className="sm:col-span-2"><button className={`${button} bg-modrinth-green text-black`} disabled={saving}>{saving ? 'Сохранение…' : 'Сохранить профиль'}</button></div>
        </form>
      </section>
      {notice ? <p role="status" className="rounded-xl border border-gray-800 bg-black/20 p-3 text-sm text-gray-300">{notice}</p> : null}
    </div>
  )
}
