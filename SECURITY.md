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
  `schedule_task` is `dangerous`. `open_app` blocks shells/interpreters; `open_path` blocks
  executables/scripts/shortcuts; `download_file` defaults to an isolated quarantine folder
  outside `File access`.
- **Local HTTP API:** Strictly loopback-only (`127.0.0.1`), constant-time Bearer auth before
  body parsing, strict cross-origin/CORS rejection, rate limiting, pinned target `profileId`,
  least-privilege token scopes, client-disconnect `AbortController` cancellation, approval
  auto-deny on timeout, and SSRF-protected allowlisted webhooks with redirect blocking and
  optional HMAC-SHA256 signing.
- **MCP Hardening:** Scrubbed child `env`, `--ignore-scripts`, exact semver pinning for custom
  npm packages, SHA-256 `.tgz` integrity lock & dropzone exclusion, HTTPS-only remote MCP
  with tool-definition rug-pull hash pinning, per-tool MCP toggles, isolated Playwright
  execution blocking local/LAN/`file://` origins, and per-profile credential scoping.
- **Build Hygiene:** GA4 telemetry and automatic update feeds are permanently disabled.
