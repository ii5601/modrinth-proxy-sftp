import { Pool } from 'pg'

let pool

export function getPostgresPool() {
  if (!process.env.DATABASE_URL) throw new Error('database_not_configured')

  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: true } : undefined,
      max: 5,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
    })
  }

  return pool
}
