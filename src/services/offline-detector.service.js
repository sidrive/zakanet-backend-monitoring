const { getAllClientStates, forceOffline, setClientState } = require('./state.service')
const { updateClientMetaImmediate } = require('./firestore.service')
const { recordStatusEvent } = require('./status-event.service')

const OFFLINE_THRESHOLD = 15000 // 15 detik
const CHECK_INTERVAL = 10000    // cek tiap 10 detik

function startOfflineDetector() {
  setInterval(async () => {
    const now = Date.now()
    const states = getAllClientStates()

    for (const client of states) {
      if (!client.last_ping) continue

      // Client yang sengaja dinonaktifkan manual (status "inactive") TIDAK
      // boleh di-flip paksa ke "offline" oleh detector ini — justru device
      // nonaktif biasanya memang berhenti ping sama sekali, itu yang
      // diharapkan, bukan tanda gangguan. Lihat client.controller.js
      // setInactive/activate.
      if (client.status === 'inactive') continue

      const isTimeout = now - client.last_ping > OFFLINE_THRESHOLD
      const alreadyOffline = client.status === 'offline'

      if (isTimeout && !alreadyOffline) {
        // 🔥 Update memory dulu (realtime source)
        setClientState({
          client_id: client.client_id,
          status: 'offline',
          offline_since: now
        })

        // 🔥 Sync Firestore langsung (TANPA write-guard 2 menit) — ini
        // transisi status (online->offline karena timeout), harus langsung
        // tersimpan sama seperti transisi status di ping.controller.js.
        // Kalau pakai updateClientMeta() yang di-throttle, perubahan ini
        // bisa "didiamkan" dan hilang permanen kalau server restart
        // sebelum guard-nya lewat (lihat catatan di ping.controller.js).
        await updateClientMetaImmediate(client.client_id, {
          status: 'offline',
          latency_level: 'offline',
          last_sync: now,
          offline_since: now
        })

        // ── STATUS EVENT (histori untuk /api/clients/stats) ──
        await recordStatusEvent(client.client_id, client.status, 'offline')
      }
    }

  }, CHECK_INTERVAL)

  console.log('🧠 Offline detector started')
}

module.exports = { startOfflineDetector }
