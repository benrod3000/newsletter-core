# WordPress.com sign-in

Status is staged and disabled. Merging the backend does not install SQL or enable login. This connection requests only auth. It cannot install a widget.

## Before activation

1. Review the disposable Supabase and HTTPS browser results, including concurrent signup, current membership, MFA, replay and login history. Password, WordPress and verified OAuth self-service signup must all use the same normalized email lock. Team invitations remain separate.
2. Verify a recoverable backup, existing member access and the target project. Check that wordpress_private and public.wordpress_identity_action are absent. After separate approval, apply scripts/sql/20261231_atomic_password_signup.sql as a tracked migration. Verify the service-only grant, enable ATOMIC_PASSWORD_SIGNUP=true and redeploy with WordPress still disabled. Verify password signup and duplicate rejection. Drain old deployments and in-flight registrations before proceeding. Apply scripts/sql/20261231_wordpress_identity.sql once as a separate tracked migration. Record its version and reconcile migration history. Never run the old disposable fixture on a linked database.
3. Keep WORDPRESS_LOGIN_ENABLED unset. Confirm service_role alone among API roles can run the function, the private schema is unexposed and the four endpoints return 404. Verify the production frontend supports /oauth/wordpress/continue, MFA, error recovery and same-origin routing. Check the actual request origin at the backend. Do not relax host checks for a rewrite.
4. Set WORDPRESS_ORIGIN to the exact HTTPS origin without a trailing slash. Register only that origin plus /api/auth/oauth/wordpress/callback. Configure WORDPRESS_CLIENT_ID, WORDPRESS_CLIENT_SECRET, TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY server-side alongside the existing JWT and database settings. Redact callback queries, cookies and tokens from logs.
5. Only after release approval, enable WORDPRESS_LOGIN_ENABLED=true and redeploy. Verify signup, repeat login to the same workspace, no link by matching email, MFA completion, audit history and existing login methods before exposing the button.

## Rollback

Keep ATOMIC_PASSWORD_SIGNUP enabled while any WordPress deployment is serving traffic. Remove the button, unset the switch and redeploy the backend. Remove only the newly registered callback. Check all four routes return 404 without cookies or redirects and verify existing sign-in methods. If needed restore the previous deployments with the switch still off. If the password migration needs rollback, disable WordPress first, drain all old requests, then unset ATOMIC_PASSWORD_SIGNUP and redeploy. Keep identity links, workspace data and audit history. Arrange verified recovery for WordPress-only members.

Handoffs expire after 60 seconds and attempts after 10 minutes. Allow that window after traffic stops. Existing sessions remain valid under normal session policy. For an incident, review and revoke affected sessions separately. If database isolation is necessary, revoke execute on function public.wordpress_identity_action(text,jsonb) from service_role in a reviewed migration. Restore grants only after review. Do not drop the schema or reset the project.
