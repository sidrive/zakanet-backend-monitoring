const { 
  getClientState, 
  setClientState 
} = require('../services/state.service')

const { updateClientMeta, updateClientMetaImmediate, addClientLog } = require('../services/firestore.service')
const { recordStatusEvent } = require('../services/status-event.service')

const MIN_INTERVAL = 5000          // 5 detik rate limit
const OFFLINE_THRESHOLD = 3        // 3x gagal → offline
const ONLINE_THRESHOLD = 2         // 2x sukses → online
const SYNC_INTERVAL = 600000        // 30 detik heartbeat sync ke Firestore


function getLatencyLevel(ms) {
  if (!Number.isFinite(ms)) return null
  if (ms <= 50) return 'excellent'
  if (ms <= 150) return 'good'
  if (ms <= 300) return 'fair'
  return 'poor'
}

function isBoolean(val) {
  return typeof val === 'boolean'
}

function isValidNumber(val) {
  return Number.isFinite(Number(val))
}

exports.receivePing = async (req, res) => {
  try {
    const { client_id, alive, response_time } = req.body

    // ==============================
    // 1️⃣ VALIDASI PAYLOAD
    // ==============================
    if (!client_id || alive === undefined) {
      return res.status(400).json({
        success: false,
        message: 'invalid payload'
      })
    }
    
    // Normalisasi alive supaya fleksibel
    const aliveBool =
      alive === true ||
      alive === 'true' ||
      alive === 1 ||
      alive === '1'

    const now = Date.now()
    const prev = getClientState(client_id)

    // ==============================
    // 1.5️⃣ CLIENT NONAKTIF MANUAL — ABAIKAN PING SEPENUHNYA
    // (status "inactive" hanya diubah lewat setInactive/activate di
    // client.controller.js, tidak boleh ke-flip online/offline oleh
    // ping/heartbeat selama nonaktif — lihat PROJECT_CONTEXT untuk alasan.)
    // ==============================
    if (prev?.status === 'inactive') {
      return res.json({
        success: true,
        message: 'client inactive, ping diabaikan'
      })
    }

    // ==============================
    // 2️⃣ RATE LIMIT + ANTI CLOCK BUG
    // ==============================
    let prevLastPing = prev?.last_ping || 0

    // Guard jika timestamp masa depan
    if (prevLastPing > now) {
      prevLastPing = 0
    }

    if (prev && now - prevLastPing < MIN_INTERVAL) {
      return res.status(429).json({
        success: false,
        message: 'ping too frequent'
      })
    }

    // ==============================
    // 3️⃣ THRESHOLD LOGIC
    // ==============================
    let fail_count = prev?.fail_count || 0
    let success_count = prev?.success_count || 0
    let status = prev?.status || 'offline'

    if (!aliveBool) {
      fail_count += 1
      success_count = 0
    } else {
      success_count += 1
      fail_count = 0
    }

    if (fail_count >= OFFLINE_THRESHOLD) {
      status = 'offline'
    }

    if (success_count >= ONLINE_THRESHOLD) {
      status = 'online'
    }

    let duration_offline_ms = null
    let last_offline_at = prev?.last_offline_at || null

    // Jika baru saja masuk OFFLINE
    if (status === 'offline' && prev?.status !== 'offline') {
      last_offline_at = now
    }

    // Jika baru saja kembali ONLINE
    if (status === 'online' && prev?.status === 'offline') {
      if (prev?.last_offline_at) {
        duration_offline_ms = now - prev.last_offline_at
      }
    }

    // ==============================
    // 4️⃣ RESPONSE TIME & LATENCY
    // ==============================
    const rt =
      aliveBool && Number.isFinite(Number(response_time))
        ? Number(response_time)
        : null

    const latency_level =
      status === 'online'
        ? getLatencyLevel(rt)
        : 'offline'

    // ==============================
    // 5️⃣ CEK PERLU SYNC FIRESTORE?
    // ==============================
    const statusChanged = prev?.status !== status
    const latencyChanged = prev?.latency_level !== latency_level
    const lastSync = prev?.last_sync || 0
    const heartbeatDue = now - lastSync > SYNC_INTERVAL

    const shouldSync =
      !prev ||                      // first time
      statusChanged ||              // online/offline change
      latencyChanged ||             // latency level change
      heartbeatDue  // heartbeat hanya kalau offline

    // ==============================
    // 5.5️⃣ TRACK KAPAN MULAI OFFLINE
    // (jangan direset tiap ping — hanya diisi saat transisi online -> offline,
    // dan dikosongkan lagi saat kembali online)
    // ==============================
    let offline_since = prev?.offline_since ?? null

    if (statusChanged) {
      offline_since = status === 'offline' ? now : null
    } else if (status === 'offline' && !offline_since) {
      // status sudah offline dari awal (belum pernah tercatat transisinya,
      // mis. state baru dimuat ulang saat server restart) — inisialisasi sekali
      offline_since = now
    }

    // ==============================
    // 6️⃣ BUILD FINAL STATE
    // ==============================
    const newState = {
      ...prev,
      client_id,
      status,
      response_time: rt,
      latency_level,
      last_ping: now,
      offline_since,
      last_error: status === 'offline' ? 'ping_failed' : null,
      fail_count,
      success_count,
      last_sync: shouldSync ? now : lastSync,
      ip_address: prev.ip_address,
      last_offline_at
    }

    // ==============================
    // 7️⃣ UPDATE LOCAL STATE (1x SAJA)
    // ==============================
    await setClientState(newState)

    // ==============================
    // 7.5️⃣ LOG CONNECT / DISCONNECT
    // ==============================
    if (statusChanged) {
      const logType = status === 'online' ? 'connect' : 'disconnect'

      // BEST-EFFORT — jangan pernah menggagalkan ping kalau Firestore sedang
      // limit/tak terjangkau. Nama & ip diambil dari memory state (prev) —
      // tidak perlu baca dokumen clients dari Firestore tiap transisi.
      try {
        await addClientLog(client_id, {
          client_name: prev?.name || '-',
          ip_address: prev?.ip_address || '-',
          type: logType,
          duration_offline_ms,
          response_time: rt,
          latency_level
        })
      } catch (e) {
        console.error('[CLIENT_LOG_ERROR]', e.message)
      }
    }

    // ==============================
    // 8️⃣ SYNC FIRESTORE
    // Transisi status (online<->offline) WAJIB lewat updateClientMetaImmediate
    // (tanpa write-guard) — kalau pakai updateClientMeta() yang di-throttle
    // 2 menit per client, transisi status bisa "didiamkan" tanpa error saat
    // write-guard masih aktif, dan kalau server restart sebelum guard itu
    // lewat, Firestore nyangkut di status lama selamanya (in-memory sudah
    // benar tapi hilang saat restart berikutnya baca dari Firestore yang
    // basi). Sync lain (latency/heartbeat berkala, status TIDAK berubah)
    // tetap lewat updateClientMeta() yang di-throttle, supaya tidak
    // membanjiri Firestore dengan write tiap ping.
    // ==============================
    if (statusChanged) {
      await updateClientMetaImmediate(client_id, {
        status,
        latency_level,
        last_sync: now,
        offline_since,
      })
      // ── STATUS EVENT (histori untuk /api/clients/stats) ──
      // Hanya saat status SEBELUMNYA sudah teramati (prev ada) — ping pertama
      // client baru tidak mencatat "offline→online" palsu, karena status awal
      // 'offline' itu asumsi default, bukan hasil observasi (stats
      // merekonstruksi client tanpa event dari status sekarang).
      if (prev) {
        await recordStatusEvent(client_id, prev.status, status)
      }
    } else if (shouldSync) {
      await updateClientMeta(client_id, {
        status,
        latency_level,
        last_sync: now,
        offline_since,
        // ip_address: prev.ip_address
      })
    }

    return res.json({
      success: true,
      client_id,
      data: newState
    })

  } catch (err) {
    console.error('[PING_ERROR]', err)

    return res.status(500).json({
      success: false,
      message: 'internal error'
    })
  }
}

