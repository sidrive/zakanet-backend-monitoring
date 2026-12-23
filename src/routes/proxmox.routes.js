const express = require('express')
const router = express.Router()
const proxmox = require('../services/proxmox.service')

// Kontrak: docs/handoff/kiosk-data-api.md §1 (repo omni-invest-dashboard).
// Read-only — token PVEAuditor di Proxmox memang tidak punya izin tulis, dan
// tidak boleh ada endpoint yang meneruskan aksi (start/stop VM).
// GET sengaja tanpa apiKeyAuth — sama seperti GET /api/clients: dashboard
// kiosk read-only harus bisa baca tanpa key (lihat catatan di
// client.routes.js & middleware/apiKeyAuth.js). CORS global di app.js.
router.get('/summary', async (req, res) => {
  try {
    const data = await proxmox.getSummary()
    return res.json({ success: true, data })
  } catch (err) {
    if (err.code === 'PROXMOX_NOT_CONFIGURED') {
      return res.status(503).json({
        success: false,
        error: 'PROXMOX_NOT_CONFIGURED',
        message: err.message,
      })
    }
    if (err.code === 'PROXMOX_UNREACHABLE') {
      return res.status(503).json({
        success: false,
        error: 'PROXMOX_UNREACHABLE',
        message: err.message,
      })
    }
    console.error('[PROXMOX_ERROR]', err.message)
    return res.status(500).json({ success: false, message: 'internal error' })
  }
})

module.exports = router
