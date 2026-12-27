const sqlite3 = require('sqlite3').verbose()
const path = require('path')
const fs = require('fs')

const storageDir = path.join(__dirname, '../storage')
if (!fs.existsSync(storageDir)) {
  fs.mkdirSync(storageDir, { recursive: true })
}

const dbPath = path.join(storageDir, 'monitoring.db')

const db = new sqlite3.Database(dbPath)

function initDB() {
  db.serialize(() => {

    // 1️⃣ Buat tabel jika belum ada
    db.run(`
      CREATE TABLE IF NOT EXISTS client_state (
        client_id TEXT PRIMARY KEY,
        status TEXT,
        response_time INTEGER,
        latency_level TEXT,
        last_ping INTEGER
      )
    `)

    // Snapshot metadata client (nama, lat/lng, cluster, ip, status) — fallback
    // lokal saat Firestore tak terjangkau / kuota habis, supaya daftar client
    // tetap terlihat & ping-monitor tetap punya sasaran ping.
    db.run(`
      CREATE TABLE IF NOT EXISTS clients_meta (
        client_id TEXT PRIMARY KEY,
        meta TEXT NOT NULL,
        updated_at INTEGER
      )
    `)

    // 2️⃣ Cek kolom yang ada
    db.all(`PRAGMA table_info(client_state)`, [], (err, columns) => {
      if (err) {
        console.error('PRAGMA ERROR:', err)
        return
      }

      const existingColumns = columns.map(col => col.name)

      // 3️⃣ Tambah kolom jika belum ada
      const requiredColumns = [
        { name: 'last_error', type: 'TEXT' }
      ]

      requiredColumns.forEach(col => {
        if (!existingColumns.includes(col.name)) {
          console.log(`🛠 Migrating: adding column ${col.name}`)

          db.run(`
            ALTER TABLE client_state 
            ADD COLUMN ${col.name} ${col.type}
          `)
        }
      })
    })

  })

  console.log('✅ SQLite initialized with auto-migration')
}

function upsertClientState(data) {
  return new Promise((resolve, reject) => {
    const { client_id, status, response_time, latency_level, last_ping } = data

    db.run(
      `
      INSERT INTO client_state (client_id, status, response_time, latency_level, last_ping)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(client_id)
      DO UPDATE SET
        status=excluded.status,
        response_time=excluded.response_time,
        latency_level=excluded.latency_level,
        last_ping=excluded.last_ping
      `,
      [client_id, status, response_time, latency_level, last_ping],
      function (err) {
        if (err) reject(err)
        else resolve()
      }
    )
  })
}

function getClientState(client_id) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT * FROM client_state WHERE client_id = ?`,
      [client_id],
      (err, row) => {
        if (err) reject(err)
        else resolve(row)
      }
    )
  })
}

function getAllStates() {
  return new Promise((resolve, reject) => {
    db.all(`SELECT * FROM client_state`, [], (err, rows) => {
      if (err) reject(err)
      else resolve(rows)
    })
  })
}

function updateClientStatus(client_id, statusData) {
 return new Promise((resolve, reject) => {
   const { status, latency_level, last_error } = statusData

   db.run(
     `
     UPDATE client_state
     SET status = ?,
         latency_level = ?,
         last_error = ?
     WHERE client_id = ?
     `,
     [status, latency_level, last_error, client_id],
     function (err) {
       if (err) reject(err)
       else resolve()
     }
   )
 })
}

/**
 * Simpan snapshot metadata semua client (array state dari memory).
 * Dipanggil setelah loadInitialMetadata dari Firestore sukses — jadi
 * snapshot selalu mencerminkan data Firestore terakhir yang berhasil dibaca.
 */
function saveClientsMeta(clients) {
  return new Promise((resolve, reject) => {
    if (!Array.isArray(clients) || clients.length === 0) return resolve(0)
    const now = Date.now()
    db.serialize(() => {
      db.run('BEGIN TRANSACTION')
      const stmt = db.prepare(
        'INSERT INTO clients_meta (client_id, meta, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(client_id) DO UPDATE SET meta=excluded.meta, updated_at=excluded.updated_at'
      )
      for (const c of clients) {
        if (!c || !c.client_id) continue
        stmt.run(c.client_id, JSON.stringify(c), now)
      }
      stmt.finalize()
      db.run('COMMIT', (err) => err ? reject(err) : resolve(clients.length))
    })
  })
}

function getAllClientsMeta() {
  return new Promise((resolve, reject) => {
    db.all('SELECT client_id, meta FROM clients_meta', [], (err, rows) => {
      if (err) return reject(err)
      const out = []
      for (const r of rows) {
        try { out.push(JSON.parse(r.meta)) } catch (_) { /* lewati baris korup */ }
      }
      resolve(out)
    })
  })
}

module.exports = {
  initDB,
  upsertClientState,
  getClientState,
  getAllStates,
  updateClientStatus,
  saveClientsMeta,
  getAllClientsMeta
}
