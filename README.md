# Zakanet Backend Monitoring

Backend Node/Express untuk monitoring client Zakanet: penerimaan ping,
deteksi offline, cluster, maintenance, activity log. Data di Firestore
(firebase-admin), state realtime di memory + SQLite.

Dijalankan via pm2 (`zakanet-backend`) di STB Armbian — lihat
`BACKEND_CONTEXT.md` di repo `omni-invest` untuk environment STB.

## REST API

| Method | Endpoint | Deskripsi |
|--------|----------|-----------|
| GET    | `/api/clients` | Status realtime semua client (memory state) |
| GET    | `/api/clients/stats?hours=24` | **Uptime % + insiden per jam** (lihat bawah) |
| POST   | `/api/clients` | Daftarkan client baru *(API key)* |
| PATCH  | `/api/clients/:id/inactive` | Nonaktifkan manual *(API key)* |
| PATCH  | `/api/clients/:id/activate` | Aktifkan kembali *(API key)* |
| PATCH  | `/api/clients/:id/location` | Update lat/lng *(API key)* |
| POST   | `/api/ping-result` | Terima ping dari client |
| GET    | `/api/clusters` | Daftar cluster |
| POST/PUT/DELETE | `/api/clusters...` | Kelola cluster *(API key)* |
| GET/POST/PATCH/DELETE | `/api/maintenance...` | Jadwal maintenance |
| GET    | `/api/activity` | Activity log |
| POST   | `/api/sync/clients` | Sync metadata client dari Firestore *(API key)* |

Proteksi API key sengaja **opt-in** untuk endpoint GET (dashboard read-only
butuh akses tanpa key) — lihat `src/middleware/apiKeyAuth.js`.

### `GET /api/clients/stats?hours=24`

Statistik uptime & insiden untuk UI kiosk 1080p (kontrak:
`docs/handoff/kiosk-data-api.md` di repo `omni-invest-dashboard`, §2).

- `hours`: default 24, clamp 1–168.
- Respons: `{ "success": true, "data": { window_hours, generated_at,
  uptime_pct, incidents_total, incidents_by_hour, longest_offline } }`
  (+ `partial: true` & `since` selama histori belum terkumpul penuh).
- Sumber data: koleksi Firestore **`status_events`** — satu dokumen per
  transisi status `{ client_id, from, to, at }`, dicatat best-effort di
  titik transisi: `ping.controller.js` (online↔offline), `offline-detector`
  (timeout→offline), `setInactive`/`activate` (ke/dari inactive).
- Rumus uptime: detik online semua client aktif ÷ (detik window × jumlah
  client aktif); periode `inactive` dikeluarkan dari pembilang & penyebut;
  client tanpa event diasumsikan pada status sekarang sepanjang window.
- Retensi 30 hari (job harian di `status-event.service.js`).
- Cache in-memory 60 detik.
- Index Firestore yang dibutuhkan: single-field `at` (otomatis).

## Struktur

```
src/
├── controllers/     client, ping, cluster, sync, activity, maintenance
├── services/        state (memory), firestore, sqlite, storage,
│                    offline-detector, status-event, client-stats
├── routes/          satu file per domain
├── middleware/      apiKeyAuth
├── app.js           express app + fallback 404 JSON
└── server.js        entrypoint (pm2)
```
