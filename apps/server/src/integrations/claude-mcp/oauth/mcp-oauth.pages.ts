// Server-rendered pages for the MCP OAuth flow. Every dynamic value is escaped.

export function esc(value: unknown): string {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function layout(title: string, body: string, script = ''): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · Docmost</title>
<style>
  :root { color-scheme: light dark; --fg:#1f2328; --muted:#59636e; --bg:#f6f8fa; --card:#fff; --line:#d1d9e0; --accent:#1f6feb; --danger:#cf222e; }
  @media (prefers-color-scheme: dark) { :root { --fg:#e6edf3; --muted:#9198a1; --bg:#0d1117; --card:#151b23; --line:#3d444d; --accent:#4493f8; --danger:#f85149; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px; background:var(--bg); color:var(--fg);
         font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  main { width:100%; max-width:400px; background:var(--card); border:1px solid var(--line); border-radius:12px; padding:28px; }
  h1 { font-size:20px; margin:0 0 8px; }
  p { margin:0 0 16px; color:var(--muted); }
  strong { color:var(--fg); }
  ul { margin:0 0 20px; padding-left:20px; color:var(--muted); }
  label { display:block; font-size:13px; font-weight:600; margin:12px 0 4px; }
  input { width:100%; padding:9px 11px; border:1px solid var(--line); border-radius:8px; background:transparent; color:var(--fg); font:inherit; }
  .row { display:flex; gap:8px; margin-top:20px; }
  button { flex:1; padding:10px 14px; border-radius:8px; border:1px solid var(--line); background:transparent; color:var(--fg); font:inherit; font-weight:600; cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  .error { color:var(--danger); min-height:1.5em; margin:12px 0 0; }
  .who { padding:10px 12px; border:1px solid var(--line); border-radius:8px; margin:0 0 16px; color:var(--fg); }
  code { font-size:13px; }
</style></head>
<body><main>${body}</main>${script ? `<script>${script}</script>` : ''}</body></html>`;
}

export function errorPage(message: string): string {
  return layout(
    'Authorization error',
    `<h1>Can’t connect</h1><p>${esc(message)}</p><p>Close this window and try connecting again from your app.</p>`,
  );
}

export function loginPage(clientLabel: string): string {
  return layout(
    'Sign in',
    `<h1>Sign in to Docmost</h1>
<p><strong>${esc(clientLabel)}</strong> wants to connect to your Docmost account. Sign in first.</p>
<form id="login">
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="username" required>
  <label for="password">Password</label>
  <input id="password" type="password" autocomplete="current-password" required>
  <div class="row"><button class="primary" type="submit">Sign in</button></div>
  <p class="error" id="error" role="alert"></p>
</form>`,
    `document.getElementById('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('error');
  err.textContent = '';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: document.getElementById('email').value, password: document.getElementById('password').value }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { err.textContent = json.message || 'Sign-in failed.'; return; }
    if (json.data && (json.data.userHasMfa || json.data.requiresMfaSetup)) {
      err.textContent = 'This account uses two-factor sign-in. Sign in to Docmost in this browser first, then reload this page.';
      return;
    }
    location.reload();
  } catch { err.textContent = 'Could not reach Docmost.'; }
});`,
  );
}

export function consentPage(opts: {
  clientLabel: string;
  redirectHost: string;
  userName: string;
  userEmail: string;
  requestId: string;
  csrf: string;
}): string {
  return layout(
    'Allow access',
    `<h1>Allow access?</h1>
<p><strong>${esc(opts.clientLabel)}</strong> (returns to <code>${esc(opts.redirectHost)}</code>) wants to use your Docmost account.</p>
<div class="who">Signed in as <strong>${esc(opts.userName)}</strong><br><span>${esc(opts.userEmail)}</span></div>
<p>It will be able to:</p>
<ul>
  <li>read and search pages you can see</li>
  <li>create, edit and delete pages you can edit</li>
  <li>read and add comments</li>
</ul>
<p>Edits appear under your name. Only allow apps you trust.</p>
<form method="post" action="/api/mcp-oauth/authorize">
  <input type="hidden" name="request_id" value="${esc(opts.requestId)}">
  <input type="hidden" name="csrf" value="${esc(opts.csrf)}">
  <div class="row">
    <button type="submit" name="decision" value="deny">Deny</button>
    <button class="primary" type="submit" name="decision" value="allow">Allow</button>
  </div>
</form>`,
  );
}
