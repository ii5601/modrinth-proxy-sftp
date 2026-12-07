import { Pool } from 'pg'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

let pool
let schemaReady

function getPool() {
  if (!process.env.DATABASE_URL) throw new Error('database_not_configured')
  if (!pool) pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: true } : undefined,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  })
  return pool
}

function encryptionKey() {
  const value = process.env.SFTP_ENCRYPTION_KEY
  if (!value) throw new Error('sftp_encryption_key_missing')
  const key = Buffer.from(value, 'base64')
  if (key.length !== 32) throw new Error('sftp_encryption_key_invalid')
  return key
}

function encrypt(value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.')
}

export function decryptSftpSecret(value) {
  const [iv, tag, data] = String(value).split('.')
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'))
}

export async function ensureSftpSchema() {
  if (!schemaReady) {
    schemaReady = getPool().query(`
      CREATE TABLE IF NOT EXISTS sftp_profiles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id BIGINT NOT NULL,
        name VARCHAR(64) NOT NULL,
        host VARCHAR(253) NOT NULL,
        port INTEGER NOT NULL DEFAULT 22 CHECK (port BETWEEN 1 AND 65535),
        username VARCHAR(128) NOT NULL,
        auth_type VARCHAR(16) NOT NULL CHECK (auth_type IN ('password','private_key')),
        encrypted_secret TEXT NOT NULL,
        fingerprint VARCHAR(128) NOT NULL,
        remote_dir TEXT NOT NULL DEFAULT '/',
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS sftp_profiles_user_idx ON sftp_profiles(user_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS sftp_profiles_one_default_idx ON sftp_profiles(user_id) WHERE is_default = TRUE;
    `)
  }
  await schemaReady
}

export function getSftpPool() {
  return getPool()
}

export function encryptSftpSecret(value) {
  return encrypt(value)
}

export function publicSftpProfile(row) {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    username: row.username,
    authType: row.auth_type,
    fingerprint: row.fingerprint,
    remoteDir: row.remote_dir,
    isDefault: row.is_default,
    createdAt: row.created_at,
    hasSecret: Boolean(row.encrypted_secret),
  }
}


export async function getOwnedSftpProfile(userId, profileId) {
  await ensureSftpSchema()
  const { rows } = await getPool().query(
    'SELECT * FROM sftp_profiles WHERE user_id = $1 AND id = $2 LIMIT 1',
    [userId, profileId],
  )
  const row = rows[0]
  if (!row) return null
  return { ...publicSftpProfile(row), secret: decryptSftpSecret(row.encrypted_secret) }
}
