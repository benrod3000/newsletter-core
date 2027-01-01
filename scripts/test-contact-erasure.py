"""Run only in the disposable GitHub Actions Supabase container, after type generation."""
from pathlib import Path
import os
import subprocess
import sys
import time

if os.getenv("GITHUB_ACTIONS") != "true" or not sys.argv[1].startswith("supabase_db_"):
    sys.exit("Requires disposable CI database")
cmd = ["docker", "exec", "-i", sys.argv[1], "psql", "-XqAt", "-U", "postgres",
       "-d", "postgres", "-v", "ON_ERROR_STOP=1"]
root = Path(__file__).parent / "sql"
setup = (root / "contact-erasure-fixture.sql").read_text()
checks = (root / "test-contact-erasure.sql").read_text()
w = "'f0000000-0000-4000-8000-000000000002'"
s = "'f0000000-0000-4000-8000-000000000003'"
j = "'f0000000-0000-4000-8000-000000000006'"
enqueue = f"SELECT public.enqueue_campaign_recipients({j},{w});"
erase = f"SELECT public.test_erase_contact({w},{s},'fixture');"


def sql(query):
    return subprocess.run(cmd, input=query, text=True, check=True,
                          capture_output=False, stdout=subprocess.PIPE, timeout=40).stdout.strip()


def expect(actual, expected):
    if actual != expected:
        raise RuntimeError(f"Expected {expected!r}, got {actual!r}")


# First run all single-session assertions with rollback. The second setup must
# commit so independent sessions can see it. CI destroys this database afterward.
retention = (root / "test-contact-retention.sql").read_text()
sql("BEGIN;\n" + setup + retention + "\nROLLBACK;")
sql("BEGIN;\n" + setup + checks + "\nROLLBACK;")
sql("BEGIN;\n" + setup + f"""
INSERT INTO public.campaign_jobs(id,workspace_id,total) VALUES ({j},{w},1);
COMMIT;
""")


def race(first, result, second, outcome):
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True) as holder:
        def send(query):
            holder.stdin.write(query + "\n")
            holder.stdin.flush()

        send("BEGIN; SET LOCAL ROLE service_role; SET LOCAL idle_in_transaction_session_timeout='20s';")
        send("SELECT pg_backend_pid();")
        pid = int(holder.stdout.readline())
        send(first)
        expect(holder.stdout.readline().strip(), result)
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True) as waiter:
            waiter.stdin.write("SET ROLE service_role; SET statement_timeout='15s'; " + second + "\n")
            waiter.stdin.close()
            # Require observed contention, not an assumed sleep interval.
            deadline = time.monotonic() + 10
            while sql(f"SELECT EXISTS (SELECT FROM pg_stat_activity WHERE {pid}=ANY(pg_blocking_pids(pid)));") != "t":
                if waiter.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("Second transaction never waited on first")
                time.sleep(0.1)
            send("COMMIT;")
            holder.stdin.close()
            expect(holder.wait(timeout=10), 0)
            expect(waiter.stdout.read().strip(), outcome)
            expect(waiter.wait(timeout=10), 0)


race(enqueue, "1", erase, "review")
expect(sql(f"SELECT count(*) FROM public.campaign_job_recipients WHERE job_id={j} AND subscriber_id={s};"), "1")
sql(f"DELETE FROM public.campaign_job_recipients WHERE job_id={j};")
race(erase, "deleted", enqueue, "0")
expect(sql(f"SELECT count(*) FROM public.campaign_job_recipients WHERE job_id={j};"), "0")
expect(sql(f"SELECT count(*) FROM public.subscribers WHERE id={s};"), "0")
expect(sql(f"SELECT count(*) FROM public.gdpr_audit_events WHERE subscriber_id={s} AND action='delete';"), "1")
print("Both enqueue and erasure lock orders passed")
# A separate session sees the committed deletion. Roll back the new contact and events.
sql((root / "test-late-provider-history.sql").read_text())
sql(f"""INSERT INTO public.subscribers(id,workspace_id,email,suppressed,suppressed_reason,consent_email_marketing)
VALUES(gen_random_uuid(),{w},'race@example.invalid',true,'unsubscribe',false);""")
target = sql(f"SELECT id FROM public.subscribers WHERE workspace_id={w} AND email='race@example.invalid';")
race(f"SELECT public.test_erase_contact({w},'{target}','fixture');", "deleted",
     f"SELECT ci_optout.try_import({w},'race@example.invalid');", "blocked")
expect(sql(f"SELECT count(*) FROM public.subscribers WHERE workspace_id={w} AND email='race@example.invalid';"), "0")
print("Concurrent reimport stayed blocked after erasure")
# Repeat with the normalized unique index being evaluated by the CSV fixture.
sql(f"""CREATE UNIQUE INDEX test_workspace_email_key ON public.subscribers
  (workspace_id, lower(btrim(email))) WHERE nullif(btrim(email),'') IS NOT NULL;
INSERT INTO public.subscribers(id,workspace_id,email,suppressed,suppressed_reason,consent_email_marketing)
VALUES(gen_random_uuid(),{w},'second@example.invalid',true,'unsubscribe',false);""")
target = sql(f"SELECT id FROM public.subscribers WHERE workspace_id={w} AND email='second@example.invalid';")
race(f"SELECT public.test_erase_contact({w},'{target}','fixture');", "deleted",
     f"SELECT ci_optout.try_import({w},'SECOND@example.invalid');", "blocked")
expect(sql(f"SELECT count(*) FROM public.subscribers WHERE workspace_id={w} AND lower(email)='second@example.invalid';"), "0")
print("Normalized index serialized case-variant reimport")

# Only the CI server role sees a synthetic challenge. Never print it.
sql((root / "test-contact-reconsent.sql").read_text())
token = sql(f"SET ROLE service_role; SELECT ci_optout.request_email({w},'second@example.invalid');")
confirm = f"SELECT ci_optout.confirm_email({w},'second@example.invalid','{token}',true);"
race(confirm, "t", confirm, "f")
expect(sql(f"SELECT count(*) FROM public.subscribers WHERE workspace_id={w} AND email='second@example.invalid' AND consent_email_marketing AND NOT suppressed;"), "1")
print("Explicit email-only reconsent and simultaneous confirmation checks passed")

# Disposable key rotation must also survive fresh database sessions.
expect(sql(f"SELECT ci_optout.try_import({w},'after-rotation@example.invalid');"), "blocked")
print("Vault rotation and historical marker checks passed")

# Logical recovery drill. All keys and contacts are synthetic. Keep the two
# exports in memory, never in build artifacts, arguments or failure messages.
def restore_drill():
    import secrets
    docker = ["docker", "exec", "-i", sys.argv[1]]
    target = "ci_restore_" + secrets.token_hex(6)

    def run(db, query, admin=False, private=False):
        role = "supabase_admin" if admin else "postgres"
        runner = docker + (["sh", "-ec", 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql "$@"', "psql"] if admin else ["psql"])
        result = subprocess.run(runner + ["-w", "-XqAt", "-U", role, "-d", db,
                                "-v", "ON_ERROR_STOP=1"], input=query, text=True,
                                capture_output=True, timeout=45)
        if result.returncode:
            raise RuntimeError("Private restore step failed" if private else result.stderr[:600])
        return result.stdout.strip()

    # Issue a challenge before the backup. Use both historical and active keys.
    sql(f"""INSERT INTO ci_optout.blocks(workspace_id,fingerprint)
      SELECT {w}, (ci_optout.tags({w},'restore-old@example.invalid'))[2];""")
    challenge = sql(f"SELECT ci_optout.request_email({w},'restore-old@example.invalid');")
    trigger = sql("SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgname='ci_check_optout';")
    snapshot = subprocess.run(docker + ["pg_dump", "-U", "postgres", "-d", "postgres",
        "--schema=ci_optout", "--exclude-table-data=ci_optout.versions", "--no-owner"],
        text=True, capture_output=True, check=True, timeout=45).stdout
    # Only the two CI versions are exported. Never dump the Vault schema.
    registry = sql("COPY (SELECT generation,checksum FROM ci_optout.versions ORDER BY generation) TO STDOUT;")
    keys = run("postgres", """COPY (SELECT v.generation,d.decrypted_secret
      FROM ci_optout.versions v JOIN vault.decrypted_secrets d ON d.id=v.vault_id
      ORDER BY v.generation) TO STDOUT;""", private=True)
    if len(keys.splitlines()) != 2 or len(registry.splitlines()) != 2:
        raise RuntimeError("Incomplete CI key inventory")
    # The snapshot is now stale. Consume a pending link on the source.
    if not challenge:
        raise RuntimeError("Missing synthetic pre-backup confirmation")
    expect(run("postgres", f"""SET ROLE service_role;
      SELECT ci_optout.confirm_email({w},'restore-old@example.invalid','{challenge}',true);""",
      private=True), "t")
    # Synthetic external ledger. The backup ends at 40, the independently
    # known cutoff is 42. No post-snapshot blocks are read from the source.
    workspace = w.strip("'")
    ledger = ((41, workspace, "later-optout@example.invalid"),
              (42, workspace, "last-optout@example.invalid"))
    run("postgres", f"CREATE DATABASE {target} OWNER postgres TEMPLATE template0;", admin=True)
    try:
        run(target, """CREATE SCHEMA IF NOT EXISTS extensions;
          CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
          CREATE SCHEMA IF NOT EXISTS vault;
          CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault CASCADE;
          GRANT SELECT, INSERT, UPDATE ON vault.secrets TO postgres;
          GRANT USAGE ON SCHEMA extensions,vault TO postgres;
          GRANT SELECT ON vault.decrypted_secrets TO postgres;
          GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA vault TO postgres;""", admin=True)
        # Minimal destination for the actual subscriber trigger and confirmation.
        run(target, """CREATE TABLE public.subscribers(
          workspace_id uuid, email text, confirmed boolean, suppressed boolean,
          consent_email_marketing boolean, consent_analytics_tracking boolean,
          sms_consent boolean, consented_at timestamptz, consent_source text,
          consent_version text, consent_text text, UNIQUE(workspace_id,email));
          GRANT SELECT,INSERT ON public.subscribers TO service_role;""")
        run(target, snapshot + "\n" + trigger + ";")
        # Quarantine the restored copy before making any service-role requests.
        expect(run(target, "SELECT count(*) > 0 FROM ci_optout.blocks WHERE challenge IS NOT NULL;"), "t")
        run(target, """UPDATE ci_optout.blocks SET challenge=NULL,expires_at=NULL
          WHERE challenge IS NOT NULL OR expires_at IS NOT NULL;""")
        expect(run(target, "SELECT count(*) FROM ci_optout.blocks WHERE challenge IS NOT NULL OR expires_at IS NOT NULL;"), "0")
        def unavailable():
            run(target, f"""SET ROLE service_role;
            DO $$ BEGIN
              PERFORM ci_optout.try_import({w},'restore-old@example.invalid');
              RAISE EXCEPTION 'Incomplete restore accepted a write';
            EXCEPTION WHEN SQLSTATE 'Z0097' THEN NULL;
            END $$;""")
        unavailable()
        # Load one key at a time. A missing historical generation must not
        # silently disappear from the registry. Use fresh destination Vault IDs.
        run(target, """CREATE TEMP TABLE expected(g integer, checksum bytea);
COPY expected FROM STDIN;
""" + registry + """
\\.
INSERT INTO ci_optout.versions SELECT g,vault.create_secret('not-restored'),checksum FROM expected;""")
        unavailable()
        def hydrate(rows):
            run(target, """BEGIN;
CREATE TEMP TABLE material(g integer, value text) ON COMMIT DROP;
COPY material FROM STDIN;
""" + rows + """
\\.
DO $$ BEGIN
  PERFORM vault.update_secret(v.vault_id,m.value)
    FROM material m JOIN ci_optout.versions v ON m.g=v.generation;
END $$;
COMMIT;""", private=True)
        hydrate(keys.splitlines()[1])
        unavailable()
        hydrate(keys.splitlines()[0])
        later = f"""SELECT count(*) FROM ci_optout.blocks WHERE workspace_id={w}
          AND fingerprint=ANY(ci_optout.tags({w},'later-optout@example.invalid'));"""
        expect(run(target, later), "0")
        def reconcile(rows):
            # For fixed synthetic addresses only. Transfer rows as COPY data.
            if tuple(row[0] for row in rows) != tuple(range(41, 43)):
                return False
            if any(scope != workspace or not address.endswith("@example.invalid")
                   or any(c in address for c in "\t\n\r\\")
                   for _, scope, address in rows):
                return False
            data = "\n".join(scope + "\t" + addr for _, scope, addr in rows)
            run(target, """BEGIN;
CREATE TEMP TABLE pending(workspace_id uuid NOT NULL,address text NOT NULL) ON COMMIT DROP;
COPY pending FROM STDIN;
""" + data + """
\\.
INSERT INTO ci_optout.blocks(workspace_id,fingerprint)
  SELECT workspace_id,ci_optout.tag(workspace_id,address) FROM pending ON CONFLICT DO NOTHING;
COMMIT;""", private=True)
            return True

        before_replay = run(target, "SELECT count(*) FROM ci_optout.blocks;")
        for invalid in ((), ledger[:1], ledger[1:], ledger[::-1], (ledger[0], ledger[0]),
                        (ledger[0], (42, "unknown", ledger[1][2]))):
            expect(reconcile(invalid), False)
            expect(run(target, "SELECT count(*) FROM ci_optout.blocks;"), before_replay)
        expect(reconcile(ledger), True)
        expect(reconcile(ledger), True)
        expect(run(target, later), "1")
        expect(int(run(target, "SELECT count(*) FROM ci_optout.blocks;")), int(before_replay) + 2)
        def imported(address):
            return run(target, f"SET ROLE service_role; SELECT ci_optout.try_import({w},'{address}');")
        expect(imported("RESTORE-OLD@example.invalid"), "blocked")
        expect(imported("after-rotation@example.invalid"), "blocked")
        expect(imported("allowed@example.invalid"), "inserted")
        expect(imported("LATER-OPTOUT@example.invalid"), "blocked")
        expect(imported("last-optout@example.invalid"), "blocked")
        print("Independent synthetic ledger passed: incomplete, duplicate, out-of-order and wrong-scope batches refused")
        def confirm_from_restore(token):
            return f"SET ROLE service_role; SELECT ci_optout.confirm_email({w},'restore-old@example.invalid','{token}',true);"
        expect(run(target, confirm_from_restore(challenge), private=True), "f")
        expect(imported("restore-old@example.invalid"), "blocked")
        fresh = run(target, f"SET ROLE service_role; SELECT ci_optout.request_email({w},'restore-old@example.invalid');", private=True)
        if not fresh or fresh == challenge:
            raise RuntimeError("Expected a fresh recovery confirmation")
        expect(run(target, confirm_from_restore(challenge), private=True), "f")
        action = confirm_from_restore(fresh)
        expect(run(target, action, private=True), "t")
        expect(run(target, action, private=True), "f")
        expect(imported("after-rotation@example.invalid"), "blocked")
        expect(imported("later-optout@example.invalid"), "blocked")
        print("Separate database restore passed: missing keys, historical and current blocks, late opt-out, stale links rejected, fresh one-use confirmation")
    finally:
        run("postgres", f"DROP DATABASE {target};", admin=True)


restore_drill()

# Exercise the same temporary database with the pinned frontend screens.
def browser_rejoin():
    import shutil
    import tempfile
    chrome = shutil.which("google-chrome")
    if not chrome:
        raise RuntimeError("Chrome missing from CI runner")
    with tempfile.TemporaryDirectory() as deps:
        subprocess.run(["npm", "install", "--prefix", deps, "--no-audit", "--no-fund",
                        "--ignore-scripts", "playwright-core@1.56.0"], check=True, timeout=45)
        subprocess.run(["node", "scripts/rejoin/check.mjs", sys.argv[1], deps],
                       env=dict(os.environ, CHROME_BIN=chrome), check=True, timeout=55)


browser_rejoin()
