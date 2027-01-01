export const WEB_UI_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>orc sync · Read-Only Console</title>
    <link rel="stylesheet" href="/ui/app.css" />
  </head>
  <body>
    <div id="boot-screen" class="boot-screen" aria-live="polite">
      <div class="boot-card">
        <span class="brand-mark" aria-hidden="true"></span>
        <span class="boot-text">Connecting to orc sync…</span>
      </div>
    </div>

    <section id="login-view" class="login-shell" hidden aria-label="Sign in">
      <div class="login-card">
        <div class="login-header">
          <div class="brand-lockup">
            <span class="brand-mark" aria-hidden="true"></span>
            <span class="brand-title">orc sync</span>
            <span class="pill pill-amber">Read-Only</span>
          </div>
          <p class="login-subtitle">Inspect synced work sessions, domains, providers, settings, devices, and changelog.</p>
        </div>

        <div id="login-notice" class="banner banner-warn" hidden role="status"></div>
        <div id="login-error" class="banner banner-danger" hidden role="alert"></div>

        <div class="auth-mode-box">
          <div class="auth-mode-row">
            <span class="auth-mode-label">Auth Mode</span>
            <span id="login-auth-mode-pill" class="pill pill-info">Checking…</span>
          </div>
          <p id="login-auth-mode-hint" class="auth-mode-hint"></p>
        </div>

        <form id="login-form" class="login-form" autocomplete="off">
          <label class="field-label" for="token-input">Access Token</label>
          <div class="token-input-wrap">
            <input
              id="token-input"
              class="input input-mono"
              name="token"
              type="password"
              autocomplete="current-password"
              placeholder="Paste access token…"
              required
            />
            <button
              id="token-toggle-btn"
              class="btn btn-ghost btn-sm"
              type="button"
              aria-label="Show token"
            >Show</button>
          </div>
          <button id="login-submit-btn" class="btn btn-primary btn-block" type="submit">
            Sign In
          </button>
        </form>

        <p class="login-footnote">
          Authenticated via HttpOnly cookie · Strictly read-only · Zero external requests
        </p>
      </div>
    </section>

    <div id="app-shell" class="app-shell" hidden>
      <header class="topbar">
        <div class="topbar-left">
          <button
            id="nav-toggle-btn"
            class="btn btn-ghost btn-icon nav-toggle-btn"
            type="button"
            aria-label="Toggle navigation"
            aria-expanded="false"
          >☰</button>
          <div class="brand-lockup">
            <span class="brand-mark" aria-hidden="true"></span>
            <span class="brand-title">orc sync</span>
            <span class="pill pill-amber">Read-Only</span>
          </div>
          <div class="status-cluster" aria-label="Server status">
            <span id="header-dialect-pill" class="pill pill-neutral mono">—</span>
            <span id="header-seq-pill" class="pill pill-teal mono">seq #0</span>
          </div>
        </div>

        <div class="topbar-right">
          <span id="header-updated-at" class="meta-text mono hide-sm" title="Last refreshed"></span>
          <button
            id="auto-refresh-btn"
            class="btn btn-ghost btn-sm"
            type="button"
            aria-pressed="false"
            title="Toggle 15-second auto-refresh"
          >
            <span class="status-dot" aria-hidden="true"></span>
            <span id="auto-refresh-label">Auto: Off</span>
          </button>
          <button id="manual-refresh-btn" class="btn btn-secondary btn-sm" type="button">
            Refresh
          </button>
          <button id="logout-btn" class="btn btn-ghost btn-sm" type="button">
            Sign Out
          </button>
        </div>
      </header>

      <div class="app-body">
        <div id="nav-backdrop" class="nav-backdrop" hidden></div>
        <aside id="sidebar" class="sidebar" aria-label="Primary navigation">
          <nav class="nav-list" id="nav-list">
            <button class="nav-item" type="button" data-view="overview">
              <span class="nav-item-label">Overview</span>
            </button>
            <div class="nav-section-title">Workspace</div>
            <button class="nav-item" type="button" data-view="work_session">
              <span class="nav-item-label">Work Sessions</span>
              <span class="nav-count mono" data-count="work_session">0</span>
            </button>
            <button class="nav-item" type="button" data-view="domain">
              <span class="nav-item-label">Domains</span>
              <span class="nav-count mono" data-count="domain">0</span>
            </button>
            <button class="nav-item" type="button" data-view="provider">
              <span class="nav-item-label">Providers</span>
              <span class="nav-count mono" data-count="provider">0</span>
            </button>
            <button class="nav-item" type="button" data-view="setting">
              <span class="nav-item-label">Settings</span>
              <span class="nav-count mono" data-count="setting">0</span>
            </button>
            <div class="nav-section-title">Sync</div>
            <button class="nav-item" type="button" data-view="devices">
              <span class="nav-item-label">Devices</span>
              <span class="nav-count mono" data-count="devices">0</span>
            </button>
            <button class="nav-item" type="button" data-view="changelog">
              <span class="nav-item-label">Changelog</span>
              <span class="nav-count mono" data-count="changelog">0</span>
            </button>
          </nav>

          <div class="sidebar-footer">
            <div class="sidebar-meta-row">
              <span class="meta-label">Auth</span>
              <span id="sidebar-auth-kind" class="mono meta-value">—</span>
            </div>
            <div class="sidebar-meta-row">
              <span class="meta-label">Mode</span>
              <span class="mono meta-value">read-only</span>
            </div>
          </div>
        </aside>

        <main id="workspace" class="workspace" tabindex="-1">
          <div id="global-error" class="banner banner-danger" hidden role="alert">
            <span id="global-error-text"></span>
            <button id="global-retry-btn" class="btn btn-secondary btn-sm" type="button">Retry</button>
          </div>
          <div id="view-root" class="view-root"></div>
        </main>
      </div>
    </div>

    <div id="drawer-backdrop" class="drawer-backdrop" hidden></div>
    <aside
      id="detail-drawer"
      class="detail-drawer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="drawer-title"
      hidden
    >
      <div class="drawer-header">
        <div class="drawer-title-group">
          <div id="drawer-badges" class="drawer-badges"></div>
          <h2 id="drawer-title" class="drawer-title">Details</h2>
          <p id="drawer-subtitle" class="drawer-subtitle mono"></p>
        </div>
        <button id="drawer-close-btn" class="btn btn-ghost btn-icon" type="button" aria-label="Close details">
          ×
        </button>
      </div>
      <div id="drawer-body" class="drawer-body"></div>
    </aside>

    <script src="/ui/app.js" defer></script>
  </body>
</html>
`;

export const WEB_UI_CSS = `:root {
  color-scheme: light;

  /* Warm light palette */
  --bg-canvas: #faf7f2;
  --bg-surface: #ffffff;
  --bg-elevated: #f5efe6;
  --bg-subtle: #fcf9f4;
  --bg-code: #f6f1e9;
  --bg-hover: #f4ece0;

  --border: #e6ddd0;
  --border-subtle: #efe8dd;
  --border-strong: #d3c5b2;

  --text-primary: #27211b;
  --text-secondary: #544a40;
  --text-muted: #786c5f;

  --accent: #bd591d;
  --accent-strong: #9f4613;
  --accent-warm: #dc7b38;
  --accent-soft: rgba(189, 89, 29, 0.1);
  --accent-border: rgba(189, 89, 29, 0.28);
  --accent-ink: #ffffff;

  --emerald: #1e7e5c;
  --emerald-soft: rgba(30, 126, 92, 0.1);
  --emerald-border: rgba(30, 126, 92, 0.26);

  --teal: #187076;
  --teal-soft: rgba(24, 112, 118, 0.1);
  --teal-border: rgba(24, 112, 118, 0.26);

  --coral: #be3a2b;
  --coral-soft: rgba(190, 58, 43, 0.09);
  --coral-border: rgba(190, 58, 43, 0.26);

  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI",
    "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;

  --radius-sm: 7px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --header-h: 60px;
  --sidebar-w: 240px;

  --shadow-xs: 0 1px 2px rgba(45, 34, 22, 0.05);
  --shadow-sm: 0 2px 8px rgba(45, 34, 22, 0.06), 0 1px 2px rgba(45, 34, 22, 0.04);
  --shadow-md: 0 10px 28px rgba(45, 34, 22, 0.09), 0 2px 6px rgba(45, 34, 22, 0.05);
  --shadow-lg: 0 20px 56px rgba(45, 34, 22, 0.14), 0 4px 14px rgba(45, 34, 22, 0.06);
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

html,
body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--bg-canvas);
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}

button,
input,
select {
  font: inherit;
  color: inherit;
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
summary:focus-visible,
[tabindex]:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.sr-only {
  position: fixed;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* Boot screen */
.boot-screen {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--bg-canvas);
}

.boot-card {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  padding: 14px 22px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sm);
  color: var(--text-secondary);
  font-weight: 500;
}

/* Brand */
.brand-lockup {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.brand-mark {
  width: 14px;
  height: 14px;
  border-radius: 4px;
  background: linear-gradient(135deg, var(--accent-warm), var(--accent));
  box-shadow: 0 0 0 3px var(--accent-soft);
  flex-shrink: 0;
}

.brand-title {
  font-weight: 700;
  font-size: 15px;
  letter-spacing: -0.015em;
  color: var(--text-primary);
  white-space: nowrap;
}

/* Login Gate */
.login-shell {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background:
    radial-gradient(760px 420px at 50% 0%, rgba(220, 123, 56, 0.12), transparent 72%),
    var(--bg-canvas);
}

.login-card {
  width: 100%;
  max-width: 448px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 32px;
  box-shadow: var(--shadow-md);
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.login-header {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.login-subtitle {
  margin: 0;
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1.55;
}

.auth-mode-box {
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.auth-mode-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.auth-mode-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
  font-weight: 600;
}

.auth-mode-hint {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.5;
}

.login-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.token-input-wrap {
  display: flex;
  gap: 8px;
  align-items: stretch;
}

.token-input-wrap .input {
  flex: 1;
  min-width: 0;
}

.login-footnote {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--text-muted);
  text-align: center;
}

/* Inputs & Buttons */
.input,
.select {
  height: 36px;
  padding: 0 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 13px;
  transition: border-color 0.15s ease, box-shadow 0.15s ease, background-color 0.15s ease;
}

.input::placeholder {
  color: var(--text-muted);
}

.input:hover,
.select:hover {
  border-color: var(--border-strong);
}

.input:focus,
.select:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
  outline: none;
}

.input-mono {
  font-family: var(--font-mono);
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-sm {
  height: 31px;
  padding: 0 11px;
  font-size: 12px;
}

.btn-icon {
  width: 34px;
  height: 34px;
  padding: 0;
  font-size: 18px;
  line-height: 1;
}

.btn-block {
  width: 100%;
}

.btn-primary {
  background: var(--accent);
  color: var(--accent-ink);
  border-color: var(--accent);
  font-weight: 600;
  box-shadow: var(--shadow-xs);
}

.btn-primary:hover:not(:disabled) {
  background: var(--accent-strong);
  border-color: var(--accent-strong);
}

.btn-secondary {
  background: var(--bg-surface);
  color: var(--text-primary);
  border-color: var(--border);
  box-shadow: var(--shadow-xs);
}

.btn-secondary:hover:not(:disabled) {
  background: var(--bg-elevated);
  border-color: var(--border-strong);
}

.btn-ghost {
  background: transparent;
  color: var(--text-secondary);
  border-color: transparent;
}

.btn-ghost:hover:not(:disabled) {
  background: var(--bg-elevated);
  color: var(--text-primary);
}

.btn-active {
  background: var(--emerald-soft);
  border-color: var(--emerald-border);
  color: var(--emerald);
  font-weight: 600;
}

.btn-active:hover:not(:disabled) {
  background: var(--emerald-soft);
  border-color: var(--emerald);
  color: var(--emerald);
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--border-strong);
  flex-shrink: 0;
}

.btn-active .status-dot {
  background: var(--emerald);
  box-shadow: 0 0 0 3px var(--emerald-soft);
}

/* Pills & Badges */
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.45;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  white-space: nowrap;
}

.pill-amber {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-strong);
}

.pill-emerald {
  background: var(--emerald-soft);
  border-color: var(--emerald-border);
  color: var(--emerald);
}

.pill-teal,
.pill-info {
  background: var(--teal-soft);
  border-color: var(--teal-border);
  color: var(--teal);
}

.pill-coral,
.pill-danger {
  background: var(--coral-soft);
  border-color: var(--coral-border);
  color: var(--coral);
}

.pill-neutral {
  background: var(--bg-elevated);
  border-color: var(--border);
  color: var(--text-secondary);
}

/* Banners */
.banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 15px;
  border-radius: var(--radius-md);
  font-size: 13px;
  border: 1px solid var(--border);
}

.banner-danger {
  background: var(--coral-soft);
  border-color: var(--coral-border);
  color: var(--coral);
}

.banner-warn {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-strong);
}

/* App Shell */
.app-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  height: var(--header-h);
  padding: 0 22px;
  background: rgba(255, 255, 255, 0.9);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--border);
  box-shadow: var(--shadow-xs);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}

.topbar-left,
.topbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.status-cluster {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin-left: 6px;
  padding-left: 14px;
  border-left: 1px solid var(--border);
}

.meta-text {
  font-size: 12px;
  color: var(--text-muted);
}

.nav-toggle-btn {
  display: none;
}

.app-body {
  flex: 1;
  display: flex;
  min-height: calc(100vh - var(--header-h));
}

/* Sidebar */
.sidebar {
  position: sticky;
  top: var(--header-h);
  height: calc(100vh - var(--header-h));
  width: var(--sidebar-w);
  flex-shrink: 0;
  background: var(--bg-subtle);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 18px 12px 16px;
  overflow-y: auto;
}

.nav-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.nav-section-title {
  padding: 16px 11px 5px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--text-muted);
}

.nav-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.nav-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.nav-item.is-active {
  background: var(--bg-surface);
  border-color: var(--accent-border);
  color: var(--accent-strong);
  font-weight: 600;
  box-shadow: var(--shadow-xs);
}

.nav-count {
  font-size: 11px;
  color: var(--text-muted);
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid transparent;
}

.nav-item.is-active .nav-count {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-strong);
}

.sidebar-footer {
  margin-top: 20px;
  padding: 11px 12px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.sidebar-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
}

.meta-label {
  color: var(--text-muted);
}

.meta-value {
  color: var(--text-primary);
  font-weight: 500;
}

.nav-backdrop {
  position: fixed;
  inset: var(--header-h) 0 0 0;
  background: rgba(39, 33, 27, 0.34);
  backdrop-filter: blur(2px);
  z-index: 25;
}

/* Main Workspace */
.workspace {
  flex: 1;
  min-width: 0;
  padding: 28px 36px 52px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.view-root {
  display: flex;
  flex-direction: column;
  gap: 20px;
  max-width: 1280px;
  width: 100%;
  margin: 0 auto;
}

.view-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.view-title {
  margin: 0;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text-primary);
}

.view-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--text-muted);
}

/* KPI Grid */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(176px, 1fr));
  gap: 14px;
}

.kpi-card {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 17px 18px;
  box-shadow: var(--shadow-xs);
  display: flex;
  flex-direction: column;
  gap: 7px;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
}

.kpi-card:hover {
  border-color: var(--accent-border);
  box-shadow: var(--shadow-sm);
  transform: translateY(-1px);
}

.kpi-card-accent {
  background: linear-gradient(145deg, #fff8f0 0%, #ffffff 72%);
  border-color: var(--accent-border);
}

.kpi-label {
  font-size: 12px;
  color: var(--text-muted);
  font-weight: 600;
}

.kpi-value {
  font-size: 28px;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.025em;
  color: var(--text-primary);
}

.kpi-card-accent .kpi-value {
  color: var(--accent);
}

.kpi-sub {
  font-size: 12px;
  color: var(--text-muted);
}

/* Panel / Card */
.panel {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  flex-wrap: wrap;
}

.panel-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--text-primary);
}

.panel-body {
  padding: 16px 18px;
}

/* Domain Filter Pills */
.pill-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.filter-pill {
  padding: 6px 13px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: var(--shadow-xs);
  transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.filter-pill:hover {
  border-color: var(--border-strong);
  background: var(--bg-subtle);
  color: var(--text-primary);
}

.filter-pill.is-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-strong);
  font-weight: 600;
}

/* Toolbar */
.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-xs);
}

.toolbar-search {
  flex: 1;
  min-width: 220px;
  max-width: 380px;
}

.toolbar-spacer {
  flex: 1;
}

.checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 36px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  transition: background-color 0.14s ease;
}

.checkbox-label:hover {
  background: var(--bg-subtle);
  color: var(--text-primary);
}

.checkbox-label input {
  accent-color: var(--accent);
  width: 15px;
  height: 15px;
  margin: 0;
}

/* Data Tables */
.table-wrap {
  width: 100%;
  overflow-x: auto;
}

.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.data-table th {
  text-align: left;
  padding: 11px 16px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
  background: var(--bg-subtle);
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}

.data-table td {
  padding: 13px 16px;
  border-bottom: 1px solid var(--border-subtle);
  vertical-align: middle;
  color: var(--text-secondary);
}

.data-table tbody tr:last-child td {
  border-bottom: 0;
}

.data-table tbody tr.is-clickable {
  cursor: pointer;
  transition: background-color 0.12s ease;
}

.data-table tbody tr.is-clickable:hover {
  background: var(--bg-hover);
}

.data-table tbody tr.is-deleted td {
  opacity: 0.62;
}

.cell-primary {
  color: var(--text-primary);
  font-weight: 600;
  word-break: break-word;
}

.cell-secondary {
  margin-top: 3px;
  font-size: 12px;
  color: var(--text-muted);
  word-break: break-word;
}

.cell-code {
  color: var(--accent-strong);
  font-weight: 600;
  white-space: nowrap;
}

.cell-nowrap {
  white-space: nowrap;
}

.cell-truncate {
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Pagination & Footer */
.panel-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 18px;
  border-top: 1px solid var(--border);
  background: var(--bg-subtle);
  font-size: 12px;
  color: var(--text-muted);
  flex-wrap: wrap;
}

.pager-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* Empty & Loading states */
.empty-state {
  padding: 48px 24px;
  text-align: center;
  color: var(--text-muted);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.empty-state-title {
  color: var(--text-primary);
  font-weight: 600;
  font-size: 14px;
}

.loading-row {
  padding: 36px 20px;
  text-align: center;
  color: var(--text-muted);
  font-size: 13px;
}

/* Changelog feed */
.changelog-list {
  display: flex;
  flex-direction: column;
}

.changelog-item {
  padding: 13px 18px;
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition: background-color 0.12s ease;
}

.changelog-item:hover {
  background: var(--bg-subtle);
}

.changelog-item:last-child {
  border-bottom: 0;
}

.changelog-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.changelog-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.changelog-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--text-muted);
}

.link-btn {
  background: none;
  border: 0;
  padding: 0;
  color: var(--text-primary);
  font-weight: 600;
  cursor: pointer;
  text-align: left;
  word-break: break-all;
}

.link-btn:hover {
  color: var(--accent);
  text-decoration: underline;
}

/* Detail Drawer */
.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(39, 33, 27, 0.34);
  backdrop-filter: blur(2px);
}

.detail-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 50;
  width: min(700px, 100vw);
  background: var(--bg-surface);
  border-left: 1px solid var(--border);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
}

.drawer-header {
  padding: 20px 24px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}

.drawer-title-group {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.drawer-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.drawer-title {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: var(--text-primary);
  word-break: break-word;
}

.drawer-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--text-muted);
  word-break: break-all;
}

.drawer-body {
  flex: 1;
  overflow-y: auto;
  padding: 22px 24px 40px;
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.drawer-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.drawer-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.drawer-section-title {
  margin: 0;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--text-muted);
}

.kv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 12px 16px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px 16px;
}

.kv-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.kv-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}

.kv-value {
  font-size: 13px;
  color: var(--text-primary);
  word-break: break-word;
}

.prose-box {
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px 16px;
  font-size: 13px;
  line-height: 1.65;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

/* Task & Sub-item cards inside Drawer */
.item-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sub-card {
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.sub-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.sub-card-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.sub-card-title {
  font-weight: 600;
  color: var(--text-primary);
  word-break: break-word;
}

.sub-card-body {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.sub-card-error {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--coral-soft);
  border: 1px solid var(--coral-border);
  font-size: 12px;
  color: var(--coral);
  white-space: pre-wrap;
  word-break: break-word;
}

.bullet-list {
  margin: 0;
  padding-left: 18px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-secondary);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* Collapsible JSON / Details */
.code-details {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-code);
  overflow: hidden;
}

.code-details summary {
  padding: 11px 14px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  background: var(--bg-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  list-style: none;
}

.code-details summary::-webkit-details-marker {
  display: none;
}

.code-details[open] summary {
  border-bottom: 1px solid var(--border);
}

.code-block-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  font-size: 11px;
  color: var(--text-muted);
}

.code-pre {
  margin: 0;
  padding: 14px;
  overflow-x: auto;
  max-height: 420px;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
  color: #3a3028;
  background: var(--bg-code);
  white-space: pre;
}

/* Timeline */
.timeline {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.timeline-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 13px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  flex-wrap: wrap;
}

.timeline-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.timeline-right {
  font-size: 12px;
  color: var(--text-muted);
}

/* Responsive */
@media (max-width: 960px) {
  .nav-toggle-btn {
    display: inline-flex;
  }

  .sidebar {
    position: fixed;
    top: var(--header-h);
    left: 0;
    bottom: 0;
    height: auto;
    z-index: 30;
    background: var(--bg-surface);
    box-shadow: var(--shadow-lg);
    transform: translateX(-100%);
    transition: transform 0.2s ease;
  }

  .sidebar.is-open {
    transform: translateX(0);
  }

  .workspace {
    padding: 20px 18px 40px;
  }

  .toolbar-search {
    max-width: none;
    flex-basis: 100%;
  }

  .hide-sm {
    display: none;
  }
}

@media (max-width: 640px) {
  .topbar {
    padding: 0 12px;
  }

  .status-cluster {
    display: none;
  }

  .kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }

  .kpi-card {
    padding: 14px;
  }

  .kpi-value {
    font-size: 24px;
  }

  .toolbar .select {
    flex: 1;
    min-width: 140px;
  }

  .data-table th,
  .data-table td {
    padding: 10px 12px;
  }

  .drawer-header,
  .drawer-body {
    padding-left: 16px;
    padding-right: 16px;
  }
}
`;

export const WEB_UI_JS = `(() => {
  'use strict';

  const PAGE_LIMIT = 20;
  const AUTO_REFRESH_MS = 15000;

  const state = {
    authenticated: false,
    authMode: 'server_token',
    authKind: '',
    activeView: 'overview',
    overview: null,
    devicesById: new Map(),
    autoRefresh: false,
    autoRefreshTimer: null,
    refreshInFlight: false,
    lastRefreshedAt: null,
    overviewDomain: '',
    entityFilters: {
      work_session: { domain: '', q: '', includeDeleted: false, offset: 0 },
      domain: { domain: '', q: '', includeDeleted: false, offset: 0 },
      provider: { domain: '', q: '', includeDeleted: false, offset: 0 },
      setting: { domain: '', q: '', includeDeleted: false, offset: 0 },
    },
    deviceSearch: '',
    changelog: {
      type: '',
      domain: '',
      deviceId: '',
      items: [],
      hasMore: false,
      nextBeforeSeq: null,
      loadingMore: false,
    },
    drawerOpen: false,
    navOpen: false,
  };

  // Core DOM refs
  const bootScreen = document.getElementById('boot-screen');
  const loginView = document.getElementById('login-view');
  const loginNotice = document.getElementById('login-notice');
  const loginError = document.getElementById('login-error');
  const loginAuthModePill = document.getElementById('login-auth-mode-pill');
  const loginAuthModeHint = document.getElementById('login-auth-mode-hint');
  const loginForm = document.getElementById('login-form');
  const tokenInput = document.getElementById('token-input');
  const tokenToggleBtn = document.getElementById('token-toggle-btn');
  const loginSubmitBtn = document.getElementById('login-submit-btn');

  const appShell = document.getElementById('app-shell');
  const navToggleBtn = document.getElementById('nav-toggle-btn');
  const navBackdrop = document.getElementById('nav-backdrop');
  const sidebar = document.getElementById('sidebar');
  const navList = document.getElementById('nav-list');
  const headerDialectPill = document.getElementById('header-dialect-pill');
  const headerSeqPill = document.getElementById('header-seq-pill');
  const headerUpdatedAt = document.getElementById('header-updated-at');
  const autoRefreshBtn = document.getElementById('auto-refresh-btn');
  const autoRefreshLabel = document.getElementById('auto-refresh-label');
  const manualRefreshBtn = document.getElementById('manual-refresh-btn');
  const logoutBtn = document.getElementById('logout-btn');
  const sidebarAuthKind = document.getElementById('sidebar-auth-kind');
  const globalError = document.getElementById('global-error');
  const globalErrorText = document.getElementById('global-error-text');
  const globalRetryBtn = document.getElementById('global-retry-btn');
  const viewRoot = document.getElementById('view-root');

  const drawerBackdrop = document.getElementById('drawer-backdrop');
  const detailDrawer = document.getElementById('detail-drawer');
  const drawerBadges = document.getElementById('drawer-badges');
  const drawerTitle = document.getElementById('drawer-title');
  const drawerSubtitle = document.getElementById('drawer-subtitle');
  const drawerBody = document.getElementById('drawer-body');
  const drawerCloseBtn = document.getElementById('drawer-close-btn');

  // ---- Safe DOM helpers ----

  function el(tag, options, children) {
    const node = document.createElement(tag);
    if (options) {
      if (options.className) node.className = options.className;
      if (options.text !== undefined) node.textContent = String(options.text);
      if (options.type) node.type = options.type;
      if (options.title) node.title = options.title;
      if (options.attrs) {
        for (const [k, v] of Object.entries(options.attrs)) {
          if (v !== undefined && v !== null) node.setAttribute(k, String(v));
        }
      }
      if (options.onClick) node.addEventListener('click', options.onClick);
    }
    if (children !== undefined) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === null || child === undefined || child === false) continue;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      }
    }
    return node;
  }

  function makePill(text, tone, mono) {
    const classes = ['pill', tone ? 'pill-' + tone : 'pill-neutral'];
    if (mono) classes.push('mono');
    return el('span', { className: classes.join(' '), text });
  }

  function statusTone(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'completed' || s === 'done' || s === 'passed' || s === 'approved' || s === 'upsert' || s === 'enabled' || s === 'active') {
      return 'emerald';
    }
    if (s === 'running' || s === 'executing' || s === 'in_progress' || s === 'verifying' || s === 'reviewing') {
      return 'teal';
    }
    if (s === 'failed' || s === 'error' || s === 'blocked' || s === 'cancelled' || s === 'canceled' || s === 'rejected' || s === 'delete' || s === 'deleted') {
      return 'coral';
    }
    if (s === 'planning' || s === 'draft' || s === 'paused' || s === 'pending' || s === 'queued' || s === 'waiting' || s === 'proposed') {
      return 'amber';
    }
    return 'neutral';
  }

  function formatRelativeTime(iso) {
    if (!iso) return '—';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return String(iso);
    const diffSec = Math.round((Date.now() - ts) / 1000);
    if (diffSec < 0) return 'just now';
    if (diffSec < 5) return 'just now';
    if (diffSec < 60) return diffSec + 's ago';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return diffMin + 'm ago';
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return diffHr + 'h ago';
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) return diffDay + 'd ago';
    return new Date(ts).toISOString().slice(0, 10);
  }

  function formatIsoShort(iso) {
    if (!iso) return '—';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return String(iso);
    return new Date(ts).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  }

  function formatTimeOnly(date) {
    if (!date) return '';
    return date.toTimeString().slice(0, 8);
  }

  function prettyJson(value) {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }

  async function copyText(text, buttonEl) {
    const original = buttonEl.textContent;
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      const ta = document.createElement('textarea');
      ta.className = 'sr-only';
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      document.body.removeChild(ta);
    }
    buttonEl.textContent = copied ? 'Copied!' : 'Copy failed';
    setTimeout(() => {
      buttonEl.textContent = original;
    }, 1500);
  }

  function buildJsonDetails(title, data, defaultOpen) {
    const jsonText = prettyJson(data);
    const details = document.createElement('details');
    details.className = 'code-details';
    if (defaultOpen) details.open = true;

    const summary = el('summary', null, [
      el('span', { text: title }),
      el('span', { className: 'meta-text mono', text: jsonText.length + ' chars' }),
    ]);

    const copyBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      text: 'Copy JSON',
      onClick: () => {
        void copyText(jsonText, copyBtn);
      },
    });

    const toolbar = el('div', { className: 'code-block-toolbar' }, [
      el('span', { className: 'mono', text: 'application/json' }),
      copyBtn,
    ]);

    const pre = el('pre', { className: 'code-pre', text: jsonText });
    details.append(summary, toolbar, pre);
    return details;
  }

  function deviceDisplayName(deviceId) {
    if (!deviceId) return '—';
    const d = state.devicesById.get(deviceId);
    return d ? d.name : deviceId;
  }

  // ---- API Layer ----

  class UnauthorizedError extends Error {
    constructor() {
      super('Session expired');
      this.name = 'UnauthorizedError';
    }
  }

  async function apiGet(path) {
    const res = await fetch(path, { credentials: 'same-origin' });
    if (res.status === 401) {
      handleSessionExpired();
      throw new UnauthorizedError();
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg = (data && data.message) || ('Request failed (HTTP ' + res.status + ')');
      throw new Error(msg);
    }
    return data;
  }

  function showGlobalError(msg) {
    if (!globalError || !globalErrorText) return;
    globalErrorText.textContent = msg;
    globalError.hidden = false;
  }

  function clearGlobalError() {
    if (!globalError || !globalErrorText) return;
    globalError.hidden = true;
    globalErrorText.textContent = '';
  }

  // ---- Auth & Shell Transitions ----

  function updateAuthModeCopy(mode) {
    state.authMode = mode || 'server_token';
    if (!loginAuthModePill || !loginAuthModeHint) return;
    if (state.authMode === 'ui_token') {
      loginAuthModePill.textContent = 'UI Token';
      loginAuthModePill.className = 'pill pill-amber';
      loginAuthModeHint.textContent =
        'Enter the dedicated read-only Web UI token configured on this sync server.';
    } else {
      loginAuthModePill.textContent = 'Bootstrap / Device Token';
      loginAuthModePill.className = 'pill pill-teal';
      loginAuthModeHint.textContent =
        'Enter the server bootstrap token or any registered device token.';
    }
  }

  function showLoginGate(noticeText) {
    state.authenticated = false;
    stopAutoRefresh();
    closeDrawer();
    closeMobileNav();
    if (bootScreen) bootScreen.hidden = true;
    if (appShell) appShell.hidden = true;
    if (loginView) loginView.hidden = false;
    if (loginError) {
      loginError.hidden = true;
      loginError.textContent = '';
    }
    if (loginNotice) {
      if (noticeText) {
        loginNotice.textContent = noticeText;
        loginNotice.hidden = false;
      } else {
        loginNotice.hidden = true;
        loginNotice.textContent = '';
      }
    }
    updateAuthModeCopy(state.authMode);
    if (tokenInput) {
      tokenInput.value = '';
      tokenInput.focus();
    }
  }

  function handleSessionExpired() {
    showLoginGate('Your session has expired. Please sign in again.');
  }

  function showAppShell() {
    state.authenticated = true;
    if (bootScreen) bootScreen.hidden = true;
    if (loginView) loginView.hidden = true;
    if (appShell) appShell.hidden = false;
    if (sidebarAuthKind) sidebarAuthKind.textContent = state.authKind || state.authMode || '—';
  }

  async function checkAuthAndBoot() {
    try {
      const res = await fetch('/api/v1/ui/auth/status', { credentials: 'same-origin' });
      const status = await res.json();
      updateAuthModeCopy(status.authMode);
      if (status.authenticated) {
        state.authKind = status.authKind || '';
        showAppShell();
        await refreshAll();
      } else {
        showLoginGate('');
      }
    } catch {
      showLoginGate('Unable to reach sync server auth endpoint.');
    }
  }

  // ---- Auto-refresh & Navigation ----

  function setAutoRefresh(enabled) {
    state.autoRefresh = enabled;
    if (state.autoRefreshTimer) {
      clearInterval(state.autoRefreshTimer);
      state.autoRefreshTimer = null;
    }
    if (autoRefreshBtn) {
      autoRefreshBtn.classList.toggle('btn-active', enabled);
      autoRefreshBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    }
    if (autoRefreshLabel) {
      autoRefreshLabel.textContent = enabled ? 'Auto: 15s' : 'Auto: Off';
    }
    if (enabled) {
      state.autoRefreshTimer = setInterval(() => {
        if (!state.authenticated || document.hidden || state.refreshInFlight) return;
        void refreshAll({ silent: true });
      }, AUTO_REFRESH_MS);
    }
  }

  function stopAutoRefresh() {
    setAutoRefresh(false);
  }

  function openMobileNav() {
    state.navOpen = true;
    if (sidebar) sidebar.classList.add('is-open');
    if (navBackdrop) navBackdrop.hidden = false;
    if (navToggleBtn) navToggleBtn.setAttribute('aria-expanded', 'true');
  }

  function closeMobileNav() {
    state.navOpen = false;
    if (sidebar) sidebar.classList.remove('is-open');
    if (navBackdrop) navBackdrop.hidden = true;
    if (navToggleBtn) navToggleBtn.setAttribute('aria-expanded', 'false');
  }

  function setActiveView(viewName, options) {
    state.activeView = viewName;
    closeMobileNav();
    if (options && options.domain !== undefined) {
      if (state.entityFilters[viewName]) {
        state.entityFilters[viewName].domain = options.domain;
        state.entityFilters[viewName].offset = 0;
      }
    }
    updateNavHighlight();
    void renderActiveView();
  }

  function updateNavHighlight() {
    if (!navList) return;
    const buttons = navList.querySelectorAll('.nav-item');
    for (const btn of buttons) {
      btn.classList.toggle('is-active', btn.getAttribute('data-view') === state.activeView);
    }
  }

  function updateSidebarCounts(overview) {
    if (!overview || !overview.stats) return;
    const counts = overview.stats.entityCounts || {};
    const map = {
      work_session: counts.work_session ? counts.work_session.active : 0,
      domain: counts.domain ? counts.domain.active : 0,
      provider: counts.provider ? counts.provider.active : 0,
      setting: counts.setting ? counts.setting.active : 0,
      devices: overview.stats.deviceCount || 0,
      changelog: overview.stats.changelogCount || 0,
    };
    for (const [key, val] of Object.entries(map)) {
      const node = document.querySelector('[data-count="' + key + '"]');
      if (node) node.textContent = String(val);
    }
    if (headerDialectPill) headerDialectPill.textContent = overview.dialect || 'unknown';
    if (headerSeqPill) headerSeqPill.textContent = 'seq #' + String(overview.latestSeq ?? 0);
  }

  async function loadOverviewAndDevices() {
    const [overview, devicesRes] = await Promise.all([
      apiGet('/api/v1/ui/overview'),
      apiGet('/api/v1/ui/devices'),
    ]);
    state.overview = overview;
    state.devicesById.clear();
    for (const d of devicesRes.items || []) {
      state.devicesById.set(d.id, d);
    }
    updateSidebarCounts(overview);
    state.lastRefreshedAt = new Date();
    if (headerUpdatedAt) {
      headerUpdatedAt.textContent = 'Updated ' + formatTimeOnly(state.lastRefreshedAt);
    }
  }

  async function refreshAll(options) {
    if (state.refreshInFlight) return;
    state.refreshInFlight = true;
    if (manualRefreshBtn && !(options && options.silent)) {
      manualRefreshBtn.disabled = true;
      manualRefreshBtn.textContent = 'Refreshing…';
    }
    clearGlobalError();
    try {
      await loadOverviewAndDevices();
      updateNavHighlight();
      await renderActiveView();
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) {
        showGlobalError(err instanceof Error ? err.message : 'Failed to load data.');
      }
    } finally {
      state.refreshInFlight = false;
      if (manualRefreshBtn) {
        manualRefreshBtn.disabled = false;
        manualRefreshBtn.textContent = 'Refresh';
      }
    }
  }

  // ---- View Rendering ----

  function showPanelLoadError(panel, message) {
    panel.replaceChildren(
      el('div', { className: 'empty-state' }, [
        el('div', { className: 'empty-state-title', text: 'Failed to load data' }),
        el('div', { text: message }),
      ]),
    );
  }

  async function runPanelLoad(panel, fallbackMsg, fn, isStale) {
    clearGlobalError();
    try {
      await fn();
    } catch (err) {
      if (isStale && isStale()) return;
      if (!(err instanceof UnauthorizedError)) {
        const msg = err instanceof Error ? err.message : fallbackMsg;
        showGlobalError(msg);
        showPanelLoadError(panel, msg);
      }
    }
  }

  async function renderActiveView() {
    if (!viewRoot) return;
    clearGlobalError();
    try {
      if (state.activeView === 'overview') {
        await renderOverviewView();
      } else if (state.activeView === 'work_session') {
        await renderWorkSessionsView();
      } else if (
        state.activeView === 'domain' ||
        state.activeView === 'provider' ||
        state.activeView === 'setting'
      ) {
        await renderGenericEntityView(state.activeView);
      } else if (state.activeView === 'devices') {
        await renderDevicesView();
      } else if (state.activeView === 'changelog') {
        await renderChangelogView();
      }
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) {
        showGlobalError(err instanceof Error ? err.message : 'Failed to load view.');
      }
    }
  }

  // 1. Overview
  async function renderOverviewView() {
    const ov = state.overview;
    const stats = ov ? ov.stats : null;
    const counts = stats ? stats.entityCounts : {};
    const domains = (stats && stats.domains) || [];

    const header = el('div', { className: 'view-header' }, [
      el('div', null, [
        el('h1', { className: 'view-title', text: 'Overview' }),
        el('p', {
          className: 'view-subtitle',
          text: ov
            ? 'Sync server ' + ov.protocolVersion + ' · ' + ov.dialect + ' · Read-only snapshot'
            : 'Sync server overview',
        }),
      ]),
    ]);

    function kpiCard(label, value, sub, targetView, accent) {
      return el(
        'button',
        {
          type: 'button',
          className: 'kpi-card' + (accent ? ' kpi-card-accent' : ''),
          onClick: () => setActiveView(targetView),
        },
        [
          el('span', { className: 'kpi-label', text: label }),
          el('span', { className: 'kpi-value mono', text: String(value) }),
          el('span', { className: 'kpi-sub', text: sub }),
        ],
      );
    }

    const wsCounts = counts.work_session || { active: 0, deleted: 0 };
    const domCounts = counts.domain || { active: 0, deleted: 0 };
    const provCounts = counts.provider || { active: 0, deleted: 0 };
    const setCounts = counts.setting || { active: 0, deleted: 0 };

    const kpiGrid = el('div', { className: 'kpi-grid' }, [
      kpiCard('Latest Seq', '#' + (stats ? stats.latestSeq : 0), 'Monotonic changelog head', 'changelog', true),
      kpiCard(
        'Work Sessions',
        wsCounts.active,
        wsCounts.deleted > 0 ? wsCounts.deleted + ' deleted' : 'Active sessions',
        'work_session',
        false,
      ),
      kpiCard(
        'Domains',
        domCounts.active,
        domCounts.deleted > 0 ? domCounts.deleted + ' deleted' : 'Configured domains',
        'domain',
        false,
      ),
      kpiCard(
        'Providers',
        provCounts.active,
        provCounts.deleted > 0 ? provCounts.deleted + ' deleted' : 'Model providers',
        'provider',
        false,
      ),
      kpiCard(
        'Settings',
        setCounts.active,
        setCounts.deleted > 0 ? setCounts.deleted + ' deleted' : 'Synced settings',
        'setting',
        false,
      ),
      kpiCard('Devices', stats ? stats.deviceCount : 0, 'Registered clients', 'devices', false),
      kpiCard('Changelog', stats ? stats.changelogCount : 0, 'Total history events', 'changelog', false),
    ]);

    // Domain filter pills
    const pillBar = el('div', { className: 'pill-bar' });
    const allPill = el('button', {
      type: 'button',
      className: 'filter-pill' + (state.overviewDomain === '' ? ' is-active' : ''),
      text: 'All domains',
      onClick: () => {
        state.overviewDomain = '';
        void renderActiveView();
      },
    });
    pillBar.appendChild(allPill);

    for (const slug of domains) {
      pillBar.appendChild(
        el('button', {
          type: 'button',
          className: 'filter-pill mono' + (state.overviewDomain === slug ? ' is-active' : ''),
          text: slug,
          onClick: () => {
            state.overviewDomain = slug;
            void renderActiveView();
          },
        }),
      );
    }

    const recentBody = el('div', { className: 'changelog-list' }, [
      el('div', { className: 'loading-row', text: 'Loading recent activity…' }),
    ]);

    const panelActions = el('div', { className: 'pager-actions' });
    if (state.overviewDomain) {
      panelActions.appendChild(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          text: 'View sessions in ' + state.overviewDomain,
          onClick: () => setActiveView('work_session', { domain: state.overviewDomain }),
        }),
      );
    }
    panelActions.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Open Changelog →',
        onClick: () => setActiveView('changelog'),
      }),
    );

    const recentPanel = el('section', { className: 'panel' }, [
      el('div', { className: 'panel-header' }, [
        el('h2', {
          className: 'panel-title',
          text: state.overviewDomain
            ? 'Recent Activity · ' + state.overviewDomain
            : 'Recent Activity',
        }),
        panelActions,
      ]),
      recentBody,
    ]);

    viewRoot.replaceChildren(header, kpiGrid, pillBar, recentPanel);

    const params = new URLSearchParams({ limit: '12' });
    if (state.overviewDomain) params.set('domain', state.overviewDomain);
    await runPanelLoad(recentBody, 'Failed to load recent activity.', async () => {
      const changesRes = await apiGet('/api/v1/ui/changes?' + params.toString());
      const items = changesRes.items || [];
      if (items.length === 0) {
        recentBody.replaceChildren(
          el('div', { className: 'empty-state' }, [
            el('div', { className: 'empty-state-title', text: 'No recent activity' }),
            el('div', { text: 'Synced changes will appear here once devices push updates.' }),
          ]),
        );
        return;
      }

      recentBody.replaceChildren(...items.map((row) => buildChangelogRowNode(row, false)));
    });
  }

  // 2. Work Sessions
  function summarizeTasks(payload) {
    const tasks = payload && Array.isArray(payload.tasks) ? payload.tasks : [];
    if (tasks.length === 0) return '0 tasks';
    let done = 0;
    let failed = 0;
    for (const t of tasks) {
      const s = String((t && t.status) || '').toLowerCase();
      if (s === 'done' || s === 'completed') done++;
      else if (s === 'failed' || s === 'blocked') failed++;
    }
    let text = done + '/' + tasks.length + ' done';
    if (failed > 0) text += ' · ' + failed + ' issue';
    return text;
  }

  function extractPolicySummary(payload) {
    const policy = payload && payload.policy && typeof payload.policy === 'object' ? payload.policy : null;
    if (!policy) return '—';
    const parts = [];
    if (policy.complexity) parts.push(String(policy.complexity));
    if (policy.executionStyle) parts.push(String(policy.executionStyle));
    else if (policy.style) parts.push(String(policy.style));
    else if (policy.mode) parts.push(String(policy.mode));
    return parts.length > 0 ? parts.join(' / ') : '—';
  }

  async function renderWorkSessionsView() {
    const f = state.entityFilters.work_session;
    const domains = (state.overview && state.overview.stats && state.overview.stats.domains) || [];

    const header = el('div', { className: 'view-header' }, [
      el('div', null, [
        el('h1', { className: 'view-title', text: 'Work Sessions' }),
        el('p', {
          className: 'view-subtitle',
          text: 'Inspect synced sessions, tasks, plans, checkpoints, wrapups, and history.',
        }),
      ]),
    ]);

    const domainSelect = el('select', {
      className: 'select',
      attrs: { 'aria-label': 'Filter by domain' },
    });
    domainSelect.appendChild(el('option', { text: 'All domains', attrs: { value: '' } }));
    for (const slug of domains) {
      const opt = el('option', { text: slug, attrs: { value: slug } });
      if (f.domain === slug) opt.selected = true;
      domainSelect.appendChild(opt);
    }

    const searchInput = el('input', {
      type: 'search',
      className: 'input toolbar-search',
      attrs: { placeholder: 'Search sessions (code, title, goal, id)…', 'aria-label': 'Search work sessions' },
    });
    searchInput.value = f.q;
    let debounceTimer = null;

    const deletedCheckbox = el('input', { type: 'checkbox' });
    deletedCheckbox.checked = f.includeDeleted;

    const toolbar = el('div', { className: 'toolbar' }, [
      domainSelect,
      searchInput,
      el('label', { className: 'checkbox-label' }, [deletedCheckbox, 'Include deleted']),
    ]);

    const panel = el('section', { className: 'panel' }, [
      el('div', { className: 'loading-row', text: 'Loading work sessions…' }),
    ]);

    let panelReqSeq = 0;
    async function loadWorkSessionsPanel() {
      const seq = ++panelReqSeq;
      const isStale = () => seq !== panelReqSeq || !panel.isConnected;
      panel.replaceChildren(
        el('div', { className: 'loading-row', text: 'Loading work sessions…' }),
      );
      await runPanelLoad(
        panel,
        'Failed to load work sessions.',
        async () => {
          const params = new URLSearchParams({
            type: 'work_session',
            limit: String(PAGE_LIMIT),
            offset: String(f.offset),
          });
          if (f.domain) params.set('domain', f.domain);
          const q = f.q.trim();
          if (q) params.set('q', q);
          if (f.includeDeleted) params.set('includeDeleted', 'true');

          const res = await apiGet('/api/v1/ui/entities?' + params.toString());
          if (isStale()) return;
          const items = res.items || [];
          const total = res.total || 0;

          if (items.length === 0) {
            panel.replaceChildren(
              el('div', { className: 'empty-state' }, [
                el('div', { className: 'empty-state-title', text: 'No work sessions found' }),
                el('div', { text: 'Try adjusting your domain filter or search query.' }),
              ]),
            );
            return;
          }

          const tbody = document.createElement('tbody');
          for (const item of items) {
            const p = item.payload && typeof item.payload === 'object' ? item.payload : {};
            const code = p.code || item.entityId;
            const title = p.title || '(untitled session)';
            const status = item.deletedAt ? 'deleted' : (p.status || 'unknown');
            const domainSlug = item.domainSlug || p.domainSlug || '—';
            const policyText = extractPolicySummary(p);
            const taskSummary = summarizeTasks(p);

            const tr = el('tr', {
              className: 'is-clickable' + (item.deletedAt ? ' is-deleted' : ''),
              attrs: { tabindex: '0' },
              onClick: () => void openEntityDrawer('work_session', item.entityId),
            });
            tr.addEventListener('keydown', (ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                void openEntityDrawer('work_session', item.entityId);
              }
            });

            tr.append(
              el('td', { className: 'mono cell-code', text: String(code) }),
              el('td', null, [
                el('div', { className: 'cell-primary', text: String(title) }),
                p.goal ? el('div', { className: 'cell-secondary cell-truncate', text: String(p.goal) }) : null,
              ]),
              el('td', { className: 'cell-nowrap' }, [makePill(String(status), statusTone(status), false)]),
              el('td', { className: 'cell-nowrap' }, [makePill(String(domainSlug), 'neutral', true)]),
              el('td', { className: 'mono cell-nowrap', text: policyText }),
              el('td', { className: 'mono cell-nowrap', text: taskSummary }),
              el('td', {
                className: 'mono cell-nowrap',
                text: formatRelativeTime(item.updatedAt),
                title: formatIsoShort(item.updatedAt),
              }),
            );
            tbody.appendChild(tr);
          }

          const table = el('table', { className: 'data-table' }, [
            el('thead', null, [
              el('tr', null, [
                el('th', { text: 'Code' }),
                el('th', { text: 'Session' }),
                el('th', { text: 'Status' }),
                el('th', { text: 'Domain' }),
                el('th', { text: 'Policy' }),
                el('th', { text: 'Tasks' }),
                el('th', { text: 'Updated' }),
              ]),
            ]),
            tbody,
          ]);

          const footer = buildPaginationFooter(total, f.offset, PAGE_LIMIT, (newOffset) => {
            f.offset = newOffset;
            void loadWorkSessionsPanel();
          });

          panel.replaceChildren(el('div', { className: 'table-wrap' }, [table]), footer);
        },
        isStale,
      );
    }

    domainSelect.addEventListener('change', () => {
      f.domain = domainSelect.value;
      f.offset = 0;
      void loadWorkSessionsPanel();
    });

    searchInput.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (!panel.isConnected) return;
        f.q = searchInput.value;
        f.offset = 0;
        void loadWorkSessionsPanel();
      }, 250);
    });

    deletedCheckbox.addEventListener('change', () => {
      f.includeDeleted = deletedCheckbox.checked;
      f.offset = 0;
      void loadWorkSessionsPanel();
    });

    viewRoot.replaceChildren(header, toolbar, panel);
    await loadWorkSessionsPanel();
  }

  // 3. Generic Entities (Domains / Providers / Settings)
  const ENTITY_META = {
    domain: {
      title: 'Domains',
      subtitle: 'Synced domain definitions, bindings, policies, and allowed providers.',
    },
    provider: {
      title: 'Providers',
      subtitle: 'Synced model provider metadata (secrets are never transmitted).',
    },
    setting: {
      title: 'Settings',
      subtitle: 'Whitelisted cross-device configuration settings.',
    },
  };

  function summarizeSettingValue(val) {
    if (val === null || val === undefined) return 'null';
    if (Array.isArray(val)) return 'Array (' + val.length + ' items)';
    if (typeof val === 'object') {
      const keys = Object.keys(val);
      if (keys.length === 0) return '{}';
      const preview = keys.slice(0, 3).join(', ');
      return 'Object (' + keys.length + ' keys: ' + preview + (keys.length > 3 ? ', …' : '') + ')';
    }
    const str = String(val);
    return str.length > 64 ? str.slice(0, 64) + '…' : str;
  }

  async function renderGenericEntityView(entityType) {
    const meta = ENTITY_META[entityType];
    const f = state.entityFilters[entityType];

    const header = el('div', { className: 'view-header' }, [
      el('div', null, [
        el('h1', { className: 'view-title', text: meta.title }),
        el('p', { className: 'view-subtitle', text: meta.subtitle }),
      ]),
    ]);

    let debounceTimer = null;
    let panelReqSeq = 0;

    const searchInput = el('input', {
      type: 'search',
      className: 'input toolbar-search',
      attrs: { placeholder: 'Search ' + meta.title.toLowerCase() + '…', 'aria-label': 'Search ' + meta.title },
    });
    searchInput.value = f.q;

    const deletedCheckbox = el('input', { type: 'checkbox' });
    deletedCheckbox.checked = f.includeDeleted;

    const toolbar = el('div', { className: 'toolbar' }, [
      searchInput,
      el('label', { className: 'checkbox-label' }, [deletedCheckbox, 'Include deleted']),
    ]);

    const panel = el('section', { className: 'panel' }, [
      el('div', { className: 'loading-row', text: 'Loading ' + meta.title.toLowerCase() + '…' }),
    ]);

    async function loadGenericEntityPanel() {
      const seq = ++panelReqSeq;
      const isStale = () => seq !== panelReqSeq || !panel.isConnected;
      panel.replaceChildren(
        el('div', { className: 'loading-row', text: 'Loading ' + meta.title.toLowerCase() + '…' }),
      );
      await runPanelLoad(
        panel,
        'Failed to load ' + meta.title.toLowerCase() + '.',
        async () => {
          const params = new URLSearchParams({
            type: entityType,
            limit: String(PAGE_LIMIT),
            offset: String(f.offset),
          });
          const q = f.q.trim();
          if (q) params.set('q', q);
          if (f.includeDeleted) params.set('includeDeleted', 'true');

          const res = await apiGet('/api/v1/ui/entities?' + params.toString());
          if (isStale()) return;
          const items = res.items || [];
          const total = res.total || 0;

          if (items.length === 0) {
            panel.replaceChildren(
              el('div', { className: 'empty-state' }, [
                el('div', { className: 'empty-state-title', text: 'No ' + meta.title.toLowerCase() + ' found' }),
                el('div', { text: 'No synced records match the current filter.' }),
              ]),
            );
            return;
          }

          const tbody = document.createElement('tbody');
          for (const item of items) {
            const p = item.payload && typeof item.payload === 'object' ? item.payload : {};
            const tr = el('tr', {
              className: 'is-clickable' + (item.deletedAt ? ' is-deleted' : ''),
              attrs: { tabindex: '0' },
              onClick: () => void openEntityDrawer(entityType, item.entityId),
            });
            tr.addEventListener('keydown', (ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                void openEntityDrawer(entityType, item.entityId);
              }
            });

            if (entityType === 'domain') {
              const binding = p.defaultBinding && typeof p.defaultBinding === 'object' ? p.defaultBinding : null;
              const bindingLabel = binding
                ? [binding.harnessKind, binding.model || binding.providerId].filter(Boolean).join(' · ')
                : '—';
              tr.append(
                el('td', { className: 'mono cell-code', text: String(p.slug || item.entityId) }),
                el('td', null, [
                  el('div', { className: 'cell-primary', text: String(p.name || item.entityId) }),
                  p.description ? el('div', { className: 'cell-secondary cell-truncate', text: String(p.description) }) : null,
                ]),
                el('td', { className: 'mono cell-nowrap', text: bindingLabel }),
                el('td', { className: 'mono cell-nowrap', text: 'v' + item.version }),
                el('td', {
                  className: 'mono cell-nowrap',
                  text: formatRelativeTime(item.updatedAt),
                  title: formatIsoShort(item.updatedAt),
                }),
              );
            } else if (entityType === 'provider') {
              const enabled = p.enabled !== false && !item.deletedAt;
              tr.append(
                el('td', { className: 'mono cell-code', text: String(p.id || item.entityId) }),
                el('td', null, [
                  el('div', { className: 'cell-primary', text: String(p.name || item.entityId) }),
                  p.baseUrl ? el('div', { className: 'cell-secondary mono cell-truncate', text: String(p.baseUrl) }) : null,
                ]),
                el('td', { className: 'cell-nowrap' }, [makePill(String(p.kind || 'unknown'), 'info', true)]),
                el('td', { className: 'mono cell-nowrap', text: String(p.defaultModel || '—') }),
                el('td', { className: 'cell-nowrap' }, [
                  item.deletedAt
                    ? makePill('deleted', 'coral', false)
                    : makePill(enabled ? 'enabled' : 'disabled', enabled ? 'emerald' : 'neutral', false),
                ]),
                el('td', {
                  className: 'mono cell-nowrap',
                  text: formatRelativeTime(item.updatedAt),
                  title: formatIsoShort(item.updatedAt),
                }),
              );
            } else {
              tr.append(
                el('td', { className: 'mono cell-code', text: String(p.key || item.entityId) }),
                el('td', { className: 'mono cell-primary', text: item.deletedAt ? '(deleted)' : summarizeSettingValue(p.value) }),
                el('td', { className: 'mono cell-nowrap', text: 'v' + item.version }),
                el('td', {
                  className: 'mono cell-nowrap',
                  text: formatRelativeTime(item.updatedAt),
                  title: formatIsoShort(item.updatedAt),
                }),
              );
            }
            tbody.appendChild(tr);
          }

          const headCols =
            entityType === 'domain'
              ? ['Slug', 'Domain', 'Default Binding', 'Version', 'Updated']
              : entityType === 'provider'
                ? ['ID', 'Provider', 'Kind', 'Default Model', 'Status', 'Updated']
                : ['Setting Key', 'Value Summary', 'Version', 'Updated'];

          const table = el('table', { className: 'data-table' }, [
            el('thead', null, [el('tr', null, headCols.map((c) => el('th', { text: c })))]),
            tbody,
          ]);

          const footer = buildPaginationFooter(total, f.offset, PAGE_LIMIT, (newOffset) => {
            f.offset = newOffset;
            void loadGenericEntityPanel();
          });

          panel.replaceChildren(el('div', { className: 'table-wrap' }, [table]), footer);
        },
        isStale,
      );
    }

    searchInput.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (!panel.isConnected) return;
        f.q = searchInput.value;
        f.offset = 0;
        void loadGenericEntityPanel();
      }, 250);
    });

    deletedCheckbox.addEventListener('change', () => {
      f.includeDeleted = deletedCheckbox.checked;
      f.offset = 0;
      void loadGenericEntityPanel();
    });

    viewRoot.replaceChildren(header, toolbar, panel);
    await loadGenericEntityPanel();
  }

  function buildPaginationFooter(total, offset, limit, onPageChange) {
    const start = total === 0 ? 0 : offset + 1;
    const end = Math.min(total, offset + limit);
    const prevBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      text: 'Previous',
      onClick: () => onPageChange(Math.max(0, offset - limit)),
    });
    prevBtn.disabled = offset <= 0;

    const nextBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      text: 'Next',
      onClick: () => onPageChange(offset + limit),
    });
    nextBtn.disabled = offset + limit >= total;

    return el('div', { className: 'panel-footer' }, [
      el('span', { className: 'mono', text: 'Showing ' + start + '–' + end + ' of ' + total }),
      el('div', { className: 'pager-actions' }, [prevBtn, nextBtn]),
    ]);
  }

  // 4. Devices
  async function renderDevicesView() {
    const header = el('div', { className: 'view-header' }, [
      el('div', null, [
        el('h1', { className: 'view-title', text: 'Devices' }),
        el('p', {
          className: 'view-subtitle',
          text: 'Registered sync clients and their last-seen timestamps.',
        }),
      ]),
    ]);

    let allDevices = [];
    let devicesLoaded = false;

    const searchInput = el('input', {
      type: 'search',
      className: 'input toolbar-search',
      attrs: { placeholder: 'Filter devices by name or ID…', 'aria-label': 'Filter devices' },
    });
    searchInput.value = state.deviceSearch;
    searchInput.addEventListener('input', () => {
      state.deviceSearch = searchInput.value.trim();
      if (devicesLoaded) {
        renderDeviceTable(panel, allDevices);
      }
    });

    const toolbar = el('div', { className: 'toolbar' }, [searchInput]);
    const panel = el('section', { className: 'panel' }, [
      el('div', { className: 'loading-row', text: 'Loading devices…' }),
    ]);

    viewRoot.replaceChildren(header, toolbar, panel);

    await runPanelLoad(panel, 'Failed to load devices.', async () => {
      const res = await apiGet('/api/v1/ui/devices');
      allDevices = res.items || [];
      devicesLoaded = true;
      state.devicesById.clear();
      for (const d of allDevices) state.devicesById.set(d.id, d);
      renderDeviceTable(panel, allDevices);
    });
  }

  function renderDeviceTable(panel, allDevices) {
    const q = state.deviceSearch.toLowerCase();
    const filtered = q
      ? allDevices.filter(
          (d) =>
            String(d.name || '').toLowerCase().includes(q) ||
            String(d.id || '').toLowerCase().includes(q),
        )
      : allDevices;

    if (filtered.length === 0) {
      panel.replaceChildren(
        el('div', { className: 'empty-state' }, [
          el('div', { className: 'empty-state-title', text: 'No devices found' }),
          el('div', { text: q ? 'No devices match your filter.' : 'No devices have registered yet.' }),
        ]),
      );
      return;
    }

    const tbody = document.createElement('tbody');
    for (const d of filtered) {
      const tr = el('tr', null, [
        el('td', { className: 'cell-primary', text: String(d.name || '—') }),
        el('td', { className: 'mono', text: String(d.id || '—') }),
        el('td', {
          className: 'mono cell-nowrap',
          text: formatRelativeTime(d.createdAt),
          title: formatIsoShort(d.createdAt),
        }),
        el('td', {
          className: 'mono cell-nowrap',
          text: formatRelativeTime(d.lastSeenAt),
          title: formatIsoShort(d.lastSeenAt),
        }),
      ]);
      tbody.appendChild(tr);
    }

    const table = el('table', { className: 'data-table' }, [
      el('thead', null, [
        el('tr', null, [
          el('th', { text: 'Name' }),
          el('th', { text: 'Device ID' }),
          el('th', { text: 'Registered' }),
          el('th', { text: 'Last Seen' }),
        ]),
      ]),
      tbody,
    ]);

    panel.replaceChildren(
      el('div', { className: 'table-wrap' }, [table]),
      el('div', { className: 'panel-footer' }, [
        el('span', { className: 'mono', text: filtered.length + ' of ' + allDevices.length + ' devices' }),
      ]),
    );
  }

  // 5. Changelog
  function buildChangelogRowNode(row, showPayloadToggle) {
    const item = el('div', { className: 'changelog-item' });
    const entityBtn = el('button', {
      type: 'button',
      className: 'link-btn mono',
      text: String(row.entityId || '—'),
      onClick: () => void openEntityDrawer(row.entityType, row.entityId),
    });

    const mainLeft = el('div', { className: 'changelog-main' }, [
      makePill('#' + row.seq, 'teal', true),
      makePill(String(row.op || 'upsert'), statusTone(row.op), true),
      makePill(String(row.entityType || 'unknown'), 'neutral', true),
      entityBtn,
      row.domainSlug ? makePill(String(row.domainSlug), 'amber', true) : null,
      el('span', { className: 'meta-text mono', text: 'v' + row.version }),
    ]);

    const metaRight = el('div', { className: 'changelog-meta' }, [
      el('span', {
        className: 'mono',
        text: deviceDisplayName(row.deviceId),
        title: 'Device ID: ' + (row.deviceId || ''),
      }),
      el('span', {
        className: 'mono',
        text: formatRelativeTime(row.createdAt),
        title: formatIsoShort(row.createdAt),
      }),
    ]);

    let payloadBox = null;
    if (showPayloadToggle && row.payload !== undefined && row.payload !== null) {
      const toggleBtn = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Payload',
        onClick: () => {
          if (!payloadBox) {
            payloadBox = buildJsonDetails('Change #' + row.seq + ' Payload', row.payload, true);
            item.appendChild(payloadBox);
            toggleBtn.textContent = 'Hide Payload';
          } else {
            payloadBox.hidden = !payloadBox.hidden;
            toggleBtn.textContent = payloadBox.hidden ? 'Payload' : 'Hide Payload';
          }
        },
      });
      metaRight.appendChild(toggleBtn);
    }

    item.appendChild(el('div', { className: 'changelog-row' }, [mainLeft, metaRight]));
    return item;
  }

  async function renderChangelogView() {
    const cl = state.changelog;
    const domains = (state.overview && state.overview.stats && state.overview.stats.domains) || [];

    const header = el('div', { className: 'view-header' }, [
      el('div', null, [
        el('h1', { className: 'view-title', text: 'Changelog' }),
        el('p', {
          className: 'view-subtitle',
          text: 'Latest-first audit feed of every synced upsert and delete.',
        }),
      ]),
    ]);

    const typeSelect = el('select', {
      className: 'select',
      attrs: { 'aria-label': 'Filter by entity type' },
    });
    const typeOptions = [
      ['', 'All entity types'],
      ['work_session', 'work_session'],
      ['domain', 'domain'],
      ['provider', 'provider'],
      ['setting', 'setting'],
    ];
    for (const [val, label] of typeOptions) {
      const opt = el('option', { text: label, attrs: { value: val } });
      if (cl.type === val) opt.selected = true;
      typeSelect.appendChild(opt);
    }
    typeSelect.addEventListener('change', () => {
      cl.type = typeSelect.value;
      void renderActiveView();
    });

    const domainSelect = el('select', {
      className: 'select',
      attrs: { 'aria-label': 'Filter by domain' },
    });
    domainSelect.appendChild(el('option', { text: 'All domains', attrs: { value: '' } }));
    for (const slug of domains) {
      const opt = el('option', { text: slug, attrs: { value: slug } });
      if (cl.domain === slug) opt.selected = true;
      domainSelect.appendChild(opt);
    }
    domainSelect.addEventListener('change', () => {
      cl.domain = domainSelect.value;
      void renderActiveView();
    });

    const deviceSelect = el('select', {
      className: 'select',
      attrs: { 'aria-label': 'Filter by device' },
    });
    deviceSelect.appendChild(el('option', { text: 'All devices', attrs: { value: '' } }));
    for (const d of state.devicesById.values()) {
      const opt = el('option', { text: d.name + ' (' + d.id + ')', attrs: { value: d.id } });
      if (cl.deviceId === d.id) opt.selected = true;
      deviceSelect.appendChild(opt);
    }
    deviceSelect.addEventListener('change', () => {
      cl.deviceId = deviceSelect.value;
      void renderActiveView();
    });

    const toolbar = el('div', { className: 'toolbar' }, [typeSelect, domainSelect, deviceSelect]);
    const listContainer = el('div', { className: 'changelog-list' }, [
      el('div', { className: 'loading-row', text: 'Loading changelog…' }),
    ]);
    const footerContainer = el('div', { className: 'panel-footer' });
    const panel = el('section', { className: 'panel' }, [listContainer, footerContainer]);

    viewRoot.replaceChildren(header, toolbar, panel);

    const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (cl.type) params.set('type', cl.type);
    if (cl.domain) params.set('domain', cl.domain);
    if (cl.deviceId) params.set('deviceId', cl.deviceId);

    await runPanelLoad(listContainer, 'Failed to load changelog.', async () => {
      const res = await apiGet('/api/v1/ui/changes?' + params.toString());
      cl.items = res.items || [];
      cl.hasMore = Boolean(res.hasMore);
      cl.nextBeforeSeq = res.nextBeforeSeq ?? null;

      paintChangelogList(listContainer, footerContainer);
    });
  }

  function paintChangelogList(listContainer, footerContainer) {
    const cl = state.changelog;
    if (cl.items.length === 0) {
      listContainer.replaceChildren(
        el('div', { className: 'empty-state' }, [
          el('div', { className: 'empty-state-title', text: 'No changelog entries' }),
          el('div', { text: 'Try clearing one or more filters.' }),
        ]),
      );
      footerContainer.replaceChildren(el('span', { className: 'mono', text: '0 entries loaded' }));
      return;
    }

    listContainer.replaceChildren(...cl.items.map((row) => buildChangelogRowNode(row, true)));

    const footerChildren = [
      el('span', { className: 'mono', text: cl.items.length + ' entries loaded' }),
    ];
    if (cl.hasMore && cl.nextBeforeSeq !== null) {
      const loadMoreBtn = el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: cl.loadingMore ? 'Loading…' : 'Load older (before #' + cl.nextBeforeSeq + ')',
        onClick: async () => {
          if (cl.loadingMore) return;
          cl.loadingMore = true;
          loadMoreBtn.disabled = true;
          loadMoreBtn.textContent = 'Loading…';
          try {
            const params = new URLSearchParams({
              limit: String(PAGE_LIMIT),
              beforeSeq: String(cl.nextBeforeSeq),
            });
            if (cl.type) params.set('type', cl.type);
            if (cl.domain) params.set('domain', cl.domain);
            if (cl.deviceId) params.set('deviceId', cl.deviceId);
            const more = await apiGet('/api/v1/ui/changes?' + params.toString());
            cl.items = cl.items.concat(more.items || []);
            cl.hasMore = Boolean(more.hasMore);
            cl.nextBeforeSeq = more.nextBeforeSeq ?? null;
          } catch (err) {
            if (!(err instanceof UnauthorizedError)) {
              showGlobalError(err instanceof Error ? err.message : 'Failed to load older changes.');
            }
          } finally {
            cl.loadingMore = false;
            paintChangelogList(listContainer, footerContainer);
          }
        },
      });
      loadMoreBtn.disabled = cl.loadingMore;
      footerChildren.push(loadMoreBtn);
    }
    footerContainer.replaceChildren(...footerChildren);
  }

  // ---- Detail Drawer ----

  function openDrawerShell(title, subtitle, badges) {
    state.drawerOpen = true;
    if (drawerBadges) drawerBadges.replaceChildren(...(badges || []));
    if (drawerTitle) drawerTitle.textContent = title;
    if (drawerSubtitle) drawerSubtitle.textContent = subtitle;
    if (drawerBody) {
      drawerBody.replaceChildren(el('div', { className: 'loading-row', text: 'Loading details…' }));
    }
    if (drawerBackdrop) drawerBackdrop.hidden = false;
    if (detailDrawer) detailDrawer.hidden = false;
    if (drawerCloseBtn) drawerCloseBtn.focus();
  }

  function closeDrawer() {
    state.drawerOpen = false;
    if (drawerBackdrop) drawerBackdrop.hidden = true;
    if (detailDrawer) detailDrawer.hidden = true;
  }

  function makeKvGrid(entries) {
    const grid = el('div', { className: 'kv-grid' });
    for (const [label, value, isMono] of entries) {
      if (value === undefined || value === null || value === '') continue;
      grid.appendChild(
        el('div', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: label }),
          el('span', { className: 'kv-value' + (isMono ? ' mono' : ''), text: String(value) }),
        ]),
      );
    }
    return grid;
  }

  function makeSection(title, content, countText) {
    const head = el('div', { className: 'drawer-section-header' }, [
      el('h3', { className: 'drawer-section-title', text: title }),
      countText !== undefined ? el('span', { className: 'meta-text mono', text: String(countText) }) : null,
    ]);
    return el('section', { className: 'drawer-section' }, [head, content]);
  }

  function formatOrcVersionLabel(version, commit) {
    const v = typeof version === 'string' ? version.trim() : '';
    const c = typeof commit === 'string' ? commit.trim() : '';
    const vLabel = v ? (v.startsWith('v') ? v : 'v' + v) : '';
    if (vLabel && c) return vLabel + ' (' + c + ')';
    return vLabel || c || '';
  }

  function formatOrcVersionSummary(payload) {
    if (!payload || typeof payload !== 'object') return '';
    const created = formatOrcVersionLabel(payload.orcVersion, payload.orcCommit);
    const last = formatOrcVersionLabel(payload.lastOrcVersion, payload.lastOrcCommit);
    if (!created && !last) return '';
    if (created && last && created !== last) return created + ' -> ' + last;
    return created || last;
  }

  function buildWorkSessionDrawerSections(entity, payload) {
    const sections = [];
    const metaEntries = [
      ['Code', payload.code, true],
      ['Status', payload.status, false],
      ['Domain', entity.domainSlug || payload.domainSlug, true],
      ['Version', 'v' + entity.version, true],
      ['Orc Version', formatOrcVersionSummary(payload), true],
      ['Policy', extractPolicySummary(payload), true],
      ['Permission Mode', payload.permissionMode, true],
      ['Origin Device', payload.originDeviceName || deviceDisplayName(payload.originDeviceId || entity.updatedByDeviceId), false],
      ['Created', formatIsoShort(payload.createdAt), true],
      ['Updated', formatIsoShort(entity.updatedAt), true],
      ['Archived', payload.archivedAt ? formatIsoShort(payload.archivedAt) : '', true],
      ['Deleted', entity.deletedAt ? formatIsoShort(entity.deletedAt) : '', true],
    ];
    sections.push(makeSection('Session Metadata', makeKvGrid(metaEntries)));

    if (payload.goal) {
      sections.push(makeSection('Goal', el('div', { className: 'prose-box', text: String(payload.goal) })));
    }
    if (payload.verificationSummary) {
      sections.push(
        makeSection(
          'Verification Summary',
          el('div', { className: 'prose-box', text: String(payload.verificationSummary) }),
        ),
      );
    }

    // Tasks
    const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
    if (tasks.length > 0) {
      const sorted = [...tasks].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
      const stack = el('div', { className: 'item-stack' });
      for (const task of sorted) {
        const card = el('div', { className: 'sub-card' }, [
          el('div', { className: 'sub-card-head' }, [
            el('div', { className: 'sub-card-title-row' }, [
              task.key ? el('span', { className: 'mono cell-code', text: String(task.key) }) : null,
              el('span', { className: 'sub-card-title', text: String(task.title || task.id || 'Task') }),
            ]),
            el('div', { className: 'drawer-badges' }, [
              task.roleId ? makePill(String(task.roleId), 'neutral', true) : null,
              makePill(String(task.status || 'unknown'), statusTone(task.status), false),
            ]),
          ]),
          task.summary ? el('p', { className: 'sub-card-body', text: String(task.summary) }) : null,
          task.error ? el('p', { className: 'sub-card-error mono', text: 'Error: ' + String(task.error) }) : null,
          !task.summary && task.note ? el('p', { className: 'sub-card-body', text: String(task.note) }) : null,
        ]);
        stack.appendChild(card);
      }
      sections.push(makeSection('Tasks', stack, summarizeTasks(payload)));
    }

    // Plans
    const plans = Array.isArray(payload.plans) ? payload.plans : [];
    if (plans.length > 0) {
      const stack = el('div', { className: 'item-stack' });
      for (const plan of plans) {
        const card = el('div', { className: 'sub-card' }, [
          el('div', { className: 'sub-card-head' }, [
            el('span', { className: 'sub-card-title mono', text: 'Plan v' + (plan.version ?? '?') }),
            el('div', { className: 'drawer-badges' }, [
              makePill(String(plan.status || 'unknown'), statusTone(plan.status), false),
              el('span', { className: 'meta-text mono', text: formatRelativeTime(plan.createdAt) }),
            ]),
          ]),
        ]);
        if (plan.markdown) {
          const preview = String(plan.markdown);
          card.appendChild(
            el('p', {
              className: 'sub-card-body',
              text: preview.length > 360 ? preview.slice(0, 360) + '…' : preview,
            }),
          );
        }
        stack.appendChild(card);
      }
      sections.push(makeSection('Plans', stack, plans.length));
    }

    // Checkpoints
    const checkpoints = Array.isArray(payload.checkpoints) ? payload.checkpoints : [];
    if (checkpoints.length > 0) {
      const stack = el('div', { className: 'item-stack' });
      const recentCps = [...checkpoints].reverse().slice(0, 5);
      for (const cp of recentCps) {
        const card = el('div', { className: 'sub-card' }, [
          el('div', { className: 'sub-card-head' }, [
            el('span', { className: 'sub-card-title mono', text: 'Checkpoint v' + (cp.version ?? '?') }),
            el('div', { className: 'drawer-badges' }, [
              cp.stage ? makePill(String(cp.stage), statusTone(cp.stage), false) : null,
              el('span', { className: 'meta-text mono', text: formatRelativeTime(cp.createdAt) }),
            ]),
          ]),
          cp.contextSummary ? el('p', { className: 'sub-card-body', text: String(cp.contextSummary) }) : null,
          cp.nextAction ? el('p', { className: 'sub-card-body', text: 'Next: ' + String(cp.nextAction) }) : null,
        ]);
        if (Array.isArray(cp.blockers) && cp.blockers.length > 0) {
          card.appendChild(
            el('p', { className: 'sub-card-error', text: 'Blockers: ' + cp.blockers.join('; ') }),
          );
        }
        stack.appendChild(card);
      }
      sections.push(makeSection('Checkpoints', stack, checkpoints.length));
    }

    // Wrapup
    if (payload.wrapup && typeof payload.wrapup === 'object') {
      const w = payload.wrapup;
      const card = el('div', { className: 'sub-card' });
      if (w.deliverySummary) {
        card.appendChild(el('p', { className: 'sub-card-body', text: String(w.deliverySummary) }));
      }
      if (Array.isArray(w.lessonsLearned) && w.lessonsLearned.length > 0) {
        card.appendChild(el('span', { className: 'kv-label', text: 'Lessons Learned' }));
        card.appendChild(
          el('ul', { className: 'bullet-list' }, w.lessonsLearned.map((x) => el('li', { text: String(x) }))),
        );
      }
      if (Array.isArray(w.followUps) && w.followUps.length > 0) {
        card.appendChild(el('span', { className: 'kv-label', text: 'Follow-ups' }));
        card.appendChild(
          el(
            'ul',
            { className: 'bullet-list' },
            w.followUps.map((f) =>
              el('li', {
                text: typeof f === 'string' ? f : String(f.title || f.summary || f.description || JSON.stringify(f)),
              }),
            ),
          ),
        );
      }
      sections.push(makeSection('Wrapup Summary', card));
    }

    return sections;
  }

  function buildGenericEntityDrawerSections(entity, payload) {
    const sections = [];
    const baseMeta = [
      ['Entity Type', entity.entityType, true],
      ['Entity ID', entity.entityId, true],
      ['Version', 'v' + entity.version, true],
      ['Updated By', deviceDisplayName(entity.updatedByDeviceId), false],
      ['Updated At', formatIsoShort(entity.updatedAt), true],
      ['Deleted At', entity.deletedAt ? formatIsoShort(entity.deletedAt) : '', true],
    ];

    if (entity.entityType === 'domain' && payload) {
      baseMeta.unshift(['Slug', payload.slug, true], ['Name', payload.name, false]);
      if (Array.isArray(payload.allowedProviders) && payload.allowedProviders.length > 0) {
        baseMeta.push(['Allowed Providers', payload.allowedProviders.join(', '), true]);
      }
      if (Array.isArray(payload.envPassthrough) && payload.envPassthrough.length > 0) {
        baseMeta.push(['Env Passthrough', payload.envPassthrough.join(', '), true]);
      }
      sections.push(makeSection('Domain Summary', makeKvGrid(baseMeta)));
      if (payload.description) {
        sections.push(makeSection('Description', el('div', { className: 'prose-box', text: String(payload.description) })));
      }
      if (payload.systemPrompt) {
        sections.push(makeSection('System Prompt', el('div', { className: 'prose-box', text: String(payload.systemPrompt) })));
      }
    } else if (entity.entityType === 'provider' && payload) {
      baseMeta.unshift(
        ['Name', payload.name, false],
        ['Kind', payload.kind, true],
        ['Enabled', payload.enabled !== false ? 'true' : 'false', true],
        ['Default Model', payload.defaultModel, true],
        ['Base URL', payload.baseUrl, true],
        ['API Key Env', payload.apiKeyEnv, true],
        ['Secret Ref', payload.secretRef, true],
      );
      sections.push(makeSection('Provider Summary', makeKvGrid(baseMeta)));
      if (Array.isArray(payload.models) && payload.models.length > 0) {
        const pills = el(
          'div',
          { className: 'pill-bar' },
          payload.models.map((m) => makePill(String(m), 'neutral', true)),
        );
        sections.push(makeSection('Models', pills, payload.models.length));
      }
    } else {
      if (payload && payload.key) baseMeta.unshift(['Setting Key', payload.key, true]);
      sections.push(makeSection('Setting Summary', makeKvGrid(baseMeta)));
    }

    return sections;
  }

  function buildHistoryTimeline(history) {
    if (!Array.isArray(history) || history.length === 0) {
      return el('div', { className: 'empty-state' }, [
        el('div', { text: 'No changelog history recorded for this entity.' }),
      ]);
    }
    const list = el('div', { className: 'timeline' });
    for (const h of history) {
      list.appendChild(
        el('div', { className: 'timeline-item' }, [
          el('div', { className: 'timeline-left' }, [
            makePill('#' + h.seq, 'teal', true),
            makePill(String(h.op || 'upsert'), statusTone(h.op), true),
            el('span', { className: 'mono meta-text', text: 'v' + h.version }),
            el('span', {
              className: 'mono meta-text',
              text: deviceDisplayName(h.deviceId),
              title: 'Device ID: ' + (h.deviceId || ''),
            }),
          ]),
          el('span', {
            className: 'timeline-right mono',
            text: formatRelativeTime(h.createdAt),
            title: formatIsoShort(h.createdAt),
          }),
        ]),
      );
    }
    return list;
  }

  async function openEntityDrawer(entityType, entityId) {
    openDrawerShell(String(entityId), entityType + ' / ' + entityId, [
      makePill(String(entityType), 'info', true),
    ]);

    try {
      const data = await apiGet(
        '/api/v1/ui/entities/' + encodeURIComponent(entityType) + '/' + encodeURIComponent(entityId),
      );
      const entity = data.entity;
      const history = data.history || [];
      const payload = entity && entity.payload && typeof entity.payload === 'object' ? entity.payload : null;

      const badges = [
        makePill(String(entity.entityType), 'info', true),
        makePill('v' + entity.version, 'neutral', true),
      ];
      if (entity.domainSlug) badges.push(makePill(String(entity.domainSlug), 'amber', true));
      if (entity.deletedAt) badges.push(makePill('deleted', 'coral', false));
      else if (payload && payload.status) {
        badges.push(makePill(String(payload.status), statusTone(payload.status), false));
      }

      const title =
        (payload && (payload.title || payload.name || payload.key || payload.code)) || entity.entityId;
      if (drawerBadges) drawerBadges.replaceChildren(...badges);
      if (drawerTitle) drawerTitle.textContent = String(title);
      if (drawerSubtitle) drawerSubtitle.textContent = entity.entityType + ' · ' + entity.entityId;

      const sections =
        entity.entityType === 'work_session' && payload
          ? buildWorkSessionDrawerSections(entity, payload)
          : buildGenericEntityDrawerSections(entity, payload);

      sections.push(
        makeSection('Raw JSON', buildJsonDetails('Show Raw Entity JSON', entity, false)),
      );
      sections.push(
        makeSection('Changelog History', buildHistoryTimeline(history), history.length),
      );

      if (drawerBody) drawerBody.replaceChildren(...sections);
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      if (drawerBody) {
        drawerBody.replaceChildren(
          el('div', {
            className: 'banner banner-danger',
            text: err instanceof Error ? err.message : 'Failed to load entity details.',
          }),
        );
      }
    }
  }

  // ---- Event Wiring ----

  if (tokenToggleBtn && tokenInput) {
    tokenToggleBtn.addEventListener('click', () => {
      const showing = tokenInput.type === 'text';
      tokenInput.type = showing ? 'password' : 'text';
      tokenToggleBtn.textContent = showing ? 'Show' : 'Hide';
      tokenToggleBtn.setAttribute('aria-label', showing ? 'Show token' : 'Hide token');
    });
  }

  if (loginForm) {
    loginForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (loginError) {
        loginError.hidden = true;
        loginError.textContent = '';
      }
      if (loginNotice) loginNotice.hidden = true;

      const token = tokenInput ? tokenInput.value : '';
      if (!token.trim()) return;

      if (loginSubmitBtn) {
        loginSubmitBtn.disabled = true;
        loginSubmitBtn.textContent = 'Signing in…';
      }
      try {
        const res = await fetch('/api/v1/ui/auth/login', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        if (!res.ok) {
          if (loginError) {
            loginError.textContent =
              (data && data.message) || 'Invalid access token. Please check and try again.';
            loginError.hidden = false;
          }
          if (tokenInput) tokenInput.select();
          return;
        }
        state.authKind = (data && data.authKind) || '';
        if (tokenInput) tokenInput.value = '';
        showAppShell();
        await refreshAll();
      } catch {
        if (loginError) {
          loginError.textContent = 'Network error while contacting sync server.';
          loginError.hidden = false;
        }
      } finally {
        if (loginSubmitBtn) {
          loginSubmitBtn.disabled = false;
          loginSubmitBtn.textContent = 'Sign In';
        }
      }
    });
  }

  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      try {
        await fetch('/api/v1/ui/auth/logout', {
          method: 'POST',
          credentials: 'same-origin',
        });
      } catch {
        // Ignore network errors on logout and clear UI state regardless.
      }
      showLoginGate('');
    });
  }

  if (manualRefreshBtn) {
    manualRefreshBtn.addEventListener('click', () => {
      void refreshAll();
    });
  }

  if (autoRefreshBtn) {
    autoRefreshBtn.addEventListener('click', () => {
      setAutoRefresh(!state.autoRefresh);
    });
  }

  if (globalRetryBtn) {
    globalRetryBtn.addEventListener('click', () => {
      void refreshAll();
    });
  }

  if (navList) {
    navList.addEventListener('click', (ev) => {
      const btn = ev.target instanceof Element ? ev.target.closest('.nav-item') : null;
      if (!btn) return;
      const view = btn.getAttribute('data-view');
      if (view) setActiveView(view);
    });
  }

  if (navToggleBtn) {
    navToggleBtn.addEventListener('click', () => {
      if (state.navOpen) closeMobileNav();
      else openMobileNav();
    });
  }

  if (navBackdrop) {
    navBackdrop.addEventListener('click', closeMobileNav);
  }

  if (drawerCloseBtn) {
    drawerCloseBtn.addEventListener('click', closeDrawer);
  }

  if (drawerBackdrop) {
    drawerBackdrop.addEventListener('click', closeDrawer);
  }

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (state.drawerOpen) {
        closeDrawer();
      } else if (state.navOpen) {
        closeMobileNav();
      }
      return;
    }
    if (
      ev.key === '/' &&
      state.authenticated &&
      !state.drawerOpen &&
      !(ev.target instanceof HTMLInputElement) &&
      !(ev.target instanceof HTMLTextAreaElement) &&
      !(ev.target instanceof HTMLSelectElement)
    ) {
      const searchEl = viewRoot ? viewRoot.querySelector('input[type="search"]') : null;
      if (searchEl instanceof HTMLInputElement) {
        ev.preventDefault();
        searchEl.focus();
      }
    }
  });

  void checkAuthAndBoot();
})();
`;
