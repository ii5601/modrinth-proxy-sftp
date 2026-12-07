import { getDb } from './db'
import { ensureAuthSchema, getAuthPool } from './authDb'
import { stampTime, versionsStamp } from './modrinth'

export async function noteProjectStamp(projectId, stamp) {
  if (typeof projectId !== 'string' || !projectId || !stamp) return
  try {
    const db = getDb()
    const row = db.prepare('SELECT stamp FROM project_stamps WHERE project_id = ?').get(projectId)
    if (row?.stamp === stamp || stampTime(row?.stamp) > stampTime(stamp)) return
    db.prepare(
      `INSERT INTO project_stamps (project_id, stamp) VALUES (?, ?)
       ON CONFLICT(project_id) DO UPDATE SET stamp = excluded.stamp`,
    ).run(projectId, stamp)
    const userIds = db.prepare(
      'SELECT user_id FROM favorites WHERE project_id = ? UNION SELECT user_id FROM installs WHERE project_id = ?',
    ).all(projectId, projectId).map((row) => row.user_id)
    if (userIds.length) {
      await ensureAuthSchema()
      await getAuthPool().query(
        `UPDATE users SET telegram_checked_at = 0 WHERE id = ANY($1::bigint[])
         AND ((telegram_id IS NOT NULL AND telegram_notify = 1) OR (discord_id IS NOT NULL AND discord_notify = 1))
         AND telegram_checked_at <> 0`, [userIds],
      )
    }
  } catch {}
}

export function knownProjectStamp(projectId) {
  if (typeof projectId !== 'string' || !projectId) return ''
  try {
    return getDb().prepare('SELECT stamp FROM project_stamps WHERE project_id = ?').get(projectId)?.stamp || ''
  } catch {
    return ''
  }
}

export async function noteNewVersion(projectId, version) {
  const published = Date.parse(version?.date_published || '') || 0
  if (!published) return
  const known = knownProjectStamp(projectId)
  if (stampTime(known) >= published) return
  const count = (Number(String(known).split('.')[0]) || 0) + 1
  await noteProjectStamp(projectId, `${count}.${published}`)
}

export async function noteProjects(projects) {
  for (const project of projects) {
    if (project?.id) await noteProjectStamp(project.id, versionsStamp(project))
  }
}

export function unsentUpdates(db, userId, updates) {
  const rows = db.prepare('SELECT project_id, variant, version_id FROM update_notifications WHERE user_id = ?').all(userId)
  const sent = new Map(rows.map((row) => [`${row.project_id}:${row.variant}`, row.version_id]))
  const sentVersions = new Set(rows.map((row) => `${row.project_id}:${row.version_id}`))
  return updates.filter(
    (item) =>
      sent.get(`${item.project_id}:${item.variant}`) !== item.version_id &&
      !sentVersions.has(`${item.project_id}:${item.version_id}`),
  )
}

export async function queueUserIfUnsent(userId, updates) {
  if (!updates.length) return
  try {
    const db = getDb()
    await ensureAuthSchema()
    const { rows: [user] } = await getAuthPool().query(
      'SELECT telegram_id, telegram_notify, discord_id, discord_notify, telegram_checked_at FROM users WHERE id = $1', [userId],
    )
    const watching = (user?.telegram_id && user.telegram_notify) || (user?.discord_id && user.discord_notify)
    if (!watching || user.telegram_checked_at === 0) return
    if (unsentUpdates(db, userId, updates).length > 0) {
      await getAuthPool().query('UPDATE users SET telegram_checked_at = 0 WHERE id = $1', [userId])
    }
  } catch {}
}
