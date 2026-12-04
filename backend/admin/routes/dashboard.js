'use strict';

// Admin routes for the dashboard (behind the session; see server.js). Both are read-only.
//
//   GET /dashboard         → the numbers (admin/lib/dashboard-stats.js documents the shape)
//   GET /dashboard/health  → { checkedAt, items: [{ key, label, state, detail }] }
//                            (admin/lib/health-probes.js). `?fresh=1` skips its 15 s cache; the UI
//                            sends it only for the Refresh button, not for timer polls.
// Nothing here writes, restarts or reaches an address a request supplied.

const express = require('express');
const { requireSession } = require('../lib/middleware');
const { asyncRoute } = require('../../lib/http-guards');

function makeDashboardRoutes({ dashboard, health }) {
  const router = express.Router({ caseSensitive: true, strict: true });

  router.get('/dashboard', requireSession, (req, res) => {
    res.json(dashboard.stats());
  });

  router.get('/dashboard/health', requireSession, asyncRoute(async (req, res) => {
    res.json(await health.check({ fresh: req.query.fresh === '1' }));
  }));

  return router;
}

module.exports = { makeDashboardRoutes };
