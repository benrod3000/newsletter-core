-- Auto-clean has been intentionally fail-closed: it refuses to delete any
-- subscribers when the required GDPR audit insert fails. The application
-- writes action='auto_clean_delete', but the existing CHECK allows only
-- 'export' and 'delete'. Consequently the scheduled cleanup cannot proceed.
--
-- Keep the allowable actions narrowly enumerated. No cleanup is triggered by
-- this migration; it only permits future audited cleanup runs.
ALTER TABLE public.gdpr_audit_events
  DROP CONSTRAINT gdpr_audit_events_action_check;

ALTER TABLE public.gdpr_audit_events
  ADD CONSTRAINT gdpr_audit_events_action_check
  CHECK (action IN ('export', 'delete', 'auto_clean_delete'));
