<div align="center">

<img src="./docs/images/banner-dark.svg" alt="TARS-CONNECT-OSS — Local-First AI Companion & Dynamic Plugin Console" width="100%" />

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/TonyVictor88/TARS-CONNECT-OSS/actions/workflows/oss-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/TonyVictor88/TARS-CONNECT-OSS/oss-ci.yml?style=flat-square&label=OSS%20CI" alt="OSS CI" /></a>
  <a href="https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/latest"><img src="https://img.shields.io/github/v/release/TonyVictor88/TARS-CONNECT-OSS?style=flat-square&color=6CBBD8&label=Release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B%20Zero--Build-3DDC97?style=flat-square" alt="Node 24 Zero-Build" />
  <img src="https://img.shields.io/badge/Tests-567%20Passing-3DDC97?style=flat-square" alt="567 Tests Passing" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-6CBBD8?style=flat-square" alt="License MIT" /></a>
</p>

<p align="center">
  <strong>Local-first AI companion &amp; dynamic plugin console — switch LLMs without losing memory, guard every desktop action with a 600ms kill switch, and extend everything via zero-build plugins.</strong><br/>
  Runs directly on <code>Node.js 24+</code> with zero <code>npm install</code> and zero bundler step.
</p>

<p align="center">
  <a href="https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/latest"><strong>Download Latest Release</strong></a> ·
  <a href="#60-second-quick-start">Quick Start</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#build-a-dynamic-plugin-in-10-lines">Build a Plugin</a> ·
  <a href="./AGENT-SETUP.md">Let Your AI Agent Install It</a> ·
  <a href="https://github.com/TonyVictor88/TARS-CONNECT-OSS/discussions">Discussions</a>
</p>

<img src="./docs/images/overview-cockpit.png" alt="TARS-CONNECT Overview Cockpit" width="96%" />

</div>

---

## Why TARS-CONNECT?

- **Switch Brains Without Amnesia (`.tars-save` + Persona Separation)**: Identity, 4-layer memory, evolving notes, and slot-scoped knowledge live in `.tars-save` slots completely decoupled from whichever LLM brain you connect. Includes SHA-256 verified snapshot save/load rollback.
- **Safety-First Embodied Controls (Default-Deny Action Gate + 600ms Kill Switch)**: Desktop mouse/keyboard automation, screen co-watching, voice TTS, and external file actions are **off by default**. Built-in 4-state circuit breaker, memory quarantine review, and strict privacy domain isolation.
- **Zero-Build Native `Node.js 24+`**: No `npm install`, no Webpack/Vite build, no Docker required to run the core console. Verified SHA-256 release updater with `--dry-run` preview and automatic `.rollback/`.
- **100% Dynamic Plugin Bus**: Channels, LLM brains (`BrainRegistry`), and actuators are all plugins. Declare ports and roles in `manifest.json`, and the live topology SVG, A2 blade rack, health probes, sidebar alerts, and console log filters all wire up automatically.

### Works With Your Existing Stack
- **Local LLMs**: Ollama · llama.cpp · LM Studio · vLLM · any OpenAI-compatible local endpoint (KV-cache friendly: static system prompt + tail delta injection)
- **Cloud & CLI Brains**: DeepSeek · Gemini · OpenAI-compatible APIs · Gemini CLI · Codex CLI · Claude CLI
- **Persona & Channels**: SillyTavern character card migration · built-in Web Chat · optional QQ / OneBot bridge · optional TTS & screen co-watching

---

## 60-Second Quick Start

**Prerequisite**: **[Node.js >= 24](https://nodejs.org/)** only.

### Option 1: Let Your AI Coding Agent Deploy It
Open **[AGENT-SETUP.md](./AGENT-SETUP.md)** and paste its prompt into **Cursor, Claude Code, Codex, Antigravity, or Gemini CLI**. It inspects your machine, initializes templates safely, and reports readiness.

### Option 2: Prebuilt Release ZIP
Download either **`tars-connect-oss-core-v*.zip`** (pure Web console, zero QQ dependencies) or **`tars-connect-oss-v*.zip`** (full bundle) from **[Latest Releases](https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/latest)**, extract, and run `start.bat` (or `node server/index.ts`).

### Option 3: Run From Source (Zero `npm install`)
```powershell
git clone https://github.com/TonyVictor88/TARS-CONNECT-OSS.git
cd TARS-CONNECT-OSS
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1
node .\server\index.ts
```
Open **`http://127.0.0.1:3210`** and follow the 4-step first-launch wizard to connect any OpenAI-compatible local or cloud endpoint.

---

## Screenshots

<div align="center">

| Overview Cockpit (Dynamic Topology + A2 Blade Rack) | Plugin Marketplace (Risk Tiers & Verified Updates) |
| :---: | :---: |
| <img src="./docs/images/overview-cockpit.png" alt="Overview Cockpit" width="100%" /> | <img src="./docs/images/marketplace.png" alt="Plugin Marketplace" width="100%" /> |
| **Entity Pack & 4-Layer Decoupling (Drift Guard)** | **Unified Safety & Action Gate (Circuit Breaker)** |
| <img src="./docs/images/entity-pack.png" alt="Entity Pack" width="100%" /> | <img src="./docs/images/gate-safety.png" alt="Safety Gate" width="100%" /> |

</div>

---

## Build a Dynamic Plugin in 10 Lines

Drop a folder under `plugins/<your-id>/` with a declarative `manifest.json`:

```json
{
  "contract": "v1",
  "id": "my-tool",
  "name": "My Extension",
  "version": "0.1.0",
  "kind": "local",
  "stage": "now",
  "navCategory": "adapters",
  "topologyRole": "actuator",
  "chrome": { "nativeServiceBar": false },
  "permissions": ["api:register:get", "ui:render"],
  "routes": [{ "method": "GET", "path": "/api/my-tool/status", "readOnly": true }]
}
```

Once enabled, TARS-CONNECT automatically wires health probing (`/api/status`), hub discovery (`/api/hub/status`), live topology nodes & edges, A2 blade controls, sidebar categorization & alert dots, and console log discovery — **with zero core edits**.

See `plugins/_template/`, [CONTRIBUTING.md](./CONTRIBUTING.md), [docs/brain-plugin-contract.md](./docs/brain-plugin-contract.md), and [docs/entity-bridge-contract.md](./docs/entity-bridge-contract.md).

---

## Community & License

- **Discussions & Showcase**: [GitHub Discussions](https://github.com/TonyVictor88/TARS-CONNECT-OSS/discussions)
- **Issues & PRs**: [Contributing Guide](./CONTRIBUTING.md)
- **License**: [MIT](./LICENSE)
