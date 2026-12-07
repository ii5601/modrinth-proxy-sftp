import { Client } from 'ssh2'
import { Zip, ZipPassThrough } from 'fflate'
import { PassThrough, Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { getSessionUser, isSameOrigin } from '@/lib/auth'
import { getOwnedSftpProfile } from '@/lib/sftpProfiles'
import { MODRINTH_CDN_HOST, MODRINTH_USER_AGENT } from '@/lib/modrinth'
import { countDownload } from '@/lib/downloadCounter'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_FILES = 100
const MAX_TOTAL_BYTES = 300 * 1024 * 1024
const DEADLINE_MS = 5 * 60 * 1000
const RATE_LIMIT = { limit: 3, windowMs: 60_000 }

function safeName(value, fallback = 'download') {
  const name = String(value || fallback).split(/[\\/]/).pop()
    .replace(/[<>:"|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 160)
  return name || fallback
}

function normalizeUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== MODRINTH_CDN_HOST || url.username || url.password) return null
    if (url.port && url.port !== '443') return null
    return `https://${MODRINTH_CDN_HOST}${url.pathname}`
  } catch {
    return null
  }
}

function connectSftp(profile) {
  const { secret } = profile
  const fingerprint = String(profile.fingerprint || '').replace(/^SHA256:/i, '').replace(/=+$/, '')
  if (!profile.host || !profile.username || !fingerprint || !secret) throw new Error('sftp_profile_invalid')

  const client = new Client()
  const config = {
    host: profile.host,
    port: Number(profile.port || 22),
    username: profile.username,
    readyTimeout: 15_000,
    keepaliveInterval: 10_000,
    hostHash: 'sha256',
    hostVerifier: (hash) => String(hash).replace(/=+$/, '') === fingerprint,
  }

  if (profile.authType === 'private_key' && typeof secret.privateKey === 'string') {
    config.privateKey = Buffer.from(secret.privateKey, 'utf8')
    if (secret.passphrase) config.passphrase = secret.passphrase
  } else if (profile.authType === 'password' && typeof secret.password === 'string') {
    config.password = secret.password
  } else {
    throw new Error('sftp_profile_auth_invalid')
  }

  return new Promise((resolve, reject) => {
    const onError = (error) => {
      client.removeListener('ready', onReady)
      reject(error)
    }
    const onReady = () => {
      client.removeListener('error', onError)
      client.sftp((error, sftp) => error ? reject(error) : resolve({ client, sftp }))
    }
    client.once('error', onError)
    client.once('ready', onReady)
    client.connect(config)
  })
}

function mkdir(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (error) => {
      if (error && !/exist/i.test(error.message || '')) return reject(error)
      resolve()
    })
  })
}

async function mkdirp(sftp, remotePath) {
  let current = '/'
  for (const part of remotePath.split('/').filter(Boolean)) {
    current = path.posix.join(current, part)
    await mkdir(sftp, current)
  }
}

function openRemoteFile(sftp, remotePath) {
  return sftp.createWriteStream(remotePath, { flags: 'w', mode: 0o600 })
}

async function fetchFile(file, signal) {
  const response = await fetch(file.url, {
    headers: { 'User-Agent': MODRINTH_USER_AGENT },
    redirect: 'error',
    cache: 'no-store',
    signal,
  })
  if (!response.ok || !response.body) throw new Error('modrinth_fetch_failed')
  return response
}

async function uploadSingle(sftp, file, signal) {
  const response = await fetchFile(file, signal)
  const remote = openRemoteFile(sftp, file.filename)
  let total = 0
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      total += chunk.length
      if (total > MAX_TOTAL_BYTES) callback(new Error('files_too_large'))
      else callback(null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(response.body), limiter, remote, { signal })
  return total
}

async function uploadZip(sftp, files, remotePath, signal) {
  const output = new PassThrough({ highWaterMark: 1024 * 1024 })
  const remote = openRemoteFile(sftp, remotePath)
  const completion = pipeline(output, remote, { signal })
  let pendingDrain = null
  let zipError = null
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      zipError = error
      output.destroy(error)
      return
    }
    if (final) output.end(chunk)
    else if (!output.write(chunk)) {
      pendingDrain = new Promise((resolve, reject) => {
        output.once('drain', resolve)
        output.once('error', reject)
      })
    }
  })

  try {
    const names = new Set()
    let total = 0
    for (const file of files) {
      if (signal.aborted) throw new Error('transfer_timeout')
      const response = await fetchFile(file, signal)
      const declared = Number(response.headers.get('content-length') || 0)
      if (declared && total + declared > MAX_TOTAL_BYTES) throw new Error('files_too_large')
      const base = safeName(file.filename)
      let name = base
      let index = 2
      while (names.has(name.toLowerCase())) {
        const dot = base.lastIndexOf('.')
        name = dot > 0 ? `${base.slice(0, dot)} (${index})${base.slice(dot)}` : `${base} (${index})`
        index += 1
      }
      names.add(name.toLowerCase())
      const entry = new ZipPassThrough(name)
      zip.add(entry)
      const reader = response.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_TOTAL_BYTES) {
          await reader.cancel().catch(() => {})
          throw new Error('files_too_large')
        }
        entry.push(value)
        if (pendingDrain) {
          await pendingDrain
          pendingDrain = null
        }
      }
      entry.push(new Uint8Array(0), true)
      if (pendingDrain) {
        await pendingDrain
        pendingDrain = null
      }
    }
    zip.end()
    await completion
    if (zipError) throw zipError
    return total
  } catch (error) {
    output.destroy(error)
    remote.destroy(error)
    await completion.catch(() => {})
    throw error
  }
}

export async function POST(request) {
  if (!isSameOrigin(request)) return Response.json({ error: 'forbidden' }, { status: 403 })
  const user = await getSessionUser()
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 })

  const ip = getClientIp(request)
  if (!checkRateLimit(`sftp-transfer:${user.id}:${ip}`, RATE_LIMIT).ok) {
    return Response.json({ error: 'rate_limit' }, { status: 429, headers: { 'Retry-After': '60' } })
  }

  const body = await request.json().catch(() => null)
  if (!Array.isArray(body?.files) || body.files.length < 1 || body.files.length > MAX_FILES) {
    return Response.json({ error: 'invalid_files' }, { status: 400 })
  }

  const files = []
  const seen = new Set()
  for (const item of body.files) {
    const url = typeof item?.url === 'string' ? normalizeUrl(item.url) : null
    if (!url || typeof item?.filename !== 'string') return Response.json({ error: 'invalid_file' }, { status: 400 })
    if (seen.has(url)) continue
    seen.add(url)
    files.push({ url, filename: safeName(item.filename, 'file') })
  }
  if (!files.length) return Response.json({ error: 'empty_files' }, { status: 400 })

  const profileId = typeof body.profileId === 'string' ? body.profileId : ''
  if (!/^[0-9a-f-]{36}$/i.test(profileId)) return Response.json({ error: 'profile_required' }, { status: 400 })

  const abort = AbortSignal.timeout(DEADLINE_MS)
  let connection
  try {
    const profile = await getOwnedSftpProfile(user.id, profileId)
    if (!profile) return Response.json({ error: 'profile_not_found' }, { status: 404 })
    connection = await connectSftp(profile)
    const root = path.posix.normalize(profile.remoteDir || '/')
    if (!root.startsWith('/')) return Response.json({ error: 'invalid_remote_directory' }, { status: 500 })
    const userDirectory = path.posix.join(root, `user-${Number(user.id)}`)
    await mkdirp(connection.sftp, userDirectory)

    let bytes = 0
    let remoteFile
    if (files.length === 1) {
      remoteFile = path.posix.join(userDirectory, files[0].filename)
      bytes = await uploadSingle(connection.sftp, { ...files[0], filename: remoteFile }, abort)
    } else {
      remoteFile = path.posix.join(userDirectory, safeName(body.zipName || 'modrinth-download.zip', 'modrinth-download.zip'))
      bytes = await uploadZip(connection.sftp, files, remoteFile, abort)
    }

    for (const file of files) countDownload(file.url, ip)
    return Response.json({ ok: true, files: files.length, bytes, remoteFile })
  } catch (error) {
    const known = ['sftp_profile_invalid', 'sftp_profile_auth_invalid', 'modrinth_fetch_failed', 'files_too_large', 'transfer_timeout']
    const message = known.includes(error?.message) ? error.message : 'sftp_transfer_failed'
    const status = message === 'files_too_large' ? 413 : message.startsWith('sftp_profile') ? 400 : 502
    return Response.json({ error: message }, { status })
  } finally {
    connection?.client.end()
  }
}
