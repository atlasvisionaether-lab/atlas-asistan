'use strict';

/**
 * Ödeme sayfası betik envanteri — PCI DSS 4.0 gereksinim 6.4.3 ve 11.6.1.
 *
 * NE İÇİN
 *
 * Kart bilgisi çalan saldırıların (Magecart / "web skimming") çoğu ödeme
 * sayfasına tek bir yabancı betik ekler ya da var olan bir betiğin içeriğini
 * değiştirir. Kart formu iyzico'nun barındırılan sayfasında olsa bile, o
 * forma giden sayfadaki bir betik kullanıcıyı sahte bir forma yönlendirebilir.
 * PCI DSS 4.0 bu yüzden iki şey istiyor:
 *
 *   6.4.3   Ödeme sayfasındaki her betiğin envanteri, gerekçesi ve onayı;
 *           betiklerin bütünlüğünün doğrulanması.
 *   11.6.1  Ödeme sayfasındaki betiklerde ve güvenlikle ilgili HTTP
 *           başlıklarında yetkisiz değişikliğin en az haftada bir tespiti.
 *
 * NE YAPIYOR
 *
 *   1. Sayfayı SSRF kapısından (scanner.guardedFetch) geçerek indirir.
 *   2. HTML'deki <script> etiketlerini çıkarır: dış betikler (src) ve satır
 *      içi betikler.
 *   3. Her dış betiği indirip içeriğinin SHA-256 özetini alır; SRI
 *      (integrity) etiketi varsa geçerli olup olmadığını hesaplar.
 *   4. CSP ve güvenlik başlıklarını özetler.
 *
 * Saf kısımlar (ayrıştırma, sınıflandırma, karşılaştırma) ağdan ayrı:
 * tools/payscript-test.js onları ağsız sınar.
 *
 * NE YAPMIYOR (müşteriye de böyle söylenir)
 *
 * Tarayıcı çalıştırmıyor. Sayfa yüklendikten SONRA başka bir betiğin
 * eklediği betikler (ör. Google Tag Manager'ın yüklediği etiketler) HTML'de
 * olmadığı için görünmez; GTM'in kendisi görünür ve içeriği değişirse uyarı
 * verilir. Tam görünürlük için CSP raporlaması önerilir. "Tüm betikleri
 * görüyoruz" demek yanlış bir güvence olurdu.
 */

const crypto = require('node:crypto');
const { normalizeTarget } = require('./guard.js');
const { registrableDomain } = require('./dnssec.js');

const MAX_PAGE_BYTES = 1024 * 1024;        // 1 MB
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;  // 2 MB: üstü kırpılır, özet kırpılmış içerikten
const MAX_EXTERNAL = 25;                   // sayfa başına indirilen dış betik
const PARALLEL = 5;
const DEFAULT_BUDGET_MS = 35000;           // tüm dış betikler için süre bütçesi

/* Çalıştırılabilir betik türleri. Diğerleri (ld+json, şablon, speculationrules)
   veri bloğudur: kod çalıştırmaz, envantere girmez, yalnız sayılır. */
const JS_TYPES = ['', 'text/javascript', 'application/javascript', 'module', 'text/ecmascript',
  'application/ecmascript', 'application/x-javascript', 'text/jscript'];

/* Bilinen sağlayıcılar: ad yalnızca okunabilirlik için. Bilinen bir
   sağlayıcı GÜVENLİ demek değildir; onay yine müşterinin. */
const PROVIDERS = [
  ['iyzipay.com', 'iyzico'], ['iyzico.com', 'iyzico'], ['paytr.com', 'PayTR'],
  ['js.stripe.com', 'Stripe'], ['paypal.com', 'PayPal'], ['paypalobjects.com', 'PayPal'],
  ['googletagmanager.com', 'Google Tag Manager'], ['google-analytics.com', 'Google Analytics'],
  ['googleadservices.com', 'Google Ads'], ['googlesyndication.com', 'Google Ads'],
  ['doubleclick.net', 'Google Ads'], ['recaptcha.net', 'Google reCAPTCHA'],
  ['gstatic.com', 'Google'], ['google.com', 'Google'],
  ['connect.facebook.net', 'Meta Pixel'], ['analytics.tiktok.com', 'TikTok Pixel'],
  ['snap.licdn.com', 'LinkedIn Insight'], ['mc.yandex.ru', 'Yandex Metrica'],
  ['static.hotjar.com', 'Hotjar'], ['clarity.ms', 'Microsoft Clarity'],
  ['static.cloudflareinsights.com', 'Cloudflare Web Analytics'],
  ['challenges.cloudflare.com', 'Cloudflare Turnstile'],
  ['embed.tawk.to', 'Tawk.to'], ['client.crisp.chat', 'Crisp'], ['widget.intercom.io', 'Intercom'],
  ['cdn.onesignal.com', 'OneSignal'], ['cdn.shopify.com', 'Shopify'], ['myikas.com', 'ikas'],
  ['cdn.jsdelivr.net', 'jsDelivr (genel CDN)'], ['unpkg.com', 'unpkg (genel CDN)'],
  ['cdnjs.cloudflare.com', 'cdnjs (genel CDN)'], ['code.jquery.com', 'jQuery CDN']
];

/* Herkesin dosya yükleyebildiği genel CDN'ler: SRI olmadan buradan betik
   almak, tedarik zinciri saldırısına en açık durum. */
const PUBLIC_CDNS = ['cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com'];

/* 11.6.1'in "güvenlikle ilgili HTTP başlıkları". Değeri değişirse uyarı. */
const SECURITY_HEADERS = ['content-security-policy', 'content-security-policy-report-only',
  'strict-transport-security', 'x-frame-options', 'permissions-policy', 'referrer-policy',
  'x-content-type-options'];

/* ------------------------------------------------------------------
   Saf yardımcılar
   ------------------------------------------------------------------ */

function sha256Hex(data) { return crypto.createHash('sha256').update(data).digest('hex'); }

function decodeEntities(s) {
  return String(s).replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#0*39;/g, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
}

/** Etiket özniteliklerini küçük harfli adlarla nesneye çevirir. */
function parseAttrs(raw) {
  const out = {};
  const re = /([^\s=\/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(raw || '')) !== null) {
    const name = m[1].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(out, name)) continue;
    const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
    out[name] = decodeEntities(value);
  }
  return out;
}

/**
 * Satır içi betiği "aynı betik mi" sorusu için sadeleştirir: boşluklar
 * daraltılır, uzun belirteçler (oturum kimliği, nonce, zaman damgası) ve
 * sayılar sabitlenir. Her istekte değişen bir CSRF belirteci her gün yeni
 * betik uyarısı üretmesin diye.
 */
function normalizeInline(code) {
  return String(code)
    .replace(/\s+/g, ' ')
    .replace(/[A-Za-z0-9+\/_=-]{16,}/g, 'T')
    .replace(/\d+/g, '0')
    .trim();
}

function providerOf(host) {
  const h = String(host || '').toLowerCase();
  for (let i = 0; i < PROVIDERS.length; i++) {
    const s = PROVIDERS[i][0];
    if (h === s || h.endsWith('.' + s)) return PROVIDERS[i][1];
  }
  return null;
}

function isPublicCdn(host) {
  const h = String(host || '').toLowerCase();
  return PUBLIC_CDNS.some(function (s) { return h === s || h.endsWith('.' + s); });
}

function partyOf(scriptHost, pageHost) {
  const a = registrableDomain(scriptHost);
  const b = registrableDomain(pageHost);
  return a && b && a === b ? 'first' : 'third';
}

/** Dış betiğin kimliği: sorgu dizesi hariç adres (önbellek kırıcı ?v=123 yeni betik sayılmasın). */
function externalKey(u) {
  return u.protocol + '//' + u.host.toLowerCase() + u.pathname;
}

/**
 * HTML'deki betikleri çıkarır. Saf.
 * @returns {{ scripts: object[], dataBlocks: number }}
 */
function extractScripts(html, pageUrl) {
  const base = pageUrl instanceof URL ? pageUrl : new URL(pageUrl);
  const pageHost = base.hostname.toLowerCase();
  /* Yorum içindeki etiketler çalışmaz; önce yorumlar atılır. */
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const scripts = [];
  const seen = {};
  let dataBlocks = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    const attrs = parseAttrs(m[1]);
    const type = String(attrs.type || '').trim().toLowerCase();
    if (type === 'importmap') {
      /* Import map kod çalıştırmaz ama modül betiklerinin NEREDEN yükleneceğini
         söyler: "three" → cdn.jsdelivr.net/... Bu adresler sayfada çalışan
         koddur; envantere girer. Klasör eşlemeleri ("three/addons/") tek
         dosya değil, atlanır. */
      dataBlocks++;
      let map = null;
      try { map = JSON.parse(m[2]); } catch (e) { map = null; }
      const urls = [];
      if (map && typeof map === 'object') {
        [map.imports].concat(map.scopes && typeof map.scopes === 'object' ? Object.keys(map.scopes).map(function (k) { return map.scopes[k]; }) : [])
          .forEach(function (tbl) {
            if (tbl && typeof tbl === 'object') Object.keys(tbl).forEach(function (k) { if (typeof tbl[k] === 'string') urls.push(tbl[k]); });
          });
      }
      urls.forEach(function (raw) {
        if (/\/$/.test(raw)) return;
        let u;
        try { u = new URL(raw, base); } catch (e) { return; }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
        const key = externalKey(u);
        if (seen['e:' + key]) return;
        seen['e:' + key] = true;
        const host = u.hostname.toLowerCase();
        scripts.push({
          kind: 'external', key: key, src: u.href, host: host, via: 'importmap',
          party: partyOf(host, pageHost), provider: providerOf(host), publicCdn: isPublicCdn(host),
          /* Import map'te SRI ayrı bir "integrity" alanıyla verilir; yoksa yok. */
          integrity: map && map.integrity && typeof map.integrity[u.href] === 'string' ? map.integrity[u.href] : null,
          insecure: u.protocol === 'http:'
        });
      });
      continue;
    }
    if (JS_TYPES.indexOf(type) === -1) { dataBlocks++; continue; }

    if (attrs.src !== undefined && String(attrs.src).trim()) {
      let u;
      try { u = new URL(String(attrs.src).trim(), base); } catch (e) { continue; }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
      const key = externalKey(u);
      if (seen['e:' + key]) continue;
      seen['e:' + key] = true;
      const host = u.hostname.toLowerCase();
      scripts.push({
        kind: 'external', key: key, src: u.href, host: host,
        party: partyOf(host, pageHost), provider: providerOf(host), publicCdn: isPublicCdn(host),
        integrity: attrs.integrity ? String(attrs.integrity).trim() : null,
        insecure: u.protocol === 'http:'
      });
      continue;
    }

    const code = m[2];
    if (!code || !code.trim()) continue;
    const norm = sha256Hex(normalizeInline(code));
    if (seen['i:' + norm]) continue;
    seen['i:' + norm] = true;
    scripts.push({
      kind: 'inline', key: 'inline:' + norm, src: null, host: pageHost, party: 'first', provider: null,
      publicCdn: false, integrity: null, insecure: false,
      hash: sha256Hex(code), normHash: norm, bytes: Buffer.byteLength(code),
      /* Panelde betiği tanımak için ilk 120 karakter. Kod çalıştırılmaz,
         istemcide textContent ile basılır. */
      preview: code.replace(/\s+/g, ' ').trim().slice(0, 120)
    });
  }
  return { scripts: scripts, dataBlocks: dataBlocks };
}

/**
 * SRI değerini içerikle karşılaştırır. Saf.
 * @returns {boolean|null} null: etiket yok ya da tanınan algoritma yok
 */
function sriMatches(integrity, buf) {
  if (!integrity) return null;
  const parts = String(integrity).split(/\s+/).filter(Boolean);
  let known = false;
  for (let i = 0; i < parts.length; i++) {
    const m = /^(sha256|sha384|sha512)-([A-Za-z0-9+\/=]+)(?:\?.*)?$/.exec(parts[i]);
    if (!m) continue;
    known = true;
    if (crypto.createHash(m[1]).update(buf).digest('base64') === m[2]) return true;
  }
  return known ? false : null;
}

/** CSP özeti (script-src, yoksa default-src). Saf. */
function cspSummary(enforced, reportOnly) {
  function analyze(value) {
    if (!value) return null;
    const dirs = {};
    String(value).split(';').forEach(function (d) {
      const parts = d.trim().split(/\s+/).filter(Boolean);
      if (parts.length) dirs[parts[0].toLowerCase()] = parts.slice(1);
    });
    const ss = dirs['script-src'] || dirs['default-src'] || null;
    const has = function (tok) { return !!ss && ss.some(function (x) { return x.toLowerCase() === tok; }); };
    const nonceOrHash = !!ss && ss.some(function (x) { return /^'(nonce|sha256|sha384|sha512)-/i.test(x); });
    return {
      scriptSrc: !!ss,
      /* nonce/hash varken tarayıcılar 'unsafe-inline'ı yok sayar. */
      unsafeInline: has("'unsafe-inline'") && !nonceOrHash,
      unsafeEval: has("'unsafe-eval'"),
      wildcard: !!ss && ss.some(function (x) { return x === '*' || x === 'https:' || x === 'http:' || x === 'data:'; }),
      reporting: !!(dirs['report-uri'] || dirs['report-to'])
    };
  }
  return { enforced: analyze(enforced), reportOnly: analyze(reportOnly) };
}

/** Güvenlik başlıklarının değerleri (yoksa null). Saf; `headers` bir Headers ya da düz nesne. */
function securityHeaders(headers) {
  const out = {};
  SECURITY_HEADERS.forEach(function (h) {
    const v = headers && typeof headers.get === 'function' ? headers.get(h) : headers && headers[h];
    out[h] = v ? String(v).slice(0, 2000) : null;
  });
  return out;
}

/** İki başlık kümesi arasında değişen başlık adları. Saf; önceki yoksa (ilk koşu) boş. */
function headersChanged(prev, cur) {
  if (!prev) return [];
  return SECURITY_HEADERS.filter(function (h) { return (prev[h] || null) !== (cur && cur[h] || null); });
}

/**
 * Bilinen envanterle karşılaştırma. Saf.
 *
 * @param known    kayıtlı betikler: [{ key, kind, hash, status }]
 * @param current  bu koşunun betikleri (extractScripts + özet)
 * @returns {{ added, changed, removed, unchanged }}
 *
 * Satır içi betiklerin kimliği sadeleştirilmiş özetleri (key = inline:<norm>);
 * içeriği değişen satır içi betik "kaldırıldı + eklendi" görünür.
 * İçeriği okunamayan dış betik (hash null) "değişti" sayılmaz: ölçemediğimiz
 * bir şey için alarm vermek yanlış alarm olur.
 */
function diffInventory(known, current) {
  const byKey = {};
  (known || []).forEach(function (k) { if (k && k.status !== 'removed') byKey[k.key] = k; });
  const seen = {};
  const added = [], changed = [], unchanged = [];
  (current || []).forEach(function (s) {
    seen[s.key] = true;
    const k = byKey[s.key];
    if (!k) { added.push(s); return; }
    if (s.kind === 'external' && s.hash && k.hash && s.hash !== k.hash) { changed.push(Object.assign({ previousHash: k.hash }, s)); return; }
    unchanged.push(s);
  });
  const removed = Object.keys(byKey).filter(function (key) { return !seen[key]; }).map(function (key) { return byKey[key]; });
  return { added: added, changed: changed, removed: removed, unchanged: unchanged };
}

/**
 * Envanterden bulgular (ücretsiz araç ve panel özeti için). Saf.
 * Önem: kart verisine en yakın risk en üstte.
 */
function findings(inv) {
  const out = [];
  const ext = inv.scripts.filter(function (s) { return s.kind === 'external'; });
  const third = ext.filter(function (s) { return s.party === 'third'; });
  const noSri = third.filter(function (s) { return !s.integrity; });
  const badSri = ext.filter(function (s) { return s.sriValid === false; });
  const cdn = noSri.filter(function (s) { return s.publicCdn; });
  const insecure = ext.filter(function (s) { return s.insecure; });
  const unknown = third.filter(function (s) { return !s.provider; });
  const csp = inv.csp || {};

  if (insecure.length) out.push({ id: 'insecure_script', severity: 'critical', count: insecure.length });
  if (badSri.length) out.push({ id: 'sri_mismatch', severity: 'critical', count: badSri.length });
  if (cdn.length) out.push({ id: 'public_cdn_no_sri', severity: 'high', count: cdn.length });
  if (!csp.enforced && !csp.reportOnly) out.push({ id: 'no_csp', severity: 'high' });
  else if (!csp.enforced) out.push({ id: 'csp_report_only', severity: 'medium' });
  else if (!csp.enforced.scriptSrc) out.push({ id: 'csp_no_script_src', severity: 'medium' });
  else if (csp.enforced.unsafeInline || csp.enforced.wildcard) out.push({ id: 'csp_weak', severity: 'medium' });
  if (noSri.length - cdn.length > 0) out.push({ id: 'third_party_no_sri', severity: 'medium', count: noSri.length - cdn.length });
  if (unknown.length) out.push({ id: 'unknown_third_party', severity: 'medium', count: unknown.length });
  if (!(csp.enforced && csp.enforced.reporting) && !(csp.reportOnly && csp.reportOnly.reporting)) {
    out.push({ id: 'no_csp_reporting', severity: 'low' });
  }
  return out;
}

/** Sayılar (panel ve araç başlığı için). Saf. */
function counts(inv) {
  const ext = inv.scripts.filter(function (s) { return s.kind === 'external'; });
  return {
    total: inv.scripts.length,
    external: ext.length,
    inline: inv.scripts.length - ext.length,
    thirdParty: ext.filter(function (s) { return s.party === 'third'; }).length,
    withSri: ext.filter(function (s) { return !!s.integrity; }).length,
    dataBlocks: inv.dataBlocks || 0,
    notFetched: ext.filter(function (s) { return !s.hash; }).length
  };
}

/* ------------------------------------------------------------------
   Ağ
   ------------------------------------------------------------------ */

async function readCapped(response, max) {
  if (!response.body) return { buf: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    let piece;
    try { piece = await reader.read(); } catch (e) { break; }
    if (piece.done) break;
    chunks.push(Buffer.from(piece.value));
    total += piece.value.length;
    if (total >= max) { truncated = true; break; }
  }
  try { await reader.cancel(); } catch (e) { /* yok say */ }
  const buf = Buffer.concat(chunks);
  return { buf: truncated ? buf.subarray(0, max) : buf, truncated: truncated };
}

function fetchErrorCode(err) {
  const m = String(err && err.message || '');
  if (['blocked_target', 'dns_failed', 'timeout', 'unreachable', 'cert_invalid', 'too_many_redirects', 'bad_redirect'].indexOf(m) !== -1) return m;
  return 'unreachable';
}

/** Tek dış betiği indirip özetler. Hata atmaz; sonuç `fetchError` taşır. */
async function hashExternal(s, fetchFn) {
  let res;
  try {
    res = await fetchFn(new URL(s.src), {});
  } catch (err) {
    return Object.assign({}, s, { hash: null, fetchError: fetchErrorCode(err) });
  }
  const status = res.response.status;
  if (status < 200 || status >= 300) {
    try { if (res.response.body) await res.response.body.cancel(); } catch (e) { /* yok say */ }
    return Object.assign({}, s, { hash: null, fetchError: 'http_' + status });
  }
  const body = await readCapped(res.response, MAX_SCRIPT_BYTES);
  return Object.assign({}, s, {
    hash: sha256Hex(body.buf),
    bytes: body.buf.length,
    truncated: body.truncated,
    sriValid: body.truncated ? null : sriMatches(s.integrity, body.buf),
    /* SRI önerisi: etiketi olmayan dış betik için eklenebilecek değer. */
    sriSuggestion: s.integrity || body.truncated ? null : 'sha384-' + crypto.createHash('sha384').update(body.buf).digest('base64')
  });
}

/**
 * Sayfanın envanteri.
 *
 * @param rawUrl  ödeme sayfasının adresi
 * @param deps    { fetch: guardedFetch yerine (sınama), budgetMs, maxExternal, now }
 * @returns {Promise<{ok: true, ...} | {ok: false, code}>}
 */
async function inventoryPage(rawUrl, deps) {
  const d = deps || {};
  const fetchFn = d.fetch || require('./scanner.js').guardedFetch;
  const now = d.now || Date.now;
  const started = now();
  const budget = d.budgetMs || DEFAULT_BUDGET_MS;
  const maxExternal = d.maxExternal || MAX_EXTERNAL;

  const target = normalizeTarget(rawUrl);
  if (target.error) return { ok: false, code: target.error };

  let page;
  try {
    page = await fetchFn(target.url, {});
  } catch (err) {
    return { ok: false, code: fetchErrorCode(err) };
  }
  const status = page.response.status;
  if (status < 200 || status >= 300) {
    try { if (page.response.body) await page.response.body.cancel(); } catch (e) { /* yok say */ }
    return { ok: false, code: 'http_' + status };
  }
  const ctype = String(page.response.headers.get('content-type') || '').toLowerCase();
  if (ctype && ctype.indexOf('html') === -1) {
    try { if (page.response.body) await page.response.body.cancel(); } catch (e) { /* yok say */ }
    return { ok: false, code: 'not_html' };
  }
  const body = await readCapped(page.response, MAX_PAGE_BYTES);
  const finalUrl = page.finalUrl instanceof URL ? page.finalUrl : new URL(String(page.finalUrl || target.url));
  const ext = extractScripts(body.buf.toString('utf8'), finalUrl);

  const scripts = [];
  const external = ext.scripts.filter(function (s) { return s.kind === 'external'; });
  let skipped = 0;
  for (let i = 0; i < external.length; i += PARALLEL) {
    const batch = external.slice(i, i + PARALLEL);
    if (i >= maxExternal || now() - started > budget) {
      batch.forEach(function (s) { skipped++; scripts.push(Object.assign({}, s, { hash: null, fetchError: 'skipped' })); });
      continue;
    }
    const done = await Promise.all(batch.map(function (s) { return hashExternal(s, fetchFn); }));
    scripts.push.apply(scripts, done);
  }
  ext.scripts.filter(function (s) { return s.kind === 'inline'; }).forEach(function (s) { scripts.push(s); });

  const headers = page.response.headers;
  const inv = {
    ok: true,
    url: target.url.href,
    finalUrl: finalUrl.href,
    host: finalUrl.hostname.toLowerCase(),
    fetchedAt: new Date(now()).toISOString(),
    pageTruncated: body.truncated,
    scripts: scripts,
    dataBlocks: ext.dataBlocks,
    skipped: skipped,
    csp: cspSummary(headers.get('content-security-policy'), headers.get('content-security-policy-report-only')),
    headers: securityHeaders(headers)
  };
  inv.counts = counts(inv);
  inv.findings = findings(inv);
  return inv;
}

module.exports = {
  inventoryPage, extractScripts, parseAttrs, normalizeInline, sriMatches, cspSummary,
  securityHeaders, headersChanged, diffInventory, findings, counts, providerOf, partyOf,
  externalKey, isPublicCdn, sha256Hex,
  MAX_EXTERNAL, MAX_SCRIPT_BYTES, SECURITY_HEADERS
};
