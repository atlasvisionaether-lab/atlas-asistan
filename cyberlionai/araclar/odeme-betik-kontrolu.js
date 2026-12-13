/* /araclar/odeme-betik-kontrolu — POST /api/tool-check { type: 'payscript' }.
   Harici dosya: satır içi script CSP hash'i gerektirirdi. Betik adresleri ve
   satır içi betik önizlemesi hedef siteden gelir: yalnızca textContent ile
   yazılır, hiçbir zaman HTML olarak değil. */
(function () {
  'use strict';

  var form = document.getElementById('form');
  var input = document.getElementById('site');
  var btn = document.getElementById('btn');
  var msg = document.getElementById('msg');
  var result = document.getElementById('result');

  var SEV = { critical: 'Kritik', high: 'Yüksek', medium: 'Orta', low: 'Düşük' };
  var BULGU = {
    insecure_script: ['Şifresiz (http://) yüklenen betik', 'Bu betik yolda değiştirilebilir. Adresi https:// yapın.'],
    sri_mismatch: ['SRI etiketi içerikle tutmuyor', 'Tarayıcı bu betiği çalıştırmayacak ya da dosya değiştirilmiş. Hangisi olduğunu hemen kontrol edin.'],
    public_cdn_no_sri: ['Genel CDN\'den SRI olmadan betik', 'Herkesin dosya yayımlayabildiği bir kaynaktan, içeriği doğrulanmadan betik çalışıyor. Listedeki SRI değerini etikete ekleyin.'],
    no_csp: ['İçerik Güvenliği Politikası (CSP) yok', 'Sayfa hangi adresten gelirse gelsin her betiği çalıştırır. Önce Report-Only modunda bir CSP ekleyin.'],
    csp_report_only: ['CSP yalnızca rapor modunda', 'İhlaller raporlanıyor ama engellenmiyor. İhlaller temizlenince uygulama moduna geçin.'],
    csp_no_script_src: ['CSP betik kaynaklarını sınırlamıyor', 'Politikada script-src (ya da default-src) yok.'],
    csp_weak: ['CSP zayıf', '\'unsafe-inline\' ya da joker kaynak (*, https:) korumanın büyük kısmını boşa çıkarır.'],
    third_party_no_sri: ['SRI etiketi olmayan üçüncü taraf betik', 'Sabit sürümlü dosyalara SRI ekleyin; sürekli değişen etiketleri (analitik gibi) izleme ile takip edin.'],
    unknown_third_party: ['Tanınmayan üçüncü taraf kaynak', 'Bu adreslerin ne olduğunu ve neden ödeme sayfasında olduğunu kontrol edin. PCI DSS 6.4.3 her betik için gerekçe ister.'],
    no_csp_reporting: ['CSP raporlaması kapalı', 'report-to / report-uri ile tarayıcılar engellenen betikleri size bildirir; sonradan yüklenen betikleri görmenin en iyi yolu.']
  };
  var HATA = {
    empty: 'Lütfen ödeme sayfasının adresini girin.',
    invalid_url: 'Bu adres geçerli görünmüyor. Örnek: magazam.com/odeme',
    too_long: 'Adres çok uzun.',
    bad_protocol: 'Yalnızca http ve https adresleri desteklenir.',
    credentials_not_allowed: 'Adreste kullanıcı adı veya şifre olmamalı.',
    blocked_port: 'Yalnızca standart portlar (80, 443, 8080, 8443) desteklenir.',
    blocked_target: 'Bu adres özel veya yerel bir ağa çıkıyor; kontrol edilemez.',
    dns_failed: 'Alan adı çözülemedi. Yazımı kontrol edin.',
    timeout: 'Site zamanında yanıt vermedi. Biraz sonra tekrar deneyin.',
    unreachable: 'Siteye ulaşılamadı.',
    not_html: 'Bu adres bir web sayfası döndürmüyor. Ödeme ya da sepet sayfasının adresini girin.',
    cert_invalid: 'Sitenizin SSL sertifikası geçersiz. Önce sertifikayı düzeltin.',
    rate_limited: 'Bugünkü ücretsiz kontrol hakkınız doldu. Yarın tekrar deneyin.'
  };

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function sayi(etiket, deger) {
    var s = el('span');
    s.appendChild(el('b', null, String(deger)));
    s.appendChild(document.createTextNode(etiket));
    return s;
  }

  function goster(r) {
    document.getElementById('target').textContent = r.finalUrl + ' · ' + new Date(r.checkedAt).toLocaleString('tr-TR');
    var c = r.counts || {};
    var counts = document.getElementById('counts');
    counts.textContent = '';
    counts.appendChild(sayi('toplam betik', c.total || 0));
    counts.appendChild(sayi('üçüncü taraf', c.thirdParty || 0));
    counts.appendChild(sayi('SRI etiketli', c.withSri || 0));
    counts.appendChild(sayi('satır içi', c.inline || 0));

    var box = document.getElementById('findings');
    box.textContent = '';
    (r.findings || []).forEach(function (f) {
      var t = BULGU[f.id] || [f.id, ''];
      var item = el('div', 'finding');
      var head = el('div', 'finding__head');
      head.appendChild(el('strong', null, t[0] + (f.count ? ' (' + f.count + ')' : '')));
      head.appendChild(el('span', 'sev sev--' + f.severity, SEV[f.severity] || f.severity));
      item.appendChild(head);
      if (t[1]) item.appendChild(el('p', null, t[1]));
      box.appendChild(item);
    });

    var ul = document.getElementById('scripts');
    ul.textContent = '';
    (r.scripts || []).forEach(function (s) {
      var li = el('li');
      li.appendChild(document.createTextNode(s.kind === 'inline' ? 'Satır içi: ' + (s.preview || '') : s.src));
      var alt = [];
      if (s.provider) alt.push(s.provider);
      alt.push(s.party === 'third' ? 'üçüncü taraf' : 'kendi alanınız');
      li.appendChild(el('small', null, alt.join(' · ')));
      if (s.kind === 'external') {
        if (s.insecure) li.appendChild(el('span', 'tag tag--bad', 'http://'));
        if (s.sriValid === false) li.appendChild(el('span', 'tag tag--bad', 'SRI TUTMUYOR'));
        else if (s.sri) li.appendChild(el('span', 'tag tag--ok', 'SRI var'));
        else li.appendChild(el('span', 'tag tag--warn', 'SRI yok'));
        if (s.publicCdn) li.appendChild(el('span', 'tag tag--warn', 'genel CDN'));
        if (!s.fetched) li.appendChild(el('span', 'tag', 'içerik indirilemedi'));
        if (s.sriSuggestion && !s.sri) {
          var code = el('code', null, 'integrity="' + s.sriSuggestion + '" crossorigin="anonymous"');
          code.style.display = 'block';
          code.style.marginTop = '6px';
          li.appendChild(code);
        }
      }
      ul.appendChild(li);
    });
    document.getElementById('more').textContent = (r.more ? '+' + r.more + ' betik daha. ' : '')
      + (r.skipped ? r.skipped + ' dış betiğin içeriği süre sınırı yüzünden indirilmedi; sürekli izleme hepsini indirir.' : '');
    document.getElementById('ctaScan').href = '/?site=' + encodeURIComponent(r.host) + '#scanForm';
    result.hidden = false;
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var url = input.value.trim();
    if (!url) { msg.className = 'msg msg--bad'; msg.textContent = HATA.empty; return; }
    btn.disabled = true;
    msg.className = 'msg';
    msg.textContent = 'Sayfa ve betikler indiriliyor (20 saniye kadar sürebilir)…';
    fetch('/api/tool-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'payscript', url: url })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) { return { ok: res.ok, body: body }; });
    }).then(function (r) {
      if (!r.ok || !r.body || r.body.type !== 'payscript') {
        var code = r.body && r.body.error && r.body.error.code;
        msg.className = 'msg msg--bad';
        msg.textContent = HATA[code] || (code && /^http_/.test(code)
          ? 'Sayfa ' + code.slice(5) + ' kodu döndürdü. Giriş gerektirmeyen bir sayfa deneyin.'
          : 'Bir sorun oluştu. Lütfen tekrar deneyin.');
        return;
      }
      msg.textContent = '';
      goster(r.body);
      result.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }).catch(function () {
      msg.className = 'msg msg--bad';
      msg.textContent = 'Bağlantı hatası. Lütfen tekrar deneyin.';
    }).then(function () { btn.disabled = false; });
  });
})();
