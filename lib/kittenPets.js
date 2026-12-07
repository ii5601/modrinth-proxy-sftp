import { ensureAuthSchema, getAuthPool } from './authDb'
import { readIdList } from './idListFile'
import { notePlay } from './playWatch'
import { KITTEN_GOALS, PIXEL_BADGE_STAGES, kittenLevel, resolvePixelBadge } from './kittenLevels'

const MAX_PETS = 50000000
const MAX_STEP = 5
const PETS_PER_SECOND = 5
const BURST = 25
const IDLE_FORGET_MS = 10 * 60 * 1000

const allowances = (globalThis.__kittenAllowances ??= new Map())

function forgetIdle(now) {
  if (allowances.size < 1000) return
  for (const [userId, entry] of allowances) {
    if (now - entry.at > IDLE_FORGET_MS) allowances.delete(userId)
  }
}

function takeAllowance(userId, wanted) {
  const now = Date.now()
  forgetIdle(now)
  const entry = allowances.get(userId) ?? { tokens: BURST, at: now }
  entry.tokens = Math.min(BURST, entry.tokens + ((now - entry.at) / 1000) * PETS_PER_SECOND)
  entry.at = now
  const granted = Math.min(wanted, Math.floor(entry.tokens))
  entry.tokens -= granted
  allowances.set(userId, entry)
  return granted
}

export function isGrumpyKitten(userId) {
  return readIdList('grumpy-kittens.json').has(Number(userId))
}

export async function readKittenPets(userId) {
  if (isGrumpyKitten(userId)) return 0
  await ensureAuthSchema()
  const { rows: [row] } = await getAuthPool().query('SELECT kitten_pets FROM users WHERE id = $1', [userId])
  return Number(row?.kitten_pets) || 0
}

export function pixelBadgeOf(user) {
  if (!user?.id || isGrumpyKitten(user.id)) return null
  return resolvePixelBadge(user.pixel_badge ?? null, user.kitten_pets)
}

export async function readPixelBadge(userId) {
  await ensureAuthSchema()
  const { rows: [row] } = await getAuthPool().query('SELECT id, kitten_pets, pixel_badge FROM users WHERE id = $1', [userId])
  return { choice: row?.pixel_badge ?? null, level: pixelBadgeOf(row) }
}

export async function setPixelBadge(userId, choice) {
  if (isGrumpyKitten(userId)) return false
  const valid =
    choice === null ||
    choice === 0 ||
    (Number.isInteger(choice) && PIXEL_BADGE_STAGES.includes(choice) && choice <= kittenLevel(await readKittenPets(userId)))
  if (!valid) return false
  await ensureAuthSchema()
  await getAuthPool().query('UPDATE users SET pixel_badge = $1 WHERE id = $2', [choice, userId])
  return true
}

const RARITY_TTL_MS = 10 * 60 * 1000
const rarityCache = (globalThis.__kittenRarity ??= { at: 0, value: null })

async function readRarityBase() {
  const now = Date.now()
  if (rarityCache.value?.byUser && now - rarityCache.at < RARITY_TTL_MS) return rarityCache.value
  await ensureAuthSchema()
  const { rows: allRows } = await getAuthPool().query('SELECT id, kitten_pets AS pets FROM users WHERE kitten_pets > 0')
  const rows = allRows.filter((row) => !isGrumpyKitten(row.id))
  const pets = rows.map((row) => Number(row.pets)).sort((a, b) => a - b)
  let below = 0
  const owners = KITTEN_GOALS.map((goal) => {
    while (below < pets.length && pets[below] < goal) below += 1
    return pets.length - below
  })
  rarityCache.value = { players: pets.length, owners, byUser: new Map(rows.map((row) => [Number(row.id), Number(row.pets)])) }
  rarityCache.at = now
  return rarityCache.value
}

export async function readKittenRarityShares(userId, pets) {
  const { players, owners } = await readKittenRarity(userId, pets)
  if (!players) return null
  return owners.map((count) => (count ? Math.max(0.01, Math.round((count / players) * 10000) / 100) : 0))
}

export async function readKittenRarity(userId, pets) {
  const base = await readRarityBase()
  const cached = base.byUser.get(Number(userId)) || 0
  const fresh = isGrumpyKitten(userId) ? 0 : Math.max(0, Number(pets) || 0)
  return {
    players: base.players - (cached > 0 ? 1 : 0) + (fresh > 0 ? 1 : 0),
    owners: base.owners.map((count, index) => {
      const goal = KITTEN_GOALS[index]
      return count - (cached >= goal ? 1 : 0) + (fresh >= goal ? 1 : 0)
    }),
  }
}

export async function addKittenPets(userId, step) {
  if (isGrumpyKitten(userId)) return 0
  const wanted = Math.max(0, Math.min(MAX_STEP, Math.floor(Number(step) || 0)))
  const amount = wanted ? takeAllowance(userId, wanted) : 0
  if (!amount) return readKittenPets(userId)
  await ensureAuthSchema()
  await getAuthPool().query('UPDATE users SET kitten_pets = LEAST($1, kitten_pets + $2) WHERE id = $3', [MAX_PETS, amount, userId])
  notePlay(userId, 'pets', amount)
  return readKittenPets(userId)
}
