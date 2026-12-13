-- =============================================================================
-- Cyber Lion AI — 014: ödeme sayfası betik izleme (PCI DSS 4.0 · 6.4.3 / 11.6.1)
--
-- Neden: kart bilgisi çalan saldırılar (Magecart) ödeme sayfasına bir betik
-- ekler ya da var olan betiğin içeriğini değiştirir. Müşteri ödeme sayfasının
-- adresini kaydeder; günlük (Enterprise'da 6 saatte bir) koşu sayfadaki
-- betikleri ve güvenlik başlıklarını önceki kayıtla karşılaştırır, değişiklikte
-- `monitor_alerts`a `script_change` yazar (panel + sabah e-postası + Telegram).
--
--   cl_payment_pages    izlenen ödeme sayfaları (hesap başına plan sınırı kodda)
--   cl_payment_scripts  her sayfanın betik envanteri; 6.4.3'ün istediği
--                       gerekçe ve onay (status/justification/approved_at) burada
--
-- NE SAKLANMIYOR: betiklerin içeriği ve ham başlık değerleri. Dış betik için
-- adres + SHA-256 özeti, satır içi betik için özet + ilk 120 karakter
-- (panelde tanımak için), başlıklar için yalnızca değerlerin özetleri. Bir
-- CSP başlığı sitenin iç yapısını anlatabilir; karşılaştırma için özet yeter.
-- Kişisel veri yok: sayfa adresi müşterinin kendi sitesidir.
--
-- Hesap silinince ikisi de silinir (CASCADE). Yalnızca sunucu erişir.
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.cl_payment_pages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  domain           text NOT NULL CHECK (domain ~ '^[a-z0-9.-]{1,253}$'),
  url              text NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 2000),
  label            text CHECK (label IS NULL OR length(label) <= 80),
  baseline_at      timestamptz,
  last_checked_at  timestamptz,
  last_status      text CHECK (last_status IS NULL OR last_status ~ '^[a-z0-9_]{1,40}$'),
  fail_count       integer NOT NULL DEFAULT 0 CHECK (fail_count >= 0),
  headers_hash     jsonb NOT NULL DEFAULT '{}'::jsonb,
  csp              jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cl_payment_pages_user_url_key UNIQUE (user_id, url)
);

COMMENT ON TABLE public.cl_payment_pages IS
  'İzlenen ödeme sayfaları (PCI DSS 11.6.1). Ham başlık değeri değil, özeti saklanır. Yalnızca sunucu erişir.';

CREATE INDEX IF NOT EXISTS cl_payment_pages_due_idx
  ON public.cl_payment_pages (last_checked_at NULLS FIRST);
CREATE INDEX IF NOT EXISTS cl_payment_pages_user_idx
  ON public.cl_payment_pages (user_id);

CREATE TABLE IF NOT EXISTS public.cl_payment_scripts (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  page_id        uuid NOT NULL REFERENCES public.cl_payment_pages (id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  key            text NOT NULL CHECK (length(key) <= 2100),
  kind           text NOT NULL CHECK (kind IN ('external', 'inline')),
  src            text CHECK (src IS NULL OR length(src) <= 2100),
  host           text CHECK (host IS NULL OR host ~ '^[a-z0-9.-]{1,253}$'),
  party          text NOT NULL CHECK (party IN ('first', 'third')),
  provider       text CHECK (provider IS NULL OR length(provider) <= 60),
  hash           text CHECK (hash IS NULL OR hash ~ '^[a-f0-9]{64}$'),
  bytes          integer CHECK (bytes IS NULL OR bytes >= 0),
  preview        text CHECK (preview IS NULL OR length(preview) <= 120),
  sri_present    boolean NOT NULL DEFAULT false,
  sri_valid      boolean,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'removed')),
  justification  text CHECK (justification IS NULL OR length(justification) <= 300),
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  changed_at     timestamptz,
  approved_at    timestamptz,
  CONSTRAINT cl_payment_scripts_page_key UNIQUE (page_id, key)
);

COMMENT ON TABLE public.cl_payment_scripts IS
  'Ödeme sayfası betik envanteri (PCI DSS 6.4.3): adres, SHA-256 özeti, gerekçe ve onay. Betik içeriği saklanmaz. Yalnızca sunucu erişir.';

CREATE INDEX IF NOT EXISTS cl_payment_scripts_page_idx
  ON public.cl_payment_scripts (page_id);

ALTER TABLE public.cl_payment_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cl_payment_scripts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cl_payment_pages FROM anon, authenticated;
REVOKE ALL ON public.cl_payment_scripts FROM anon, authenticated;

-- İzleme uyarısına "betik değişti" türü (bkz. 013).
ALTER TABLE public.monitor_alerts DROP CONSTRAINT IF EXISTS monitor_alerts_kind_check;
ALTER TABLE public.monitor_alerts ADD CONSTRAINT monitor_alerts_kind_check
  CHECK (kind IN ('score_drop', 'ssl_expiry', 'domain_expiry', 'blacklist', 'downtime', 'recovered',
                  'new_findings', 'script_change'));

COMMIT;
