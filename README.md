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
| GET    | `/api/proxmox/summary` | **Ringkasan Proxmox: node, storage, VM/LXC, backup, disk** (lihat bawah) |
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

### `GET /api/proxmox/summary`

Ringkasan Proxmox untuk UI kiosk 1080p (kontrak:
`docs/handoff/kiosk-data-api.md` §1 di repo `omni-invest-dashboard`).

- **Read-only** — API token role `PVEAuditor`; tidak ada endpoint yang
  meneruskan aksi (start/stop VM).
- Failover: `PVE_API_URLS` dicoba berurutan; node yang menjawab dipakai
  untuk seluruh respons (`source_url`).
- Cache in-memory `PVE_CACHE_TTL_MS`; request bersamaan memakai satu
  promise in-flight.
- Proxmox tak terjangkau: ada cache → `200` + `stale: true`; belum pernah
  berhasil → `503` `{ error: "PROXMOX_UNREACHABLE" }`. Belum dikonfigurasi
  → `503` `{ error: "PROXMOX_NOT_CONFIGURED" }`.
- Token tidak pernah masuk log/respons (log hanya URL tanpa query + status).

Env yang dibutuhkan (`.env`, tidak di-commit — secret dari admin Proxmox):

```bash
PVE_API_URLS=https://10.147.20.205:8006   # dipisah koma untuk failover
PVE_TOKEN_ID=kiosk@pve!dashboard
PVE_TOKEN_SECRET=<sekali-tampil dari pveum>
PVE_CA_CERT_PATH=/home/sidrive/certs/pve-root-ca.pem
PVE_CACHE_TTL_MS=15000
PVE_TIMEOUT_MS=8000
```

Setup Proxmox (sekali): lihat handoff §1.1 — user `kiosk@pve` + token
`dashboard` (role `PVEAuditor`), lalu salin `/etc/pve/pve-root-ca.pem`
ke path `PVE_CA_CERT_PATH`.

## Struktur

```
src/
├── controllers/     client, ping, cluster, sync, activity, maintenance
├── services/        state (memory), firestore, sqlite, storage,
│                    offline-detector, status-event, client-stats, proxmox
├── routes/          satu file per domain
├── middleware/      apiKeyAuth
├── app.js           express app + fallback 404 JSON
└── server.js        entrypoint (pm2)
```
