/**
 * CLIENT STATS SERVICE — uptime & insiden per window jam
 *
 * Untuk GET /api/clients/stats?hours=24 (kontrak: docs/handoff/kiosk-data-api.md
 * di repo omni-invest-dashboard, §2.2).
 *
 * Rumus uptime (dari handoff):
 *   total detik online semua client AKTIF ÷ (detik window × jumlah client aktif)
 *   — periode "inactive" dikeluarkan dari pembilang maupun penyebut.
 *   Status awal window direkonstruksi dari event; client tanpa event dianggap
 *   pada status sekarang sepanjang window.
 * Sebelum histori terkumpul penuh, respons ditambah `partial: true` + `since`.
 * Cache 60 detik.
 */
const { db } = require('./firestore.service')
const { COLLECTION, onEventRecorded } = require('./status-event.service')
const { getAllClientStates } = require('./state.service')

// Cache respons pendek (compute sekarang dari memory — tidak ada biaya baca)
const CACHE_TTL_MS = parseInt(process.env.CLIENT_STATS_CACHE_TTL_MS, 10) || 60 * 1000
let cache = { expires: 0, key: null, data: null }

// ── Helper waktu ──
function toIsoWib(ms) {
  // WIB = UTC+7 tanpa DST — geser 7 jam lalu labeli +07:00 (tanpa milidetik,
  // konsisten dengan fixture handoff: 2026-12-22T09:30:00+07:00)
  return new Date(ms + 7 * 60 * 60 * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, '+07:00')
}

function clampInt(val, def, min, max) {
  const n = parseInt(val, 10)
  if (!Number.isFinite(n)) return def
  return Math.max(min, Math.min(max, n))
}

// ═══════════════════════════════════════════
// KOMPOLASI (PURE — mudah dites tanpa Firestore)
// ═══════════════════════════════════════════
/**
 * @param {Array} events   [{ client_id, from, to, atMs }] — hanya event di window, urut atMs asc
 * @param {Array} clients  [{ client_id, name, status }]  — status SEKARANG dari memory state
 * @param {number} windowHours
 * @param {number} nowMs
 */
function computeStats({ events, clients, windowHours, nowMs }) {
  const windowStart = nowMs - windowHours * 60 * 60 * 1000
  const windowMs = nowMs - windowStart

  const eventsByClient = new Map()
  for (const ev of events) {
    if (!eventsByClient.has(ev.client_id)) eventsByClient.set(ev.client_id, [])
    eventsByClient.get(ev.client_id).push(ev)
  }

  let totalOnlineSec = 0
  let totalCountedSec = 0
  let incidentsTotal = 0
  const incidentsByHour = new Array(windowHours).fill(0)
  let longest = null // { client_id, name, minutes }

  const hourMs = 60 * 60 * 1000

  for (const client of clients) {
    const evs = eventsByClient.get(client.client_id) || []

    // Status awal window: `from` event pertama di window = status hasil
    // event terakhir SEBELUM window (rantai event lengkap). Tanpa event →
    // status sekarang diasumsikan berlaku sepanjang window (handoff §2.2).
    let status = evs.length > 0 ? evs[0].from : client.status
    if (!VALID(status)) status = 'offline'

    let t = windowStart
    let offlineRunStart = null

    const closeSegment = (endMs) => {
      const durMs = Math.max(0, endMs - t)
      if (durMs === 0) return
      if (status === 'online') totalOnlineSec += durMs / 1000
      if (status !== 'inactive') totalCountedSec += durMs / 1000
      if (status === 'offline') {
        // rekam kandidat offline paling lama (kontinu di dalam window)
        const runStart = offlineRunStart === null ? t : offlineRunStart
        const mins = (endMs - Math.max(runStart, windowStart)) / 60000
        if (!longest || mins > longest.minutes) {
          longest = { client_id: client.client_id, name: client.name || null, minutes: Math.round(mins) }
        }
      }
    }

    for (const ev of evs) {
      const at = ev.atMs
      closeSegment(at)

      // Insiden = transisi online → offline (dari "inactive" tidak dihitung —
      // itu device sengaja dimatikan, bukan gangguan)
      if (ev.from === 'online' && ev.to === 'offline') {
        incidentsTotal += 1
        // index 0 = jam paling lama, terakhir = jam berjalan (kontrak handoff §2.2)
        const idx = Math.floor((at - windowStart) / hourMs)
        if (idx >= 0 && idx < windowHours) incidentsByHour[idx] += 1
      }

      status = VALID(ev.to) ? ev.to : status
      t = at
      // offline berkelanjutan menembus beberapa event? offline → x mengakhiri run
      offlineRunStart = (status === 'offline' && ev.from !== 'offline') ? at
        : (status === 'offline' ? offlineRunStart : null)
    }

    // Segmen terakhir sampai sekarang
    offlineRunStart = status === 'offline' ? (offlineRunStart ?? t) : null
    closeSegment(nowMs)
  }

  const uptimePct = totalCountedSec > 0
    ? Math.round((totalOnlineSec / totalCountedSec) * 1000) / 10
    : 100.0 // tidak ada client aktif terhitung — tidak ada yang down

  return {
    window_hours: windowHours,
    uptime_pct: uptimePct,
    incidents_total: incidentsTotal,
    incidents_by_hour: incidentsByHour,
    longest_offline: longest,
  }
}

function VALID(s) {
  return s === 'online' || s === 'offline' || s === 'inactive'
}

// ═══════════════════════════════════════════
// EVENT BUFFER IN-MEMORY + CACHE
// ═══════════════════════════════════════════
// Koleksi status_events hanya ditulis proses ini (recordStatusEvent), jadi
// buffer memory = sumber lengkap untuk stats — TANPA membaca ulang semua
// dokumen tiap poll. Pola baca sebelumnya (12×/jam × 500-700 event) terbukti
// 6–8,5rb read/jam → menghabiskan kuota Firestore project zakanet-monitoring.
const EVENT_BUFFER_SPAN_MS = 7 * 24 * 60 * 60 * 1000 // window maksimum (hours=168)
let eventBuffer = null   // null = belum di-load dari Firestore
let firstEventAtMs       // undefined = belum diketahui; null = koleksi kosong
let loadingEvents = null
const pendingEvents = [] // event masuk lewat hook sebelum buffer selesai load

const evKey = (e) => `${e.client_id}|${e.from}|${e.to}|${e.atMs}`

// Event baru dari recordStatusEvent langsung masuk buffer (realtime, tanpa baca)
onEventRecorded((ev) => {
  if (eventBuffer !== null) eventBuffer.push(ev)
  else pendingEvents.push(ev)
})

/** Load buffer sekali (per startup): events 7 hari terakhir + event pertama koleksi.
 * Throw jika Firestore gagal → pemanggil 500 dan buffer tetap null (retry di panggilan berikutnya). */
async function ensureEventsLoaded() {
  if (eventBuffer !== null) return
  if (loadingEvents) return loadingEvents
  loadingEvents = (async () => {
    const since = new Date(Date.now() - EVENT_BUFFER_SPAN_MS)
    const snap = await db.collection(COLLECTION)
      .where('at', '>=', since)
      .orderBy('at', 'asc')
      .get()
    const loaded = snap.docs.map((d) => {
      const v = d.data()
      return {
        client_id: v.client_id,
        from: v.from,
        to: v.to,
        atMs: v.at && v.at.toMillis ? v.at.toMillis() : 0
      }
    }).filter((e) => e.atMs > 0)

    // Gabungkan event yang masuk lewat hook selama load (dedupe)
    const seen = new Set(loaded.map(evKey))
    for (const ev of pendingEvents) {
      if (!seen.has(evKey(ev))) { loaded.push(ev); seen.add(evKey(ev)) }
    }
    pendingEvents.length = 0
    loaded.sort((a, b) => a.atMs - b.atMs)

    // Event pertama koleksi — untuk flag partial/since (1 dokumen, sekali saja)
    const firstSnap = await db.collection(COLLECTION)
      .orderBy('at', 'asc')
      .limit(1)
      .get()
    firstEventAtMs = firstSnap.empty
      ? null
      : (firstSnap.docs[0].data().at?.toMillis?.() ?? null)

    eventBuffer = loaded
  })()
  try {
    await loadingEvents
  } finally {
    loadingEvents = null
  }
}

// ═══════════════════════════════════════════
// STATS (dari buffer memory — 0 read Firestore per poll)
// ═══════════════════════════════════════════
async function getClientStats(hoursParam) {
  const windowHours = clampInt(hoursParam, 24, 1, 168)
  const key = String(windowHours)
  const now = Date.now()

  if (cache.data && cache.key === key && now < cache.expires) {
    return cache.data
  }

  await ensureEventsLoaded()

  const windowStart = now - windowHours * 60 * 60 * 1000
  const events = eventBuffer.filter((e) => e.atMs >= windowStart && e.atMs <= now)

  // Status + nama client SEKARANG dari memory state (source of truth realtime,
  // diisi loadInitialMetadata dari Firestore saat start + terus terupdate oleh
  // ping/offline-detector). JANGAN baca collection 'clients' di sini.
  const clients = (getAllClientStates() || []).map(c => ({
    client_id: c.client_id,
    name: c.name || null,
    status: c.status || 'offline'
  }))

  const result = computeStats({ events, clients, windowHours, nowMs: now })
  result.generated_at = toIsoWib(now)

  // Histori belum terkumpul penuh → label "sejak ..." di UI
  // Belum ada event sama sekali (fitur baru di-deploy) juga dianggap partial:
  // angka di atas hanya asumsi dari status sekarang.
  const firstEventMs = firstEventAtMs ?? null
  if (firstEventMs === null || firstEventMs > windowStart) {
    result.partial = true
    result.since = toIsoWib(firstEventMs ?? now)
  }

  cache = { expires: now + CACHE_TTL_MS, key, data: result }
  return result
}

module.exports = { getClientStats, computeStats, toIsoWib, clampInt, ensureEventsLoaded }
