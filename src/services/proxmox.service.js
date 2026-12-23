/**
 * PROXMOX SERVICE — ringkasan cluster/server untuk kiosk 1080p
 *
 * GET /api/proxmox/summary — kontrak: docs/handoff/kiosk-data-api.md §1
 * di repo omni-invest-dashboard. Bentuk respons WAJIB sama dengan
 * docs/handoff/fixtures/proxmox-summary.json.
 *
 * Prinsip dari handoff:
 * - Read-only ke Proxmox API (token role PVEAuditor) — tidak ada endpoint
 *   yang meneruskan aksi (start/stop VM).
 * - Failover: PVE_API_URLS dicoba berurutan; satu node yang menjawab
 *   dipakai untuk seluruh respons (source_url).
 * - Cache in-memory PVE_CACHE_TTL_MS; request bersamaan memakai SATU
 *   promise in-flight (jangan menembak Proxmox berkali-kali).
 * - Proxmox tak terjangkau: ada cache → 200 + stale:true; belum pernah
 *   berhasil → 503 PROXMOX_UNREACHABLE.
 * - Token TIDAK PERNAH masuk log maupun respons.
 */
const https = require('https')
const fs = require('fs')
const { toIsoWib } = require('./client-stats.service')

// ── Konfigurasi (dari .env, tidak di-commit) ──
const BASE_URLS = (process.env.PVE_API_URLS || '')
  .split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean)
const TOKEN_ID = process.env.PVE_TOKEN_ID || ''
const TOKEN_SECRET = process.env.PVE_TOKEN_SECRET || ''
const CA_CERT_PATH = process.env.PVE_CA_CERT_PATH || ''
const CACHE_TTL_MS = parseInt(process.env.PVE_CACHE_TTL_MS, 10) || 15000
const TIMEOUT_MS = parseInt(process.env.PVE_TIMEOUT_MS, 10) || 8000

const BACKUP_WINDOW_HOURS = 26
const TOP_GUESTS_MAX = 8
const RRDDATA_POINTS = 60

// ── Ambang level (dihitung backend supaya UI tinggal mewarnai) ──
// Bulatkan 4 desimal dulu — pembagian float (mis. 0.7999999…) tidak boleh
// membuat ambang 80%/90% salah terbaca
function levelOf(usage) {
  if (!Number.isFinite(usage)) return null
  const u = Math.round(usage * 10000) / 10000
  if (u >= 0.9) return 'crit'
  if (u >= 0.8) return 'warn'
  return 'ok'
}

function isConfigured() {
  return BASE_URLS.length > 0 && TOKEN_ID && TOKEN_SECRET && CA_CERT_PATH
}

function loadCaCert() {
  // Dibaca ulang tiap build agent — murah dan tahan rotasi cert.
  if (!CA_CERT_PATH) throw cfgError()
  return fs.readFileSync(CA_CERT_PATH)
}

function cfgError() {
  const err = new Error('Konfigurasi Proxmox belum lengkap (PVE_API_URLS, PVE_TOKEN_ID, PVE_TOKEN_SECRET, PVE_CA_CERT_PATH)')
  err.code = 'PROXMOX_NOT_CONFIGURED'
  return err
}

function unreachableError(detail) {
  const err = new Error(`Proxmox tidak terjangkau: ${detail}`)
  err.code = 'PROXMOX_UNREACHABLE'
  return err
}

// ── HTTP ke Proxmox (https bawaan Node — tanpa dependency baru) ──
function pveRequest(baseUrl, path, caCert) {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl + '/api2/json' + path)
    const req = https.request({
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: 'GET',
      ca: caCert,
      // CA Proxmox WAJIB diverifikasi — jangan pernah rejectUnauthorized:false
      servername: url.hostname,
      timeout: TIMEOUT_MS,
      headers: {
        // Format auth API token Proxmox (checklist handoff §5: grep PVEAPIToken)
        Authorization: `PVEAPIToken=${TOKEN_ID}=${TOKEN_SECRET}`,
      },
    }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => {
        if (res.statusCode !== 200) {
          // Log aman: URL tanpa query + status code saja — tanpa header/token
          return reject(new Error(`HTTP ${res.statusCode} ${baseUrl}${path.split('?')[0]}`))
        }
        try {
          const parsed = JSON.parse(body)
          resolve(parsed.data) // envelope Proxmox { data: ... }
        } catch (e) {
          reject(new Error(`Respons bukan JSON dari ${baseUrl}${path.split('?')[0]}`))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`Timeout ${TIMEOUT_MS}ms ${baseUrl}${path.split('?')[0]}`)))
    req.on('error', reject)
    req.end()
  })
}

/**
 * Pilih node Proxmox yang menjawab (failover berurutan). Return baseUrl
 * yang hidup — dipakai untuk SEMUA panggilan berikutnya.
 */
async function pickSource(caCert) {
  const errors = []
  for (const base of BASE_URLS) {
    try {
      await pveRequest(base, '/version', caCert)
      return base
    } catch (e) {
      errors.push(`${new URL(base).hostname}: ${e.message}`)
    }
  }
  throw unreachableError(errors.join('; '))
}

// ── Paralel per node; kegagalan satu panggilan tidak menggagalkan respons ──
async function fetchNodeData(base, caCert, nodeName, warnings) {
  const paths = {
    status  : `/nodes/${nodeName}/status`,
    rrddata : `/nodes/${nodeName}/rrddata?timeframe=hour&cf=AVERAGE`,
    tasks   : `/nodes/${nodeName}/tasks?typefilter=vzdump&limit=50`,
    disks   : `/nodes/${nodeName}/disks/list`,
    zfs     : `/nodes/${nodeName}/disks/zfs`,
  }
  const out = {}
  await Promise.all(Object.entries(paths).map(async ([key, path]) => {
    try {
      out[key] = await pveRequest(base, path, caCert)
    } catch (e) {
      out[key] = null
      warnings.push(`nodes/${nodeName}/${key}: ${e.message}`)
    }
  }))
  return out
}

// ═══════════════════════════════════════════
// KOMPOSISI RESPONS (pure — mudah diuji)
// ═══════════════════════════════════════════
function parseVmid(str) {
  const m = String(str || '').match(/(\d{2,7})/)
  return m ? parseInt(m[1], 10) : null
}

function parseLoadavg(v) {
  if (Array.isArray(v)) return v.map(Number).slice(0, 3)
  if (typeof v === 'string') return v.trim().split(/\s+/).map(Number).slice(0, 3)
  return null
}

function pveVersionShort(pveversion) {
  if (typeof pveversion !== 'string') return null
  return pveversion.split('/')[1] || null
}

function buildSummary({ clusterStatus, resources, nodeData, sourceUrl, nowMs, warnings }) {
  // ── Cluster (server tunggal: tidak ada entri type 'cluster' → null) ──
  const clusterEntry = clusterStatus.find(e => e.type === 'cluster') || null
  const nodeEntries = clusterStatus.filter(e => e.type === 'node')
  const cluster = {
    name: clusterEntry ? clusterEntry.name : null,
    quorate: clusterEntry ? !!clusterEntry.quorate : null,
    nodes_online: nodeEntries.filter(n => n.online).length,
    nodes_total: nodeEntries.length,
  }

  // Index resources per tipe
  const resNodes = resources.filter(r => r.type === 'node')
  const resByNode = new Map(resNodes.map(r => [r.node || r.name, r]))
  const allGuests = resources.filter(r => r.type === 'qemu' || r.type === 'lxc')
  const guests = allGuests.filter(r => r.template !== 1)
  // Peta nama untuk backup gagal — termasuk template (vmid backup bisa menunjuk template)
  const guestNameById = new Map(allGuests.map(g => [g.vmid, g.name]))

  // ── Nodes ──
  const nodes = nodeEntries.map((n) => {
    const name = n.node || n.name
    if (!n.online) {
      return { name, status: 'offline', uptime: null, pve_version: null, cpu: null,
        cpu_count: null, loadavg: null, mem_used: null, mem_total: null,
        mem_level: null, net_in_bps: null, net_out_bps: null }
    }
    const res = resByNode.get(name) || {}
    const detail = nodeData[name] || {}
    const statusDetail = detail.status || {}
    const rrd = Array.isArray(detail.rrddata) ? detail.rrddata.slice(-RRDDATA_POINTS) : []
    const memTotal = res.maxmem ?? statusDetail.memory?.total ?? null
    const memUsed = res.mem ?? statusDetail.memory?.used ?? null
    return {
      name,
      status: 'online',
      uptime: res.uptime ?? statusDetail.uptime ?? null,
      pve_version: pveVersionShort(statusDetail.pveversion),
      cpu: Number.isFinite(res.cpu) ? res.cpu : null,
      cpu_count: statusDetail.cpuinfo?.cpus ?? res.maxcpu ?? null,
      loadavg: parseLoadavg(statusDetail.loadavg),
      mem_used: memUsed,
      mem_total: memTotal,
      mem_level: levelOf(memTotal ? memUsed / memTotal : NaN),
      net_in_bps: rrd.map(v => v.netin ?? 0),
      net_out_bps: rrd.map(v => v.netout ?? 0),
    }
  })

  // ── Storage (shared muncul sekali per node → dedupe per nama storage) ──
  const storageSeen = new Set()
  const storage = []
  for (const r of resources.filter(r => r.type === 'storage')) {
    const name = r.storage
    const shared = !!r.shared
    const dedupeKey = shared ? `shared:${name}` : `node:${r.node}/${name}`
    if (storageSeen.has(dedupeKey)) continue
    storageSeen.add(dedupeKey)
    const total = r.maxdisk ?? 0
    const used = r.disk ?? 0
    // Bulatkan 4 desimal sebelum level — pembagian float (0.7999999…)
    // tidak boleh jatuh ke level yang salah di ambang 80%/90%
    const usage = total > 0 ? Math.round((used / total) * 10000) / 10000 : 0
    storage.push({
      id: name,
      type: r.plugintype || r.type || null,
      shared,
      node: r.node,
      used,
      total,
      usage,
      level: levelOf(usage),
      status: r.status === 'available' ? 'available' : 'unavailable',
    })
  }

  // ── Guests ──
  const runningGuests = guests.filter(g => g.status === 'running')
  const stoppedGuests = guests.filter(g => g.status !== 'running')
  const top = [...runningGuests]
    .sort((a, b) => (b.cpu - a.cpu) || ((b.mem ?? 0) - (a.mem ?? 0)))
    .slice(0, TOP_GUESTS_MAX)
    .map(g => ({
      vmid: g.vmid, name: g.name, type: g.type, node: g.node,
      status: 'running', cpu: g.cpu ?? 0,
      mem_used: g.mem ?? null, mem_total: g.maxmem ?? null, uptime: g.uptime ?? null,
    }))
  const byType = (t) => {
    const list = guests.filter(g => g.type === t)
    return { running: list.filter(g => g.status === 'running').length, total: list.length }
  }

  // ── Backup (task vzdump 26 jam terakhir, semua node) ──
  const windowStart = nowMs - BACKUP_WINDOW_HOURS * 60 * 60 * 1000
  let backupOk = 0
  let backupFailed = 0
  let lastStarted = null
  const failedGuests = []
  for (const [nodeName, detail] of Object.entries(nodeData)) {
    if (!Array.isArray(detail.tasks)) continue
    for (const t of detail.tasks) {
      const startedMs = (t.starttime || 0) * 1000
      if (!startedMs || startedMs < windowStart) continue
      if (!lastStarted || startedMs > lastStarted) lastStarted = startedMs
      // Task yang masih berjalan belum punya endtime/status — jangan
      // dihitung gagal (backup jam 02:00 yang sedang jalan bukan alarm).
      if (!t.endtime || !t.status) continue
      // "WARNINGS: n" = backup selesai dengan peringatan, bukan gagal
      const ok = t.status === 'OK' || /^WARNINGS/i.test(t.status)
      if (ok) backupOk += 1
      else {
        backupFailed += 1
        const vmid = parseVmid(t.id)
        // Bentuk item = kontrak fixture: {vmid, name, error} — tanpa field lain
        failedGuests.push({
          vmid: vmid ?? null,
          name: vmid != null ? (guestNameById.get(vmid) || String(vmid)) : null,
          error: t.status || 'unknown',
        })
      }
    }
  }

  // ── Disk & ZFS ──
  let disksTotal = 0
  let disksFailed = 0
  let disksUnknown = 0
  const diskIssues = []
  const zfsPools = []
  for (const [nodeName, detail] of Object.entries(nodeData)) {
    if (Array.isArray(detail.disks)) {
      for (const d of detail.disks) {
        disksTotal += 1
        const health = d.health || 'UNKNOWN'
        // smartctl: ATA/NVMe melapor "PASSED", SAS melapor "OK"
        if (health === 'PASSED' || health === 'OK') {
          // wearout: persen sisa umur (0–100); hanya SSD smart yang punya nilai
          if (Number.isFinite(d.wearout) && d.wearout <= 10) {
            diskIssues.push({ node: nodeName, disk: d.devpath || d.name || d.model || null,
              health, wearout: d.wearout })
          }
        } else if (health === 'UNKNOWN') {
          disksUnknown += 1
        } else {
          disksFailed += 1
          diskIssues.push({ node: nodeName, disk: d.devpath || d.name || d.model || null,
            health, wearout: d.wearout ?? null })
        }
      }
    }
    if (Array.isArray(detail.zfs)) {
      for (const p of detail.zfs) {
        zfsPools.push({ node: nodeName, name: p.name, health: p.health || 'UNKNOWN' })
      }
    }
  }

  return {
    fetched_at: toIsoWib(nowMs),
    stale: false,
    source_url: sourceUrl,
    cluster,
    nodes,
    storage,
    guests: {
      running: runningGuests.length,
      total: guests.length,
      qemu: byType('qemu'),
      lxc: byType('lxc'),
      top,
      stopped: stoppedGuests.map(g => ({ vmid: g.vmid, name: g.name, type: g.type, node: g.node })),
    },
    backup: {
      window_hours: BACKUP_WINDOW_HOURS,
      last_started_at: lastStarted ? toIsoWib(lastStarted) : null,
      ok: backupOk,
      failed: backupFailed,
      failed_guests: failedGuests,
    },
    disks: {
      summary: { total: disksTotal, failed: disksFailed, unknown: disksUnknown },
      zfs_pools: zfsPools,
      issues: diskIssues,
    },
    warnings,
  }
}

// ═══════════════════════════════════════════
// ORKESTRASI + CACHE
// ═══════════════════════════════════════════
let cache = { at: 0, data: null }
let inflight = null

async function collectSummary() {
  const caCert = loadCaCert()
  const sourceUrl = await pickSource(caCert) // failover di sini; sisanya langsung ke node ini
  const warnings = []

  // Tanpa /cluster/status tidak ada daftar node sama sekali — respons kosong
  // ("0/0 node") menyesatkan, jadi gagal di sini diperlakukan seperti Proxmox
  // tak terjangkau (cache lama → stale:true, belum ada cache → 503).
  const clusterStatus = await pveRequest(sourceUrl, '/cluster/status', caCert)
    .catch((e) => { throw unreachableError(`cluster/status: ${e.message}`) })
  const resources = await pveRequest(sourceUrl, '/cluster/resources', caCert)
    .catch((e) => { warnings.push(`cluster/resources: ${e.message}`); return [] })

  const nodeNames = clusterStatus
    .filter(e => e.type === 'node' && e.online)
    .map(e => e.node || e.name)

  const entries = await Promise.all(
    nodeNames.map(name => fetchNodeData(sourceUrl, caCert, name, warnings))
  )
  const nodeData = {}
  nodeNames.forEach((name, i) => { nodeData[name] = entries[i] })

  return buildSummary({ clusterStatus, resources, nodeData, sourceUrl, nowMs: Date.now(), warnings })
}

async function getSummary() {
  if (!isConfigured()) throw cfgError()

  const now = Date.now()
  if (cache.data && now - cache.at < CACHE_TTL_MS) return cache.data
  if (inflight) return inflight

  inflight = (async () => {
    try {
      const data = await collectSummary()
      cache = { at: Date.now(), data }
      return data
    } catch (err) {
      // Proxmox tak terjangkau: ada cache lama → data lama + stale:true
      if (cache.data) return { ...cache.data, stale: true }
      throw err
    } finally {
      inflight = null
    }
  })()
  return inflight
}

module.exports = {
  getSummary, buildSummary, levelOf, parseVmid, parseLoadavg, pveVersionShort,
  isConfigured, BACKUP_WINDOW_HOURS, TOP_GUESTS_MAX,
}
