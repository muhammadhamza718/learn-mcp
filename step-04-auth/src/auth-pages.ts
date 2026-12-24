function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// JSON.stringify alone can contain "</script>" or HTML-significant characters,
// so escape them before embedding a value inside an inline <script>.
function jsonForScript(value: string): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.4; }
      label { display: block; margin-top: 0.75rem; }
      input { width: 100%; padding: 0.5rem; margin-top: 0.25rem; }
      button { margin-top: 1rem; margin-right: 0.5rem; padding: 0.6rem 1rem; }
      .muted { color: #555; }
      #status { margin-top: 1rem; min-height: 1.25rem; }
      code { word-break: break-word; }
    </style>
  </head>
  <body>
    ${body}
  </body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Defense in depth for the sign-in and consent screens: no framing,
      // no referrer leakage, and no MIME sniffing.
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'",
    },
  });
}

export function loginPage(request: Request): Response {
  const url = new URL(request.url);
  const oauthParams = new URLSearchParams(url.searchParams);
  const ssoError = oauthParams.get("error_description") || oauthParams.get("error") || "";
  oauthParams.delete("error");
  oauthParams.delete("error_description");
  const oauthQuery = oauthParams.toString();
  const clientId = oauthParams.get("client_id") ?? "";

  return page(
    "Sign in",
    `
    <h1>Sign in</h1>
    <p class="muted">Sign in to continue to the MCP client.</p>
    ${clientId ? `<p class="muted">Client: <code>${escapeHtml(clientId)}</code></p>` : ""}
    <label>Email <input id="email" type="email" autocomplete="email" /></label>
    <label>Name (for sign up) <input id="name" type="text" autocomplete="name" /></label>
    <label>Password <input id="password" type="password" autocomplete="current-password" /></label>
    <div>
      <button id="signin" type="button">Sign in</button>
      <button id="signup" type="button">Create account</button>
      <button id="sso" type="button">Sign in with company SSO</button>
    </div>
    <p id="status" class="muted" role="status"></p>
    <script>
      const oauthQuery = ${jsonForScript(oauthQuery)};
      const ssoError = ${jsonForScript(ssoError)};
      const status = document.getElementById('status');
      const email = document.getElementById('email');
      const name = document.getElementById('name');
      const password = document.getElementById('password');
      if (ssoError) status.textContent = ssoError;

      async function post(path, body) {
        const res = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, data };
      }

      async function continueFlow(created) {
        if (!oauthQuery) {
          status.textContent = 'Signed in.';
          return;
        }
        const res = await fetch('/api/auth/oauth2/continue', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ oauth_query: oauthQuery, selected: !created, created: !!created }),
          credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.url) {
          location.href = data.url;
          return;
        }
        status.textContent = data.message || data.error_description || 'Could not continue the sign-in flow.';
      }

      document.getElementById('signin').addEventListener('click', async () => {
        status.textContent = 'Signing in...';
        const result = await post('/api/auth/sign-in/email', { email: email.value, password: password.value });
        if (!result.ok) {
          status.textContent = result.data.message || result.data.error_description || 'Sign-in failed.';
          return;
        }
        await continueFlow(false);
      });

      document.getElementById('signup').addEventListener('click', async () => {
        status.textContent = 'Creating account...';
        const result = await post('/api/auth/sign-up/email', {
          name: name.value || email.value,
          email: email.value,
          password: password.value,
        });
        if (!result.ok) {
          status.textContent = result.data.message || result.data.error_description || 'Sign-up failed.';
          return;
        }
        await continueFlow(true);
      });

      document.getElementById('sso').addEventListener('click', async () => {
        const workEmail = email.value.trim();
        if (!workEmail) {
          status.textContent = 'Enter your work email to use company SSO.';
          return;
        }
        status.textContent = 'Redirecting to your company identity provider...';
        const result = await post('/sso/start', { email: workEmail, oauth_query: oauthQuery });
        if (result.ok && result.data.url) {
          location.href = result.data.url;
          return;
        }
        status.textContent = result.data.message || result.data.error_description || result.data.error || 'Could not start SSO sign-in.';
      });
    </script>
  `,
  );
}

export function consentPage(request: Request): Response {
  const url = new URL(request.url);
  const oauthQuery = url.searchParams.toString();
  const clientId = url.searchParams.get("client_id") ?? "Unknown client";
  const scope = url.searchParams.get("scope") ?? "";

  return page(
    "Consent",
    `
    <h1>Authorize MCP client</h1>
    <p>The client below is requesting access to your account.</p>
    <p><strong>Client:</strong> <code>${escapeHtml(clientId)}</code></p>
    ${scope ? `<p><strong>Scopes:</strong> <code>${escapeHtml(scope)}</code></p>` : ""}
    <div>
      <button id="allow" type="button">Allow</button>
      <button id="deny" type="button">Deny</button>
    </div>
    <p id="status" class="muted" role="status"></p>
    <script>
      const oauthQuery = ${jsonForScript(oauthQuery)};
      const status = document.getElementById('status');

      async function decide(accept) {
        status.textContent = accept ? 'Allowing...' : 'Denying...';
        const res = await fetch('/api/auth/oauth2/consent', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accept, oauth_query: oauthQuery }),
          credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        if (data.url) {
          location.href = data.url;
          return;
        }
        status.textContent = data.message || data.error_description || 'Could not submit consent.';
      }

      document.getElementById('allow').addEventListener('click', () => decide(true));
      document.getElementById('deny').addEventListener('click', () => decide(false));
    </script>
  `,
  );
}
