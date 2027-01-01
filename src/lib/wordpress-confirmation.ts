import { randomBytes } from "node:crypto";

type PendingSignup = {
  step: "confirm-signup";
  email: string;
  ticket: string;
  subject: string;
};

// Internal renderer only. Serve on the same origin as the callback and confirmation POST.
export function wordpressConfirmation(proof: PendingSignup, siteKey: string) {
  if (
    proof.step !== "confirm-signup" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(siteKey)
  )
    throw new Error("Invalid signup configuration");
  const nonce = randomBytes(24).toString("base64");
  const data = JSON.stringify({
    email: proof.email,
    subject: proof.subject,
    ticket: proof.ticket,
  }).replaceAll("<", "\\u003c");
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Create your workspace | Veloce</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;color:#171717;background:#fff;font:16px/1.5 system-ui,sans-serif}
main{max-width:30rem;margin:clamp(24px,10vh,100px) auto;padding:0 20px 32px}
header{font-weight:900;letter-spacing:-.055em;font-size:24px}header span{background:#ffe44c;padding:0 6px;margin-right:6px}
h1{font-size:clamp(30px,7vw,40px);line-height:1.06;letter-spacing:-.045em;margin:36px 0 12px}
p{color:#535353}strong{display:block;overflow-wrap:anywhere;color:#171717}
label{display:block;font-weight:650;margin-top:24px}
input,button{font:inherit;border:1px solid #aaa;border-radius:6px;width:100%;padding:12px}
input{margin:6px 0 16px}button{background:#171717;color:white;font-weight:650;cursor:pointer;border:0;margin-top:12px}
button:disabled{opacity:.6;cursor:default}a{color:inherit;text-underline-offset:3px}
:focus-visible{outline:3px solid #3154bb;outline-offset:3px}
</style></head><body><main>
<header><span aria-hidden="true">V</span>Veloce</header>
<h1>Create your workspace</h1>
<p>You're using WordPress.com with <strong id="address"></strong></p>
<form method="post">
<label for="workspace">Workspace name</label>
<input id="workspace" required maxlength="80" autocomplete="organization" placeholder="Artist, business or project">
<div class="cf-turnstile" data-sitekey="${siteKey}" data-size="flexible" data-callback="verified"
 data-expired-callback="expired" data-error-callback="failed"></div>
<button disabled>Create workspace</button>
</form>
<p role="status" aria-live="polite">Waiting for verification…</p>
<noscript>Enable JavaScript to finish signing up.</noscript>
<a href="/api/auth/oauth/wordpress">Use another WordPress.com account</a>
</main>
<script nonce="${nonce}">
(() => {
  history.replaceState(null, "", location.pathname);
  const proof = ${data};
  const form = document.querySelector("form");
  const button = document.querySelector("button");
  const input = document.querySelector("input");
  const status = document.querySelector("[role=status]");
  const link = document.querySelector("a");
  document.getElementById("address").textContent = proof.email;
  let token = "", sent = false;
  function update(value, message) {
    if (sent) return;
    token = value;
    button.disabled = !token || !input.value.trim();
    status.textContent = message;
  }
  window.verified = value => update(value, "");
  window.expired = () => update("", "Verification expired. Please verify again.");
  window.failed = () => { update("", "Verification failed. Please restart signup."); return true; };
  input.addEventListener("input", () => update(token, status.textContent));
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (sent || !token || !input.value.trim()) return;
    sent = true;
    input.disabled = button.disabled = true;
    link.hidden = true;
    status.textContent = "Creating your workspace…";
    try {
      const result = await fetch("/api/auth/oauth/wordpress/confirm", {
        method:"POST", credentials:"same-origin", redirect:"error", cache:"no-store",
        signal:AbortSignal.timeout(15000), headers:{"Content-Type":"application/json"},
        body:JSON.stringify({...proof,name:input.value.trim(),confirmed:true,turnstile_token:token})
      });
      if (!result.ok || (await result.json()).accepted !== true) throw Error();
      form.hidden = true;
      document.querySelector("h1").textContent = "Workspace created";
      status.textContent = "Opening your workspace…";
      link.href = "/oauth/wordpress/continue";
      link.textContent = "Continue to your workspace";
      location.replace(link.href);
    } catch {
      status.textContent = "We couldn’t confirm your workspace. Start again to check your account.";
      link.textContent = "Restart signup";
    }
    link.hidden = false;
  });
})();
</script>
<script nonce="${nonce}" defer src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>
</body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; frame-src https://challenges.cloudflare.com; script-src 'nonce-${nonce}' 'strict-dynamic'; style-src 'nonce-${nonce}'`,
    },
  });
}
