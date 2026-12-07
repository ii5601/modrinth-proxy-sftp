import { getPostgresPool } from './postgres'

let schemaReady

export async function ensureAuthSchema() {
  if (!schemaReady) {
    schemaReady = getPostgresPool().query(`
      CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        username VARCHAR(24) NOT NULL,
        username_lower VARCHAR(24) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        github_id BIGINT UNIQUE,
        telegram_id BIGINT UNIQUE,
        telegram_notify SMALLINT NOT NULL DEFAULT 1,
        telegram_checked_at BIGINT NOT NULL DEFAULT 0,
        locale TEXT,
        discord_id TEXT UNIQUE,
        discord_notify SMALLINT NOT NULL DEFAULT 0,
        skip_download_updates SMALLINT NOT NULL DEFAULT 0,
        record_history SMALLINT NOT NULL DEFAULT 1,
        game_loader TEXT,
        game_version TEXT,
        hide_news_badge SMALLINT NOT NULL DEFAULT 0,
        server_core TEXT,
        server_version TEXT,
        hide_festive SMALLINT NOT NULL DEFAULT 0,
        mc_uuid TEXT,
        mc_name TEXT,
        mc_avatar_at BIGINT NOT NULL DEFAULT 0,
        own_server SMALLINT,
        ghosts_caught BIGINT NOT NULL DEFAULT 0,
        ornaments_caught BIGINT NOT NULL DEFAULT 0,
        cookies_eaten BIGINT NOT NULL DEFAULT 0,
        diamonds_caught BIGINT NOT NULL DEFAULT 0,
        timezone TEXT,
        quiet_nights SMALLINT NOT NULL DEFAULT 0,
        quiet_from INTEGER NOT NULL DEFAULT 1380,
        quiet_to INTEGER NOT NULL DEFAULT 360,
        kitten_pets BIGINT NOT NULL DEFAULT 0,
        kitten_calm SMALLINT NOT NULL DEFAULT 0,
        pixel_badge SMALLINT,
        update_channels TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash CHAR(64) PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

      CREATE TABLE IF NOT EXISTS auth_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS captcha_used (
        challenge_id TEXT PRIMARY KEY,
        expires_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS captcha_used_expiry_idx ON captcha_used(expires_at);

      CREATE TABLE IF NOT EXISTS signup_log (
        id BIGSERIAL PRIMARY KEY,
        ip_key TEXT NOT NULL,
        subnet_key TEXT NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS signup_log_ip_idx ON signup_log(ip_key, created_at);
      CREATE INDEX IF NOT EXISTS signup_log_subnet_idx ON signup_log(subnet_key, created_at);

      CREATE TABLE IF NOT EXISTS auth_login_failures (
        ip_key TEXT PRIMARY KEY,
        failure_count INTEGER NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_name_failures (
        name_key TEXT PRIMARY KEY,
        failure_count INTEGER NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `).catch((error) => {
      schemaReady = null
      throw error
    })
  }

  await schemaReady
}

export function getAuthPool() {
  return getPostgresPool()
}

export async function getAuthMeta(key) {
  const result = await getAuthPool().query('SELECT value FROM auth_meta WHERE key = $1', [key])
  return result.rows[0]?.value ?? null
}

export async function setAuthMeta(key, value) {
  await getAuthPool().query(
    'INSERT INTO auth_meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value',
    [key, String(value)],
  )
}

export async function getOrCreateAuthMeta(key, createValue) {
  const value = String(createValue())
  await getAuthPool().query(
    'INSERT INTO auth_meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO NOTHING',
    [key, value],
  )
  return getAuthMeta(key)
}
