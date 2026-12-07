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
    `)
  }

  await schemaReady
}

export function getAuthPool() {
  return getPostgresPool()
}
