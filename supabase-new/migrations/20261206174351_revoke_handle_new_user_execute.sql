-- Remove default PUBLIC access and direct API-role EXECUTE grants from this
-- SECURITY DEFINER trigger function. The owner retains its function privileges.
REVOKE EXECUTE ON FUNCTION public.handle_new_user()
  FROM PUBLIC, anon, authenticated, service_role;
