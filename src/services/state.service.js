const stateMap = new Map()

function getClientState(clientId) {
  return stateMap.get(clientId) || null
}

function setClientState(data) {
  if (!data || !data.client_id) return

  const existing = stateMap.get(data.client_id) || {}
  stateMap.set(data.client_id, {
    ...existing,
    ...data
  })
}

function mergeClientMetadata(clientId, metadata) {
  if (!clientId || !metadata) return

  const existing = stateMap.get(clientId)

  if (!existing) {
    stateMap.set(clientId, {
      client_id: clientId,
      status: 'offline',
      fail_count: 0,
      success_count: 0,
      last_ping: null,
      response_time: null,
      latency_level: null,
      ...metadata
    })
    return
  }

  stateMap.set(clientId, {
    ...existing,
    ...metadata
  })
}

function getAllClientStates() {
  return Array.from(stateMap.values())
}

function applyClientMetadata(clientId, data) {
  const status = data.status || 'offline'

  stateMap.set(clientId, {
    client_id: clientId,
    name: data.name,
    lat: data.lat,
    lng: data.lng,
    status,
    fail_count: 0,
    success_count: 0,
    // [Fix] Sebelumnya selalu `null` di sini. Akibatnya,
    // offline-detector.service.js (yang melewati client ber-`last_ping`
    // null lewat `if (!client.last_ping) continue`) tidak akan PERNAH
    // bisa mengevaluasi client yang sudah offline SEBELUM restart —
    // device yang betulan mati tidak akan pernah kirim ping baru, jadi
    // last_ping-nya tetap null selamanya dan statusnya beku persis apa
    // kata Firestore terakhir kali (bisa salah "online" tanpa batas
    // waktu). Isi dengan waktu sekarang supaya detector tetap mulai
    // menghitung timeout 15 detik dari titik restart — kalau devicenya
    // memang hidup, ping asli akan segera menimpa nilai ini juga.
    last_ping: Date.now(),
    response_time: null,
    latency_level: null,
    cluster_id: data.cluster_id,
    ip_address: data.ip_address,
    // Kalau sudah offline dari Firestore tapi belum pernah tercatat kapan
    // mulainya (data lama), pakai last_ping lama sebagai perkiraan awal —
    // supaya tidak berhenti di null selamanya.
    offline_since:
      status === 'offline'
        ? data.offline_since || data.last_ping || Date.now()
        : null,
    // Status "inactive" (nonaktifkan manual, lihat client.controller.js
    // setInactive/activate) harus ikut dimuat ulang saat server restart —
    // kalau tidak, device yang sudah sengaja dinonaktifkan akan balik
    // dianggap "offline" biasa dan bisa ke-flip ke online lagi oleh ping
    // berikutnya begitu server restart.
    inactive_note: status === 'inactive' ? (data.inactive_note ?? null) : null,
    inactive_since: status === 'inactive' ? (data.inactive_since ?? null) : null
  })
}

async function loadInitialMetadata(db) {
  const snap = await db.collection('clients').get()

  snap.docs.forEach(doc => applyClientMetadata(doc.id, doc.data()))

  console.log('Initial metadata loaded into memory')
  return snap.size
}

/**
 * Fallback lokal saat Firestore tak terjangkau / kuota habis: pulihkan
 * daftar client dari SQLite — pertama snapshot metadata penuh (clients_meta),
 * kalau belum ada pakai tabel lama client_state (minimal client_id + status).
 * Return jumlah client yang dimuat (0 = tidak ada data lokal).
 */
async function loadInitialMetadataFromLocal() {
  const { getAllClientsMeta, getAllStates } = require('./sqlite.service')

  let meta = []
  try { meta = await getAllClientsMeta() } catch (e) { /* lanjut ke tabel lama */ }

  if (meta.length > 0) {
    for (const m of meta) {
      if (m && m.client_id) applyClientMetadata(m.client_id, m)
    }
    console.log(`Initial metadata loaded from LOCAL snapshot (${meta.length} clients)`)
    return meta.length
  }

  let rows = []
  try { rows = await getAllStates() } catch (e) { return 0 }
  for (const r of rows) {
    if (!r || !r.client_id) continue
    applyClientMetadata(r.client_id, {
      status: r.status || 'offline',
      response_time: r.response_time,
      latency_level: r.latency_level,
      last_ping: r.last_ping
    })
  }
  if (rows.length > 0) {
    console.log(`Initial metadata loaded from LEGACY client_state (${rows.length} clients)`)
  }
  return rows.length
}

function deleteClientState(clientId) {
  if (!clientId) return
  stateMap.delete(clientId)
}

async function syncWithFirestore(db) {
  const snap = await db.collection('clients').get()
  const firestoreIds = snap.docs.map(doc => doc.id)

  // Hapus state yang tidak ada di Firestore
  for (const key of stateMap.keys()) {
    if (!firestoreIds.includes(key)) {
      stateMap.delete(key)
    }
  }
}

module.exports = {
  getClientState,
  setClientState,
  mergeClientMetadata,
  getAllClientStates,
  loadInitialMetadata,
  loadInitialMetadataFromLocal,
  deleteClientState,
  syncWithFirestore
}
