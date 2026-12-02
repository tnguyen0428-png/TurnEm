-- Fix: second service of a same-tech multi-service visit never reached the ticket
--
-- ROOT CAUSE (found 2026-12-01, Tatum Allende x BRIAN, ticket #26):
-- When one tech does several services back-to-back, MultiServiceAssign creates
-- one queue entry PER SERVICE ("deferred rows"):
--     <visit>-mani-13-Gel Full Set
--     <visit>-mani-13-Gel Pedicure
-- line_uid was built from visit + last mani-N + #slot only, so BOTH mapped to
--     q:<visit>:mani-13:0
-- Every ticket_items insert is ON CONFLICT DO NOTHING on line_uid, so when the
-- Gel Pedicure started, both the app and tickets_ensure_for_visit silently
-- skipped its line. Nothing logged it (ticket_line_drop_log only records the
-- closed-ticket guards).
--
-- FIX: append the service name that follows the last mani-N token. Every other
-- qid shape (<visit>-mani-7, ...#svc1, <visit>-mani-3-mani-7, ...-waiting)
-- yields an empty tail and keeps its old uid byte-for-byte.
--
-- MUST ship together with the matching lineUidForQid() change in
-- src/lib/tickets.ts (serviceTailForQid). If only one side is live, the app and
-- the DB compute different uids for the same deferred-row line and could both
-- insert it. Apply this right after the app deploy goes live.
--
-- Verified 2026-12-01 against the JS version on 11 qid shapes - all identical.
-- Safe to run more than once.

-- 1. SQL twin of lineUidForQid() in src/lib/tickets.ts. MUST stay in lockstep.
CREATE OR REPLACE FUNCTION public.ticket_line_uid_for_qid(p_qid text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
AS $fn$
DECLARE
  v_root text;
  v_mani text;
  v_slot text;
  v_tail text := '';
BEGIN
  IF p_qid IS NOT NULL AND position('-add-' in p_qid) = 0 THEN
    v_root := substring(p_qid from '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}');
    IF v_root IS NOT NULL AND v_root <> p_qid THEN
      v_mani := coalesce(substring(p_qid from '.*(mani-[0-9]+)'), '_');
      v_slot := coalesce(substring(p_qid from '.*#(?:svc)?([0-9]+)'), '0');
      -- Service name after the last mani-N (deferred-row entries). See serviceTailForQid.
      IF p_qid ~ 'mani-[0-9]+' THEN
        v_tail := regexp_replace(p_qid, '^.*mani-[0-9]+', '');
        v_tail := regexp_replace(v_tail, '#.*$', '');
        v_tail := regexp_replace(v_tail, '^-+', '');
        v_tail := regexp_replace(v_tail, '(-waiting)+$', '');
        v_tail := regexp_replace(v_tail, '^waiting$', '');
      END IF;
      IF v_tail <> '' THEN
        RETURN 'q:' || v_root || ':' || v_mani || ':' || v_slot || ':' || v_tail;
      END IF;
      RETURN 'q:' || v_root || ':' || v_mani || ':' || v_slot;
    END IF;
  END IF;
  RETURN 'u:' || gen_random_uuid()::text;
END;
$fn$;

-- 2. Re-key lines already on OPEN tickets to the new scheme, so a re-fire of the
--    same logical line after deploy still collapses onto them. Appends the
--    service tail to the existing uid (keeps its slot as originally stamped).
--    Closed/voided tickets are left alone - nothing inserts into them.
WITH tails AS (
  SELECT i.id,
         i.line_uid,
         regexp_replace(regexp_replace(regexp_replace(regexp_replace(
           regexp_replace(i.queue_entry_id, '^.*mani-[0-9]+', ''),
           '#.*$', ''), '^-+', ''), '(-waiting)+$', ''), '^waiting$', '') AS v
  FROM public.ticket_items i
  JOIN public.tickets t ON t.id = i.ticket_id
  WHERE t.status = 'open'
    AND i.queue_entry_id ~ 'mani-[0-9]+'
    AND position('-add-' in i.queue_entry_id) = 0
    AND i.line_uid ~ '^q:[^:]+:[^:]+:[0-9]+$'
)
UPDATE public.ticket_items ti
SET line_uid = tails.line_uid || ':' || tails.v
FROM tails
WHERE ti.id = tails.id
  AND tails.v <> '';
