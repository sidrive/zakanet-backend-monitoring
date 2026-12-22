require('dotenv').config()
const { initDB } = require('./services/sqlite.service')
initDB()
console.log('✅ SQLite initialized')

// const { loadStateFromDB } = require('./services/state.service')
// loadStateFromDB()
// console.log('✅ Memory cache loaded from SQLite')
const { loadInitialMetadata, syncWithFirestore } = require('./services/state.service')
const { db } = require('./services/firestore.service')

loadInitialMetadata(db)

syncWithFirestore(db)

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
