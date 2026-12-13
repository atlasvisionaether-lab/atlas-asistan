'use strict';

/**
 * Ödeme sayfası betik izleme (panel).
 *
 *   GET    /api/panel/payment-pages
 *            → { plan, limit, intervalHours, pages: [{ id, url, label, ..., scripts: [...] }] }
 *   POST   /api/panel/payment-pages { action: 'add', url, label? }
 *   POST   /api/panel/payment-pages { action: 'approve', pageId, ids: [..], justification }
 *   POST   /api/panel/payment-pages { action: 'recheck', pageId }      (sayfa başına 15 dk'da bir)
 *   DELETE /api/panel/payment-pages { pageId }
 *
 * Sahiplik filtresi her sorgunun İÇİNDE (user_id=eq.…). Plan her istekte
 * yeniden okunur (_lib/entitlement.js); plan düşerse yeni sayfa eklenemez,
 * eskiler panelde görünmeye devam eder ama zamanlanmış koşu durur.
 * Mantık _lib/payscript-monitor.js'te.
 */

const db = require('../_lib/db.js');
const auth = require('../_lib/auth.js');
const entitlement = require('../_lib/entitlement.js');
const psm = require('../_lib/payscript-monitor.js');

/* Kullanıcının düzeltebileceği hatalar 4xx; geri kalanı hedefe ulaşılamadı. */
const STATUS = {
  plan_required: 403, ownership_required: 403, limit_reached: 409, already_added: 409,
  invalid_url: 400, https_required: 400, justification_required: 400, justification_too_long: 400,
  nothing_selected: 400, not_found: 404, too_soon: 429, invalid_action: 400
};

function body(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  return b && typeof b === 'object' ? b : {};
}

function fail(res, r) {
  const status = STATUS[r.code] || 502;
  const err = { code: r.code || 'failed' };
  if (r.limit) err.limit = r.limit;
  return res.status(status).json({ error: err });
}

function view(page) {
  return {
    id: page.id, url: page.url, domain: page.domain, label: page.label,
    baselineAt: page.baseline_at, lastCheckedAt: page.last_checked_at,
    lastStatus: page.last_status, failCount: page.fail_count || 0,
    csp: page.csp || {}, summary: page.summary || {}, createdAt: page.created_at,
    scripts: (page.scripts || []).map(function (s) {
      return {
        id: s.id, kind: s.kind, src: s.src, host: s.host, party: s.party, provider: s.provider,
        hash: s.hash, bytes: s.bytes, preview: s.preview, sriPresent: s.sri_present, sriValid: s.sri_valid,
        status: s.status, justification: s.justification, firstSeenAt: s.first_seen_at,
        lastSeenAt: s.last_seen_at, changedAt: s.changed_at, approvedAt: s.approved_at
      };
    })
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (['GET', 'POST', 'DELETE'].indexOf(req.method) === -1) {
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: { code: 'method_not_allowed' } });
  }
  if (!db.isConfigured() || !auth.isConfigured()) {
    return res.status(503).json({ error: { code: 'panel_unavailable' } });
  }
  const user = await auth.resolveUser(req, res);
  if (!user) return res.status(401).json({ error: { code: 'auth_required' } });
  const plan = await entitlement.planFor({ userId: user.id });

  try {
    if (req.method === 'GET') {
      const pages = await psm.listPages(user.id);
      return res.status(200).json({
        plan: plan, limit: psm.limitFor(plan), intervalHours: psm.intervalFor(plan),
        pages: pages.map(view)
      });
    }

    const b = body(req);
    if (req.method === 'DELETE') {
      const r = await psm.removePage(user.id, b.pageId);
      return r.ok ? res.status(200).json({ ok: true }) : fail(res, r);
    }

    let r;
    if (b.action === 'add') r = await psm.addPage(user, plan, b.url, b.label);
    else if (b.action === 'approve') r = await psm.approve(user.id, b.pageId, b.ids, b.justification);
    else if (b.action === 'recheck') {
      /* Plan düştüyse elle koşu da yok: izleme ücretli bir hizmet. */
      if (!psm.limitFor(plan)) r = { ok: false, code: 'plan_required' };
      else r = await psm.recheck(user.id, b.pageId);
    } else r = { ok: false, code: 'invalid_action' };

    if (!r.ok) return fail(res, r);
    return res.status(200).json(r);
  } catch (err) {
    /* Tablo yoksa (göç 014 uygulanmadı) boş liste değil, açık hata. */
    if (console && console.error) console.error('payment-pages failed:', err.message);
    return res.status(503).json({ error: { code: 'payment_pages_unavailable' } });
  }
};
