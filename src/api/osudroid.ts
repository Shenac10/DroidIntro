export interface DroidProfile {
  UserId: number
  Username: string
  GlobalRank: number
  CountryRank: number
  OverallScore: number
  OverallPP: number
  OverallPlaycount: number
  OverallAccuracy: number
  Registered: string
  LastLogin: string
  Region: string
  Supporter: number
  CoreDeveloper: number
  Developer: number
  Contributor: number
  BannerHash: string | null
  Top50Plays: DroidPlay[]
}

export interface DroidPlay {
  ScoreId: number
  Filename: string
  MapHash: string
  Mods: {
    acronym: string
    settings?: {
      rateMultiplier?: number
    }
  }[]
  MapScore: number
  MapCombo: number
  MapRank: string
  MapAccuracy: number
  MapPP: number
  PlayedDate: string
}

export interface OsuDroidScore {
  id: number
  uid: number
  username: string
  filename: string
  score: number
  combo: number | null
  mark: string
  mode: number
  mods: unknown | null
  accuracy: number
  perfect: number | null
  geki: number | null
  good: number | null
  katu: number | null
  bad: number | null
  miss: number | null
  sliderHeadHit: number | null
  sliderTickHit: number | null
  sliderRepeatHit: number | null
  sliderEndHit: number | null
  date: number
  hash: string
  pp: number
  ppMultiplier: number
}

export interface ScoreSearchOptions {
  uid?: number
  username?: string
  hash?: string
  order?: 'sid' | 'date' | 'score' | 'pp'
  page?: number
}

const API = 'https://new.osudroid.moe/api2/frontend'

/**
 * A score-search page is "full" at 50 scores or more (the server answers with up to 100).
 * Anything shorter is the last page. Using a floor instead of an exact size keeps paging
 * working whichever page size the server uses.
 */
export const SCORE_PAGE_FLOOR = 50

export function scorePageHasMore(page: readonly unknown[]): boolean {
  return page.length >= SCORE_PAGE_FLOOR
}

export function normalizeScoreAccuracy(score: Pick<OsuDroidScore, 'accuracy' | 'perfect' | 'good' | 'bad' | 'miss'>): number {
  // score-search already returns the server-calculated accuracy. Prefer it:
  // rebuilding it from judgements alone loses slider-head/tick/repeat/end data.
  const raw = score.accuracy == null ? Number.NaN : Number(score.accuracy)
  if (Number.isFinite(raw) && raw > 0) {
    return raw <= 1 ? raw * 100 : raw
  }

  // Defensive fallback for older/incomplete API responses only.
  const n300 = Number(score.perfect) || 0
  const n100 = Number(score.good) || 0
  const n50 = Number(score.bad) || 0
  const nMiss = Number(score.miss) || 0
  const totalHits = n300 + n100 + n50 + nMiss
  if (totalHits <= 0) return 0
  return ((n300 * 300 + n100 * 100 + n50 * 50) / (totalHits * 300)) * 100
}


/** Coerces API values (numbers, numeric strings, null) into a finite number. */
function toNumber(value: unknown, fallback = 0): number {
  if (value == null || value === '') return fallback
  const n = typeof value === 'string' ? Number(value.replace(/,/g, '').trim()) : Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** Mods can arrive as an array, an object or a JSON string. Always return the parsed shape. */
export function parseMods(raw: unknown): unknown {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return JSON.parse(trimmed) as unknown
      } catch {
        return raw
      }
    }
  }
  return raw
}

/** Accepts both 0..1 fractions and 0..100 percentages. */
export function toPercent(value: unknown): number {
  const n = toNumber(value, Number.NaN)
  if (!Number.isFinite(n)) return Number.NaN
  return n <= 1 ? n * 100 : n
}

function normalizeEpochMs(value: unknown): number {
  const n = toNumber(value, 0)
  if (n <= 0) return 0
  // Values below 1e11 are Unix seconds, anything above is already milliseconds.
  return n < 1e11 ? n * 1000 : n
}

function readScoreNumber(raw: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = raw[key]
    if (value == null || value === '') continue
    const parsed = toNumber(value, Number.NaN)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function normalizeScore(item: OsuDroidScore): OsuDroidScore {
  const raw = item as unknown as Record<string, unknown>
  const accuracyRaw = readScoreNumber(raw, ['accuracy', 'acc'])
  const perfect = readScoreNumber(raw, ['perfect', 'count300', 'count_300', 'n300'])
  const good = readScoreNumber(raw, ['good', 'count100', 'count_100', 'n100'])
  const bad = readScoreNumber(raw, ['bad', 'count50', 'count_50', 'n50'])
  const miss = readScoreNumber(raw, ['miss', 'countMiss', 'count_miss', 'nmiss'])
  const accuracy = accuracyRaw == null
    ? normalizeScoreAccuracy({
        accuracy: Number.NaN,
        perfect: perfect ?? 0,
        good: good ?? 0,
        bad: bad ?? 0,
        miss: miss ?? 0,
      })
    : accuracyRaw <= 1 ? accuracyRaw * 100 : accuracyRaw
  return {
    ...item,
    id: toNumber(raw.id ?? raw.scoreId),
    uid: toNumber(raw.uid ?? raw.user_id),
    username: String(raw.username ?? raw.user ?? ''),
    filename: String(raw.filename ?? raw.beatmap_filename ?? ''),
    score: readScoreNumber(raw, ['score', 'totalScore']) ?? 0,
    combo: readScoreNumber(raw, ['combo', 'maxCombo', 'max_combo']),
    mark: String(raw.mark ?? raw.rank ?? '').toUpperCase(),
    mods: parseMods(raw.mods ?? raw.mod),
    accuracy,
    perfect,
    geki: readScoreNumber(raw, ['geki', 'countGeki', 'count_geki']),
    good,
    katu: readScoreNumber(raw, ['katu', 'countKatu', 'count_katu']),
    bad,
    miss,
    sliderHeadHit: readScoreNumber(raw, ['sliderHeadHit', 'sliderHeadHits', 'slider_head_hit', 'slider_head_hits', 'sliderHead', 'slider_head']),
    sliderTickHit: readScoreNumber(raw, ['sliderTickHit', 'sliderTickHits', 'slider_tick_hit', 'slider_tick_hits', 'sliderTick', 'slider_tick']),
    sliderRepeatHit: readScoreNumber(raw, ['sliderRepeatHit', 'sliderRepeatHits', 'slider_repeat_hit', 'slider_repeat_hits', 'sliderRepeat', 'slider_repeat']),
    sliderEndHit: readScoreNumber(raw, ['sliderEndHit', 'sliderEndHits', 'slider_end_hit', 'slider_end_hits', 'sliderEnd', 'slider_end']),
    date: normalizeEpochMs(raw.date ?? raw.playedAt ?? raw.played_at),
    hash: String(raw.hash ?? raw.md5 ?? ''),
    pp: readScoreNumber(raw, ['pp', 'performance']) ?? 0,
    ppMultiplier: readScoreNumber(raw, ['ppMultiplier', 'pp_multiplier']) ?? 1,
  }
}

function normalizeProfile(raw: DroidProfile): DroidProfile {
  const plays = Array.isArray(raw.Top50Plays) ? raw.Top50Plays : []
  return {
    ...raw,
    GlobalRank: toNumber(raw.GlobalRank),
    CountryRank: toNumber(raw.CountryRank),
    OverallScore: toNumber(raw.OverallScore),
    OverallPP: toNumber(raw.OverallPP),
    OverallPlaycount: toNumber(raw.OverallPlaycount),
    // Stored as given; always read it through toPercent().
    OverallAccuracy: toNumber(raw.OverallAccuracy, Number.NaN),
    Top50Plays: plays.map((play) => ({
      ...play,
      Mods: Array.isArray(parseMods(play.Mods)) ? (parseMods(play.Mods) as DroidPlay['Mods']) : [],
      MapScore: toNumber(play.MapScore),
      MapCombo: toNumber(play.MapCombo),
      MapPP: toNumber(play.MapPP),
      MapAccuracy: toNumber(play.MapAccuracy),
      MapRank: String(play.MapRank ?? '').toUpperCase(),
    })),
  }
}

export interface ProfileInsights {
  topPlayPP: number | null
  avgTop50PP: number | null
  avgTop50Accuracy: number | null
  ssCount: number
  sCount: number
  topPlayCount: number
  favoriteMods: string | null
  favoriteModsCount: number
  playsPerDay: number | null
  avgScorePerPlay: number | null
  accountAgeDays: number | null
  daysSinceLogin: number | null
}

function playModLabel(play: DroidPlay): string {
  const names = (play.Mods ?? [])
    .map((mod) => (typeof mod?.acronym === 'string' ? mod.acronym.toUpperCase() : ''))
    .filter(Boolean)
  return names.length > 0 ? names.join('') : 'NM'
}

/** Derives stats that are actually informative from data the API already returns. */
export function getProfileInsights(profile: DroidProfile): ProfileInsights {
  const plays = profile.Top50Plays ?? []
  const withPP = plays.filter((play) => play.MapPP > 0)
  const topPlayPP = withPP.length > 0 ? Math.max(...withPP.map((play) => play.MapPP)) : null
  const avgTop50PP = withPP.length > 0
    ? withPP.reduce((sum, play) => sum + play.MapPP, 0) / withPP.length
    : null

  const accuracies = plays.map((play) => toPercent(play.MapAccuracy)).filter((value) => Number.isFinite(value) && value > 0)
  const avgTop50Accuracy = accuracies.length > 0
    ? accuracies.reduce((sum, value) => sum + value, 0) / accuracies.length
    : null

  const ssCount = plays.filter((play) => /^(X|XH|SS|SSH)$/.test(play.MapRank)).length
  const sCount = plays.filter((play) => /^(S|SH)$/.test(play.MapRank)).length

  const modCounts = new Map<string, number>()
  plays.forEach((play) => {
    const label = playModLabel(play)
    modCounts.set(label, (modCounts.get(label) ?? 0) + 1)
  })
  const favorite = Array.from(modCounts.entries()).sort((a, b) => b[1] - a[1])[0]

  const registered = Date.parse(profile.Registered)
  const lastLogin = Date.parse(profile.LastLogin)
  const dayMs = 86_400_000
  const accountAgeDays = Number.isFinite(registered) ? Math.max(1, (Date.now() - registered) / dayMs) : null
  const daysSinceLogin = Number.isFinite(lastLogin) ? Math.max(0, (Date.now() - lastLogin) / dayMs) : null

  return {
    topPlayPP,
    avgTop50PP,
    avgTop50Accuracy,
    ssCount,
    sCount,
    topPlayCount: plays.length,
    favoriteMods: favorite ? favorite[0] : null,
    favoriteModsCount: favorite ? favorite[1] : 0,
    playsPerDay: accountAgeDays && profile.OverallPlaycount > 0 ? profile.OverallPlaycount / accountAgeDays : null,
    avgScorePerPlay: profile.OverallPlaycount > 0 ? profile.OverallScore / profile.OverallPlaycount : null,
    accountAgeDays,
    daysSinceLogin,
  }
}

async function fetchProfileByUid(uid: string): Promise<DroidProfile> {
  const response = await fetch(`${API}/profile-uid/${encodeURIComponent(uid)}`)
  if (response.status === 404) {
    throw new Error('Player not found.')
  }
  if (!response.ok) {
    throw new Error(`API error: ${response.status}`)
  }
  return normalizeProfile((await response.json()) as DroidProfile)
}

async function fetchProfileByUsername(username: string): Promise<DroidProfile> {
  const response = await fetch(`${API}/profile-username/${encodeURIComponent(username)}`)
  if (response.status === 404) {
    throw new Error('Player not found.')
  }
  if (!response.ok) {
    throw new Error(`API error: ${response.status}`)
  }
  return normalizeProfile((await response.json()) as DroidProfile)
}

export async function getProfile(query: string): Promise<DroidProfile> {
  const value = query.trim()
  if (!value) {
    throw new Error('Enter a UID or username.')
  }
  if (/^\d+$/.test(value)) {
    return fetchProfileByUid(value)
  }
  const byName = await fetchProfileByUsername(value)
  try {
    // The uid endpoint is the one that includes the full Top50Plays payload.
    return await fetchProfileByUid(String(byName.UserId))
  } catch {
    return byName
  }
}

export async function getScores(options: ScoreSearchOptions): Promise<OsuDroidScore[]> {
  if (
    options.uid === undefined &&
    !options.username?.trim() &&
    !options.hash?.trim()
  ) {
    throw new Error('Debes indicar un UID, nombre de jugador o hash.')
  }

  const params = new URLSearchParams()
  if (options.uid !== undefined) {
    params.set('uid', String(options.uid))
  }
  if (options.username?.trim()) {
    params.set('username', options.username.trim())
  }
  if (options.hash?.trim()) {
    params.set('hash', options.hash.trim())
  }

  params.set('order', options.order ?? 'date')
  params.set('page', String(options.page ?? 0))

  const response = await fetch(`${API}/score-search?${params.toString()}`)
  if (!response.ok) {
    throw new Error(`API error: ${response.status}`)
  }

  const scores = (await response.json()) as OsuDroidScore[]
  if (!Array.isArray(scores)) {
    throw new Error('La API devolvió una lista de puntuaciones inválida.')
  }

  return scores.map(normalizeScore)
}

// ─── Mods de una puntuación ────────────────────────────
// score-search NO devuelve los mods (llegan null), así que se recuperan del leaderboard del
// juego buscando el ScoreId exacto. (Mismo enfoque que DroidCard.)

const GAME_API = 'https://new.osudroid.moe/api2/game'

export interface OsuDroidMod {
  acronym: string
  settings?: { rateMultiplier?: number; [key: string]: unknown }
}

interface LeaderboardPlay {
  ScoreId: number
  Mods?: OsuDroidMod[] | null
}

interface BeatmapLeaderboard {
  Top50Plays?: LeaderboardPlay[]
  PersonalBest?: LeaderboardPlay | null
}

/** Returns the exact mods of a score, or null when the leaderboard does not contain it. */
export async function getModsForScore(
  hash: string,
  scoreId: number,
  uid?: number,
): Promise<OsuDroidMod[] | null> {
  if (!/^[a-f\d]{32}$/i.test(hash) || !Number.isSafeInteger(scoreId) || scoreId <= 0) return null

  const params = new URLSearchParams({ hash })
  if (uid !== undefined && Number.isSafeInteger(uid) && uid > 0) params.set('uid', String(uid))

  const response = await fetch(`${GAME_API}/leaderboard/?${params.toString()}`)
  if (!response.ok) return null

  const board = (await response.json()) as BeatmapLeaderboard
  const plays = board.Top50Plays ?? []
  const match =
    plays.find((play) => Number(play.ScoreId) === scoreId) ??
    (Number(board.PersonalBest?.ScoreId) === scoreId ? board.PersonalBest : null)

  return match && Array.isArray(match.Mods) ? match.Mods : null
}
