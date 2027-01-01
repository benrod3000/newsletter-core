# WordPress.com sign-in

The production database has migrations 20261231215840 and 20261231215936. Both switches remain disabled. Do not replay the staging scripts on a linked project. This connection requests only auth. It cannot install a widget.

## Before activation

1. Review the disposable Supabase and HTTPS browser results, including concurrent signup, current membership, MFA, replay and login history. Password, WordPress and verified OAuth self-service signup must all use the same normalized email lock. Team invitations remain separate.
2. Confirm both migration versions and service-only grants. Before real lists or campaigns, verify a recoverable copy under the prelaunch runbook. After approval, enable ATOMIC_PASSWORD_SIGNUP=true and redeploy with WordPress still disabled. Verify password signup and duplicate rejection. Drain old deployments and in-flight registrations before proceeding.
3. Keep WORDPRESS_LOGIN_ENABLED unset. Confirm service_role alone among API roles can run the function, the private schema is unexposed and the four endpoints return 404. Verify the production frontend supports /oauth/wordpress/continue, MFA, error recovery and same-origin routing. Check the request URL at the backend. If the external rewrite delivers the API host, set WORDPRESS_API_ORIGIN=https://newsletter-core.vercel.app. For same-host deployments leave it unset. The browser Origin on POST must always match WORDPRESS_ORIGIN. Never infer either from forwarding headers.
4. Set WORDPRESS_ORIGIN to the exact HTTPS origin without a trailing slash. Register only that origin plus /api/auth/oauth/wordpress/callback. Configure WORDPRESS_CLIENT_ID, WORDPRESS_CLIENT_SECRET, TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY server-side alongside the existing JWT and database settings. Redact callback queries, cookies and tokens from logs.
5. Only after release approval, enable WORDPRESS_LOGIN_ENABLED=true and redeploy. Rebuild the frontend with VITE_WORDPRESS_LOGIN_ENABLED=true and VITE_API_URL=https://newsletter-core.vercel.app only for the approved rollout. Verify signup, repeat login to the same workspace, no link by matching email, MFA completion, audit history and existing login methods before exposing the button.

## Rollback

Keep ATOMIC_PASSWORD_SIGNUP enabled while any WordPress deployment is serving traffic. Unset VITE_WORDPRESS_LOGIN_ENABLED and rebuild the frontend, unset WORDPRESS_LOGIN_ENABLED and redeploy the backend. Remove only the newly registered callback. Check all four routes return 404 without cookies or redirects and verify existing sign-in methods. If needed restore the previous deployments with the switch still off. If the password migration needs rollback, disable WordPress first, drain all old requests, then unset ATOMIC_PASSWORD_SIGNUP and redeploy. Keep identity links, workspace data and audit history. Arrange verified recovery for WordPress-only members.

Handoffs expire after 60 seconds and attempts after 10 minutes. Allow that window after traffic stops. Existing sessions remain valid under normal session policy. For an incident, review and revoke affected sessions separately. If database isolation is necessary, revoke execute on function public.wordpress_identity_action(text,jsonb) from service_role in a reviewed migration. Restore grants only after review. Do not drop the schema or reset the project.
