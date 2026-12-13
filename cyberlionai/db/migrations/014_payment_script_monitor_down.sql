-- 014 geri alma. DİKKAT: script_change satırları silinir, izlenen sayfalar ve envanter de.
BEGIN;
DELETE FROM public.monitor_alerts WHERE kind = 'script_change';
ALTER TABLE public.monitor_alerts DROP CONSTRAINT IF EXISTS monitor_alerts_kind_check;
ALTER TABLE public.monitor_alerts ADD CONSTRAINT monitor_alerts_kind_check
  CHECK (kind IN ('score_drop', 'ssl_expiry', 'domain_expiry', 'blacklist', 'downtime', 'recovered',
                  'new_findings'));
DROP TABLE IF EXISTS public.cl_payment_scripts;
DROP TABLE IF EXISTS public.cl_payment_pages;
COMMIT;
