require('dotenv').config()
const { initDB } = require('./services/sqlite.service')
initDB()
console.log('✅ SQLite initialized')

// const { loadStateFromDB } = require('./services/state.service')
// loadStateFromDB()
// console.log('✅ Memory cache loaded from SQLite')
const { loadInitialMetadata, syncWithFirestore, getAllClientStates } = require('./services/state.service')
const { db } = require('./services/firestore.service')

// Retry sampai berhasil — kalau Firestore sedang tak terjangkau/kuota habis
// saat start, memory state kosong → /api/clients balik [] dan ping-monitor
// memuat 0 client (tidak ada yang di-ping → state tidak pernah terisi).
// Retry otomatis memulihkan tanpa perlu restart manual.
async function loadMetadataWithRetry() {
  try {
    await loadInitialMetadata(db)
    await syncWithFirestore(db)
    if ((getAllClientStates() || []).length === 0) {
      setTimeout(loadMetadataWithRetry, 2 * 60 * 1000)
    }
  } catch (e) {
    console.error('[STATE_LOAD_RETRY]', e.message)
    setTimeout(loadMetadataWithRetry, 2 * 60 * 1000)
  }
}
loadMetadataWithRetry()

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
