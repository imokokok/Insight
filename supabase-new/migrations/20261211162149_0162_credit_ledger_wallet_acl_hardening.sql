-- Forward-only ACL repair for the credit ledger and wallet.
-- Read-only catalog checks on Staging and production-candidate found broad
-- anon/authenticated table grants despite SELECT-only own-row RLS policies.
BEGIN;

REVOKE ALL PRIVILEGES ON TABLE public.credit_ledger, public.credit_wallet
  FROM PUBLIC, anon, authenticated;

-- Preserve authenticated users' own-row reads. Anonymous access is not used by
-- the application; writes continue through the service-role SECURITY DEFINER RPCs.
GRANT SELECT ON TABLE public.credit_ledger, public.credit_wallet TO authenticated;

COMMIT;
