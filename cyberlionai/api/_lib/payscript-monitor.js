'use strict';

/**
 * Ödeme sayfası betik izleme — kayıt, karşılaştırma ve uyarı.
 * Envanterin kendisi _lib/payscript.js'te; burası onu veritabanına bağlar.
 *
 * AKIŞ
 *
 *   addPage     müşteri ödeme sayfasının adresini kaydeder; ilk koşu TABAN
 *               ÇİZGİSİ olur: betikler `pending` (onay bekliyor) yazılır,
 *               uyarı üretilmez.
 *   checkPage   sonraki koşular: yeni betik, içeriği değişen dış betik ve
 *               değişen güvenlik başlığı `script_change` uyarısı üretir.
 *               Değişen betik yeniden `pending` olur: 6.4.3 her betiğin
 *               onaylı olmasını istiyor, içeriği değişen betik artık
 *               onaylanan betik değil.
 *   approve     müşteri betik(ler)i gerekçesiyle onaylar.
 *   runDue      5 dakikalık tick'ten: zamanı gelen sayfalardan birkaçını koşar.
 *
 * PLAN
 *
 *   Pro         1 sayfa, 24 saatte bir
 *   Enterprise  10 sayfa, 6 saatte bir
 *   Free        izleme yok (ücretsiz araç tek seferlik kontrol yapar)
 *
 * PCI DSS 11.6.1 en az haftada bir kontrol istiyor; ikisi de bunun üstünde.
 *
 * HANGİ ADRES
 *
 * Sayfanın alan adı, hesabın aboneliğindeki alan adıyla aynı kayıtlı alan
 * adında olmalı ya da hesap o alan adını doğrulamış olmalı. Başkasının ödeme
 * sayfasını "izleyip" değişikliklerini takip etmek bu ürünün işi değil.
 */

const crypto = require('node:crypto');
const db = require('./db.js');
const store = require('./store.js');
const payscript = require('./payscript.js');
const ownership = require('./ownership.js');
const { normalizeTarget } = require('./guard.js');
const { registrableDomain } = require('./dnssec.js');

const LIMITS = { free: 0, pro: 1, enterprise: 10 };
const INTERVAL_HOURS = { pro: 24, enterprise: 6 };
const RECHECK_LOCK_SECONDS = 15 * 60;
const JUSTIFICATION_MAX = 300;
const LABEL_MAX = 80;

function limitFor(plan) { return Object.prototype.hasOwnProperty.call(LIMITS, plan) ? LIMITS[plan] : 0; }
function intervalFor(plan) { return INTERVAL_HOURS[plan] || null; }

function q(v) { return encodeURIComponent(v); }

/* ------------------------------------------------------------------
   Saf yardımcılar
   ------------------------------------------------------------------ */

/** Başlık değerlerinin özeti: ham değer saklanmıyor (bkz. göç 014). */
function headersHash(headers) {
  const out = {};
  payscript.SECURITY_HEADERS.forEach(function (h) {
    out[h] = headers && headers[h] ? crypto.createHash('sha256').update(String(headers[h])).digest('hex').slice(0, 32) : null;
  });
  return out;
}

/** Envanter betiğini tablo satırına çevirir. */
function scriptRow(s, page, nowIso) {
  return {
    page_id: page.id,
    user_id: page.user_id,
    key: String(s.key).slice(0, 2100),
    kind: s.kind,
    src: s.src ? String(s.src).slice(0, 2100) : null,
    host: s.host || null,
    party: s.party === 'first' ? 'first' : 'third',
    provider: s.provider || null,
    hash: s.hash || null,
    bytes: typeof s.bytes === 'number' ? s.bytes : null,
    preview: s.preview ? String(s.preview).slice(0, 120) : null,
    sri_present: !!s.integrity,
    sri_valid: typeof s.sriValid === 'boolean' ? s.sriValid : null,
    first_seen_at: nowIso,
    last_seen_at: nowIso
  };
}

/** Uyarının `data`sı: kısa ve kişisel veri taşımayan. Saf. */
function alertData(page, diff, changedHeaders) {
  function brief(s) { return { host: s.host || null, kind: s.kind, provider: s.provider || null }; }
  return {
    pageId: page.id,
    url: page.url,
    added: diff.added.length,
    changed: diff.changed.length,
    removed: diff.removed.length,
    headers: changedHeaders.slice(0, 7),
    first: (diff.changed[0] || diff.added[0])
      ? ((diff.changed[0] || diff.added[0]).host || 'inline') : (changedHeaders[0] || null),
    items: diff.changed.concat(diff.added).slice(0, 5).map(brief)
  };
}

/** Uyarı önemi: eklenen ya da değişen betik kritik; yalnız kaldırma/başlık uyarı. */
function alertSeverity(diff, changedHeaders) {
  if (diff.added.length || diff.changed.length) return 'critical';
  if (changedHeaders.length) return 'warning';
  return 'info';
}

/* ------------------------------------------------------------------
   Yetki: bu hesap bu adresi izleyebilir mi
   ------------------------------------------------------------------ */

async function activeSubscriptions(userId, dbx) {
  const rows = await (dbx || db).request('cl_subscriptions?user_id=eq.' + q(userId)
    + '&active=is.true&select=plan,domain&limit=20');
  return Array.isArray(rows) ? rows : [];
}

/**
 * @returns {Promise<{ok: true, url: URL, host: string} | {ok: false, code}>}
 */
async function validateUrl(userId, rawUrl, deps) {
  const d = deps || {};
  const t = normalizeTarget(rawUrl);
  if (t.error) return { ok: false, code: 'invalid_url' };
  if (t.url.protocol !== 'https:') return { ok: false, code: 'https_required' };
  const host = t.host.toLowerCase();
  const reg = registrableDomain(host);
  if (!reg) return { ok: false, code: 'invalid_url' };
  const subs = d.subscriptions || await activeSubscriptions(userId, d.db);
  const bySub = subs.some(function (s) { return s.domain && registrableDomain(s.domain) === reg; });
  const verified = bySub ? true : await (d.isVerified || ownership.isVerified)(userId, host);
  if (!verified) return { ok: false, code: 'ownership_required' };
  t.url.hash = '';
  return { ok: true, url: t.url, host: host };
}

/* ------------------------------------------------------------------
   Okuma
   ------------------------------------------------------------------ */

async function listPages(userId, dbx) {
  const x = dbx || db;
  const pages = await x.request('cl_payment_pages?user_id=eq.' + q(userId)
    + '&select=id,domain,url,label,baseline_at,last_checked_at,last_status,fail_count,csp,summary,created_at'
    + '&order=created_at.asc&limit=50');
  const list = Array.isArray(pages) ? pages : [];
  if (!list.length) return [];
  const scripts = await x.request('cl_payment_scripts?user_id=eq.' + q(userId)
    + '&page_id=in.(' + list.map(function (p) { return q(p.id); }).join(',') + ')'
    + '&status=neq.removed'
    + '&select=id,page_id,kind,src,host,party,provider,hash,bytes,preview,sri_present,sri_valid,status,justification,first_seen_at,last_seen_at,changed_at,approved_at'
    + '&order=first_seen_at.asc&limit=1000');
  const byPage = {};
  (Array.isArray(scripts) ? scripts : []).forEach(function (s) {
    (byPage[s.page_id] = byPage[s.page_id] || []).push(s);
  });
  return list.map(function (p) { return Object.assign({}, p, { scripts: byPage[p.id] || [] }); });
}

async function getPage(userId, pageId, dbx) {
  if (!/^[0-9a-f-]{36}$/i.test(String(pageId || ''))) return null;
  const rows = await (dbx || db).request('cl_payment_pages?id=eq.' + q(pageId) + '&user_id=eq.' + q(userId)
    + '&select=*&limit=1');
  return rows && rows[0] ? rows[0] : null;
}

/* ------------------------------------------------------------------
   Koşu
   ------------------------------------------------------------------ */

/**
 * Tek sayfanın kontrolü. İlk başarılı koşu taban çizgisidir (uyarı yok).
 * @param page  cl_payment_pages satırı
 * @param deps  { db, inventory, raise, now }
 * @returns {Promise<{ok, code?, baseline?, diff?, alerted?}>}
 */
async function checkPage(page, deps) {
  const d = deps || {};
  const x = d.db || db;
  const now = d.now ? d.now() : Date.now();
  const nowIso = new Date(now).toISOString();
  const inv = await (d.inventory || payscript.inventoryPage)(page.url, d.budgetMs ? { budgetMs: d.budgetMs } : {});

  if (!inv.ok) {
    await x.request('cl_payment_pages?id=eq.' + q(page.id), {
      method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
      body: { last_checked_at: nowIso, last_status: String(inv.code || 'failed').slice(0, 40).replace(/[^a-z0-9_]/g, '_'),
        fail_count: (page.fail_count || 0) + 1 }
    });
    return { ok: false, code: inv.code };
  }

  const known = await x.request('cl_payment_scripts?page_id=eq.' + q(page.id)
    + '&select=id,key,kind,hash,status&limit=1000');
  const knownList = Array.isArray(known) ? known : [];
  const baseline = !page.baseline_at;
  const diff = payscript.diffInventory(knownList, inv.scripts);
  const hh = headersHash(inv.headers);
  /* Taban çizgisinde başlık karşılaştırması yok: önceki özet boş. */
  const changedHeaders = baseline ? [] : payscript.headersChanged(page.headers_hash && Object.keys(page.headers_hash).length ? page.headers_hash : null, hh);
  const byKey = {};
  knownList.forEach(function (k) { byKey[k.key] = k; });

  /* Yeni betikler (kaldırılmış bir betik geri geldiyse de bu yol: pending'e döner). */
  for (const s of diff.added) {
    const prev = byKey[s.key];
    if (prev) {
      await x.request('cl_payment_scripts?id=eq.' + q(prev.id), {
        method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
        body: Object.assign(scriptRow(s, page, nowIso), { first_seen_at: undefined, status: 'pending',
          justification: null, approved_at: null, changed_at: nowIso })
      });
    } else {
      await x.request('cl_payment_scripts', {
        method: 'POST', headers: { 'Prefer': 'return=minimal' },
        body: Object.assign(scriptRow(s, page, nowIso), { status: 'pending' })
      });
    }
  }
  /* İçeriği değişen dış betik: onay düşer. */
  for (const s of diff.changed) {
    await x.request('cl_payment_scripts?id=eq.' + q(byKey[s.key].id), {
      method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
      body: { hash: s.hash, bytes: typeof s.bytes === 'number' ? s.bytes : null, src: s.src,
        sri_present: !!s.integrity, sri_valid: typeof s.sriValid === 'boolean' ? s.sriValid : null,
        status: 'pending', justification: null, approved_at: null, changed_at: nowIso, last_seen_at: nowIso }
    });
  }
  /* Önceki koşuda indirilemeyen (özeti boş) dış betiğin özeti ilk kez alındı:
     bu bir değişiklik değil, eksik ölçümün tamamlanması. */
  for (const s of diff.unchanged) {
    const k = byKey[s.key];
    if (k && !k.hash && s.hash) {
      await x.request('cl_payment_scripts?id=eq.' + q(k.id), {
        method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
        body: { hash: s.hash, bytes: typeof s.bytes === 'number' ? s.bytes : null,
          sri_valid: typeof s.sriValid === 'boolean' ? s.sriValid : null }
      });
    }
  }
  /* Görülenlerin son görülme zamanı; özeti alınamamış dış betiğin eski özeti korunur. */
  const seenIds = diff.unchanged.map(function (s) { return byKey[s.key] && byKey[s.key].id; }).filter(Boolean);
  if (seenIds.length) {
    await x.request('cl_payment_scripts?id=in.(' + seenIds.join(',') + ')', {
      method: 'PATCH', headers: { 'Prefer': 'return=minimal' }, body: { last_seen_at: nowIso }
    });
  }
  const removedIds = diff.removed.map(function (k) { return k.id; }).filter(Boolean);
  if (removedIds.length) {
    await x.request('cl_payment_scripts?id=in.(' + removedIds.join(',') + ')', {
      method: 'PATCH', headers: { 'Prefer': 'return=minimal' }, body: { status: 'removed', changed_at: nowIso }
    });
  }

  await x.request('cl_payment_pages?id=eq.' + q(page.id), {
    method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
    body: {
      last_checked_at: nowIso, last_status: 'ok', fail_count: 0,
      baseline_at: page.baseline_at || nowIso,
      headers_hash: hh, csp: inv.csp || {},
      summary: { counts: inv.counts, findings: inv.findings, skipped: inv.skipped || 0, finalUrl: inv.finalUrl }
    }
  });

  let alerted = false;
  if (!baseline && (diff.added.length || diff.changed.length || diff.removed.length || changedHeaders.length)) {
    const data = alertData(page, diff, changedHeaders);
    const key = 'ps:' + page.id + ':' + crypto.createHash('sha256')
      .update(JSON.stringify([diff.added.map(function (s) { return s.key; }),
        diff.changed.map(function (s) { return s.key + s.hash; }),
        diff.removed.map(function (s) { return s.key; }), changedHeaders]))
      .digest('hex').slice(0, 24);
    const raise = d.raise || require('./monitor.js').raise;
    alerted = await raise({ userId: page.user_id, domain: page.domain }, 'script_change',
      alertSeverity(diff, changedHeaders), data, key, 2 * 86400);
  }
  return { ok: true, baseline: baseline, alerted: alerted,
    diff: { added: diff.added.length, changed: diff.changed.length, removed: diff.removed.length, headers: changedHeaders.length } };
}

/** Yeni sayfa: plan sınırı, yetki, kayıt ve taban çizgisi koşusu. */
async function addPage(user, plan, rawUrl, label, deps) {
  const d = deps || {};
  const x = d.db || db;
  const limit = limitFor(plan);
  if (!limit) return { ok: false, code: 'plan_required' };
  const v = await validateUrl(user.id, rawUrl, d);
  if (!v.ok) return v;
  const existing = await x.request('cl_payment_pages?user_id=eq.' + q(user.id) + '&select=id,url&limit=50');
  const list = Array.isArray(existing) ? existing : [];
  if (list.some(function (p) { return p.url === v.url.href; })) return { ok: false, code: 'already_added' };
  if (list.length >= limit) return { ok: false, code: 'limit_reached', limit: limit };
  const clean = typeof label === 'string' ? label.replace(/[\u0000-\u001f]/g, '').trim().slice(0, LABEL_MAX) : '';
  const rows = await x.request('cl_payment_pages?select=*', {
    method: 'POST', headers: { 'Prefer': 'return=representation' },
    body: { user_id: user.id, domain: v.host, url: v.url.href, label: clean || null }
  });
  const page = rows && rows[0];
  if (!page) return { ok: false, code: 'save_failed' };
  const first = await checkPage(page, d);
  return { ok: true, pageId: page.id, check: first };
}

/** Betikleri gerekçesiyle onaylar. Yalnız bu hesabın, bu sayfanın betikleri. */
async function approve(userId, pageId, ids, justification, dbx) {
  const x = dbx || db;
  const why = typeof justification === 'string' ? justification.replace(/[\u0000-\u001f]/g, ' ').trim() : '';
  if (why.length < 3) return { ok: false, code: 'justification_required' };
  if (why.length > JUSTIFICATION_MAX) return { ok: false, code: 'justification_too_long' };
  const clean = (Array.isArray(ids) ? ids : []).map(function (i) { return parseInt(i, 10); })
    .filter(function (i) { return Number.isInteger(i) && i > 0; }).slice(0, 200);
  if (!clean.length) return { ok: false, code: 'nothing_selected' };
  const page = await getPage(userId, pageId, x);
  if (!page) return { ok: false, code: 'not_found' };
  await x.request('cl_payment_scripts?page_id=eq.' + q(page.id) + '&user_id=eq.' + q(userId)
    + '&status=eq.pending&id=in.(' + clean.join(',') + ')', {
    method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
    body: { status: 'approved', justification: why, approved_at: new Date().toISOString() }
  });
  return { ok: true };
}

async function removePage(userId, pageId, dbx) {
  const x = dbx || db;
  const page = await getPage(userId, pageId, x);
  if (!page) return { ok: false, code: 'not_found' };
  await x.request('cl_payment_pages?id=eq.' + q(page.id) + '&user_id=eq.' + q(userId), {
    method: 'DELETE', headers: { 'Prefer': 'return=minimal' }
  });
  return { ok: true };
}

/** Elle yeniden kontrol: sayfa başına 15 dakikada bir. */
async function recheck(userId, pageId, deps) {
  const d = deps || {};
  const page = await getPage(userId, pageId, d.db);
  if (!page) return { ok: false, code: 'not_found' };
  if (store.isConfigured()) {
    let ok = true;
    try { ok = await store.setOnce('cl:ps:recheck:' + page.id, RECHECK_LOCK_SECONDS); } catch (err) { ok = true; }
    if (!ok) return { ok: false, code: 'too_soon' };
  }
  return Object.assign({ pageId: page.id }, await checkPage(page, d));
}

/* ------------------------------------------------------------------
   Zamanlanmış koşu (tick)
   ------------------------------------------------------------------ */

/**
 * Zamanı gelen sayfalardan en çok `n` tanesini koşar. Plan o an okunur:
 * aboneliği biten hesabın sayfası atlanır (silinmez; abonelik dönerse devam).
 */
async function runDue(n, deps) {
  const d = deps || {};
  const x = d.db || db;
  const now = d.now ? d.now() : Date.now();
  const minInterval = Math.min(INTERVAL_HOURS.pro, INTERVAL_HOURS.enterprise);
  const cutoff = new Date(now - minInterval * 3600 * 1000).toISOString();
  const rows = await x.request('cl_payment_pages?or=(last_checked_at.is.null,last_checked_at.lt.' + q(cutoff) + ')'
    + '&select=*&order=last_checked_at.asc.nullsfirst&limit=40');
  const candidates = Array.isArray(rows) ? rows : [];
  if (!candidates.length) return [];

  const users = Array.from(new Set(candidates.map(function (p) { return p.user_id; })));
  const subs = await x.request('cl_subscriptions?active=is.true&user_id=in.(' + users.map(q).join(',') + ')'
    + '&select=user_id,plan&limit=500');
  const planOf = {};
  (Array.isArray(subs) ? subs : []).forEach(function (s) {
    if (s.plan === 'enterprise' || !planOf[s.user_id]) planOf[s.user_id] = s.plan;
  });

  const out = [];
  for (const p of candidates) {
    if (out.length >= n) break;
    const plan = planOf[p.user_id];
    const hours = intervalFor(plan);
    if (!hours) continue;
    if (p.last_checked_at && Date.parse(p.last_checked_at) > now - hours * 3600 * 1000) continue;
    if (store.isConfigured()) {
      let claimed = true;
      try { claimed = await store.setOnce('cl:ps:run:' + p.id, 30 * 60); } catch (err) { claimed = true; }
      if (!claimed) continue;
    }
    try {
      out.push(Object.assign({ pageId: p.id }, await checkPage(p, d)));
    } catch (err) {
      out.push({ pageId: p.id, ok: false, code: String(err && err.message || 'failed').slice(0, 40) });
    }
  }
  return out;
}

module.exports = {
  LIMITS, INTERVAL_HOURS, limitFor, intervalFor,
  headersHash, scriptRow, alertData, alertSeverity,
  validateUrl, listPages, getPage, checkPage, addPage, approve, removePage, recheck, runDue
};
