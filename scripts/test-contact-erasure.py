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
