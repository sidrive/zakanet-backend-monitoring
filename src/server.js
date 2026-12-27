require('dotenv').config()
const { initDB } = require('./services/sqlite.service')
initDB()
console.log('✅ SQLite initialized')

// const { loadStateFromDB } = require('./services/state.service')
// loadStateFromDB()
// console.log('✅ Memory cache loaded from SQLite')
const { loadInitialMetadata, loadInitialMetadataFromLocal, syncWithFirestore, getAllClientStates } = require('./services/state.service')
const { db } = require('./services/firestore.service')

const { saveClientsMeta } = require('./services/sqlite.service')

// Retry sampai berhasil — kalau Firestore sedang tak terjangkau/kuota habis
// saat start, memory state kosong → /api/clients balik [] dan ping-monitor
// memuat 0 client (tidak ada yang di-ping → state tidak pernah terisi).
// FALLBACK: saat Firestore gagal, daftar client dipulihkan dari snapshot
// SQLite (clients_meta / client_state) — client tetap terlihat & tetap di-ping
// walau Firestore sedang limit. Retry berikutnya menyegarkan dari Firestore.
async function loadMetadataWithRetry() {
  // FALLBACK lokal DULU (instan) — client langsung terlihat tanpa menunggu
  // Firestore yang bisa menggantung ~60 detik saat kuota/limit.
  try {
    if ((getAllClientStates() || []).length === 0) {
      await loadInitialMetadataFromLocal()
    }
  } catch (e) {
    console.error('[STATE_LOCAL_FALLBACK]', e.message)
  }

  try {
    await loadInitialMetadata(db)
    await syncWithFirestore(db)
    const states = getAllClientStates() || []
    if (states.length > 0) {
      saveClientsMeta(states).catch(() => {}) // refresh snapshot lokal
      return // sukses — tidak perlu retry lagi
    }
  } catch (e) {
    console.error('[STATE_LOAD_RETRY]', e.message)
  }

  setTimeout(loadMetadataWithRetry, 2 * 60 * 1000)
}
loadMetadataWithRetry()

// Refresh snapshot SQLite berkala dari memory — status terkini ikut tersimpan
setInterval(() => {
  const states = getAllClientStates() || []
  if (states.length > 0) saveClientsMeta(states).catch(() => {})
}, 5 * 60 * 1000).unref()

// Preload buffer events untuk /api/clients/stats (sekali, tanpa baca per-poll)
const { ensureEventsLoaded } = require('./services/client-stats.service')
ensureEventsLoaded().catch((e) => console.error('[STATS_PRELOAD]', e.message))

const { startOfflineDetector } = require('./services/offline-detector.service')
startOfflineDetector()

// Retensi koleksi status_events (histori status untuk /api/clients/stats)
const { startRetentionJob } = require('./services/status-event.service')
startRetentionJob()

const app = require('./app')

const PORT = process.env.PORT || 3000

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Backend running on port ${PORT}`)
})
