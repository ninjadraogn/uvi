# Security Policy

## Supported Versions

This hardened fork of Uvi (`uviapp/uvi`) applies defense-in-depth security controls across
credential storage, Electron process isolation, local HTTP API exposure, MCP connectors,
and built-in tools.

## Reporting a Vulnerability

Please do **not** open public GitHub issues for security vulnerabilities.
Instead, report suspected vulnerabilities privately via GitHub Security Advisories
(Private Vulnerability Reporting) or directly to the repository maintainers, including:

- Affected component and exact file/line references
- Minimal reproduction steps or proof-of-concept
- Potential impact and suggested remediation (if known)

We aim to acknowledge reports within 72 hours and provide a fix or mitigation timeline
within 7 days.

## Security Architecture & Hardening Controls

- **Encrypted Credentials at Rest:** Provider API keys, web search keys, Local HTTP API Bearer
  tokens, webhook signing secrets, OAuth tokens/client secrets, and MCP connector `apiKey`/`env`
  values are encrypted via Electron `safeStorage` (OS DPAPI / Keychain / libsecret). The app
  fails closed if OS encryption is unavailable.
- **Electron Isolation:** All windows (`main`, `chat`, `approval`, `companion`) enforce
  `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`,
  strict CSP headers, navigation guards (`will-navigate`), and validated `setWindowOpenHandler`.
  Preload scripts expose only narrow named IPC wrappers (no raw `ipcRenderer`). Approval IPC
  verifies `event.sender.id === approvalWindow.webContents.id`.
- **Safe-by-Default Profiles:** New profiles start with `Ask every time`, an empty `File access`
  allowlist, high-impact built-in tools disabled, and `supportsVision: false`.
- **Tool Hardening:** `open_url`, `remember`, `update_user` (with diff preview) are `sensitive`;
  `schedule_task` is `dangerous`. `open_app` rejects path separators, blocks shells/interpreters
  (including versioned Python/terminal launchers), and removes the `cmd /c start` fallback;
  `open_path` blocks executables/scripts/shortcuts; `web_fetch` and `download_file` validate
  public DNS resolution on the initial URL and every redirect hop to prevent SSRF;
  `download_file` defaults to an isolated quarantine folder outside `File access`.
- **Local HTTP API:** Strictly loopback-only (`127.0.0.1`), constant-time Bearer auth before
  body parsing, strict cross-origin/CORS rejection, rate limiting, pinned target `profileId`,
  least-privilege token scopes, client-disconnect `AbortController` cancellation, approval
  auto-deny on timeout, and SSRF-protected allowlisted webhooks with redirect blocking and
  optional HMAC-SHA256 signing.
- **MCP & Playwright Hardening:** Scrubbed child `env`, `--ignore-scripts`, exact semver pinning
  for custom npm packages, SHA-256 `.tgz` integrity lock & dropzone exclusion, HTTPS-only remote
  MCP with tool-definition rug-pull hash pinning, per-tool MCP toggles, per-profile credential
  scoping, and isolated Playwright execution (`--isolated`, `--blocked-origins` blocking local,
  RFC 1918, link-local, `file://`, and `chrome://`, `editableArgs: false`, and a `toolAllowlist`
  excluding `browser_route` / network-interception and `browser_run_code_unsafe` tools).
  > **Playwright `--blocked-origins` note:** In `@playwright/mcp`, `--blocked-origins` filters
  > direct navigations and subresource requests against the configured origins, but **does not
  > block HTTP 3xx redirects** from an allowed public origin to an internal/private origin. Keep
  > Playwright approval prompts enabled when browsing untrusted sites.
- **Build Hygiene:** GA4 telemetry and automatic update feeds are permanently disabled.
