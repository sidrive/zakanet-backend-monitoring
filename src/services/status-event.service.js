/**
 * STATUS EVENT SERVICE — log transisi status client
 *
 * Untuk GET /api/clients/stats?hours=24 (kontrak: docs/handoff/kiosk-data-api.md
 * di repo omni-invest-dashboard, §2).
 *
 * Aturan dari handoff:
 * - Setiap transisi status client dicatat ke koleksi Firestore `status_events`:
 *     { client_id, from, to, at }  — `at` = Firestore Timestamp
 * - Transisi online ↔ offline dicatat; perubahan ke/dari "inactive" juga
 *   dicatat supaya periode nonaktif bisa dikeluarkan dari uptime.
 * - Retensi 30 hari (job harian menghapus dokumen lama).
 * - Query stats selalu dibatasi rentang waktu, index: `at` (asc).
 */
const { db } = require('./firestore.service')
const { Timestamp } = require('firebase-admin/firestore')

const COLLECTION = 'status_events'
const RETENTION_DAYS = 30
const RETENTION_CHECK_MS = 24 * 60 * 60 * 1000 // 1x sehari

// Transisi yang valid untuk dicatat — ping tidak pernah menghasilkan
// transisi lain (client inactive diabaikan), tapi dijaga eksplisit supaya
// bug di pemanggil tidak membanjiri koleksi dengan event sampah.
const VALID_STATUSES = new Set(['online', 'offline', 'inactive'])

/**
 * Catat satu transisi status. BEST-EFFORT: error di-log saja, TIDAK pernah
 * melempar — pencatatan histori tidak boleh menggagalkan alur utama
 * (ping/heartbeat/aksi admin).
 */
async function recordStatusEvent(clientId, from, to) {
  try {
    if (!clientId || !VALID_STATUSES.has(from) || !VALID_STATUSES.has(to)) return
    if (from === to) return // bukan transisi

    const atMs = Date.now()
    await db.collection(COLLECTION).add({
      client_id: clientId,
      from,
      to,
      at: Timestamp.now()
    })
    // Kabari buffer memory (best-effort, sinkron setelah write sukses)
    try {
      _eventHooks.forEach(fn => fn({ client_id: clientId, from, to, atMs }))
    } catch (err) {
      console.error('[STATUS_EVENT_HOOK_ERROR]', err.message)
    }
  } catch (err) {
    console.error('[STATUS_EVENT_ERROR]', err.message)
  }
}

/**
 * Hapus event lebih tua dari RETENTION_DAYS. Dipanggil job harian
 * (startRetentionJob) — query selalu dibatasi `limit` supaya tidak
 * membaca seluruh koleksi sekaligus di STB yang memori terbatas.
 */
async function cleanupOldEvents() {
  try {
    const cutoff = Timestamp.fromMillis(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000)
    let deleted = 0

    // Loop batch: hapus sampai tidak ada lagi yang tersisa di atas cutoff
    for (;;) {
      const snap = await db.collection(COLLECTION)
        .where('at', '<', cutoff)
        .limit(500)
        .get()

      if (snap.empty) break

      const batch = db.batch()
      snap.docs.forEach(doc => batch.delete(doc.ref))
      await batch.commit()
      deleted += snap.size

      if (snap.size < 500) break
    }

    if (deleted > 0) console.log(`[STATUS_EVENT] Retensi: ${deleted} event >${RETENTION_DAYS} hari dihapus`)
  } catch (err) {
    console.error('[STATUS_EVENT_CLEANUP_ERROR]', err.message)
  }
}

// ── Event buffer in-memory (konsumen: client-stats.service) ──
// Satu-satunya penulis koleksi ini adalah proses ini (recordStatusEvent),
// jadi buffer memory = sumber lengkap untuk perhitungan stats — TANPA
// membaca ulang seluruh dokumen tiap poll (pola baca 6-8,5rb/jam yang
// menghabiskan kuota Firestore project).
const _eventHooks = []

function onEventRecorded(fn) {
  _eventHooks.push(fn)
}

function startRetentionJob() {
  // Jalankan sekali saat start, lalu harian
  cleanupOldEvents()
  setInterval(cleanupOldEvents, RETENTION_CHECK_MS).unref()
  console.log('🧹 Status event retention job started (30 hari)')
}

module.exports = { recordStatusEvent, cleanupOldEvents, startRetentionJob, onEventRecorded, COLLECTION }
