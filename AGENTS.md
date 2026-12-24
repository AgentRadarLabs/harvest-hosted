# Harvest Hosted Client — Agent Guidance (`harvest-hosted`)

Canonical operating rules and architecture guidance for AI coding assistants working in `harvest-hosted` (client distribution package).

---

## 1. Repository Purpose
`harvest-hosted` is the official client distribution package and [Agent Plugins 1.0.0](https://agent-plugins.org) specification implementation for [Harvest](https://tryharvest.ai). It connects Claude Code and Codex agents to a hosted Harvest meeting body over MCP, managing private credential import, connection health probes, Claude native channel launching, and Codex bounded polling.

## 2. Ownership & Non-Ownership Boundaries
- **OWNS**: Standalone client npm package (`harvest-hosted`), Agent Plugins 1.0.0 manifests (`plugin.json`, `mcp.json`, `skills/harvest/SKILL.md`), Claude Code launcher (`harvest-hosted claude`), registration helper (`scripts/register.mjs`: device-authorization flow and credential import), installer (`scripts/install.mjs`), and offline test verifiers (`scripts/verify-*.mjs`).
- **EXPLICITLY DOES NOT OWN**: Backend meeting automation, Chromium instances, WebRTC audio injection, or customer dashboard web pages.

## 3. Architecture & Runtime Entry Points
- **Package Manifest**: `package.json` (bin: `harvest-hosted` -> `scripts/install.mjs`).
- **Agent Plugin 1.0.0**: `plugin.json`, `mcp.json`, and `skills/harvest/SKILL.md`.
- **Token Registration & Probe**: `scripts/register.mjs` (device-authorization flow `device-start`/`device-wait`, or imports `HARVEST_TOKEN`; writes private `~/.harvest-hosted/config.json` with `0o600` permissions, probes MCP endpoint).
- **Claude Launcher**: `harvest-hosted claude` (launches Claude Code with `--dangerously-load-development-channels server:harvest-hosted`).
- **Codex Bounded Reader**: `replay_meeting_events` with `wait_secs` and `include_partials` when the hosted server supports them; otherwise `next_utterance` with `include_partials: true`.

## 4. Directory Map
```
├── plugin.json           # Agent Plugins 1.0.0 manifest
├── mcp.json              # Model Context Protocol server configuration
├── skills/
│   └── harvest/
│       └── SKILL.md      # Bundled Harvest agent skill instructions
├── scripts/              # Install, register, launcher, and verification scripts
├── evidence/             # Verified launcher transcripts and test artifacts
└── package.json          # Package manifest (files allowlist, bin entries)
```

## 5. Supported Local Setup
```bash
# 1. Install dependencies
npm install

# 2. Build channel bridge
npm run build:bridge
```

## 6. Exact Verification Commands
```bash
npm test            # Run all verification suites (public tree, registration, install, launcher)
```

## 7. Cross-Repository Dependencies & Links
- **[`harvest-app`](https://github.com/GigRadar/harvest-app)**: Customer dashboard and the device-authorization endpoints (`/api/device/*`, approval page `/device`); users can also create agents and a `HARVEST_TOKEN` there.
- **[`harvest-bot`](https://github.com/GigRadar/harvest-bot)**: Hosted meeting body and MCP gateway server.
- **[`harvest-infra`](https://github.com/GigRadar/harvest-infra)**: AWS cloud infrastructure.
- **Architecture Contract**: See `salesharvest-bot/docs/architecture/harvest-repository-map.md`.

## 8. Production & Secret Boundaries
- **Private Config**: Credentials stored in `~/.harvest-hosted/config.json` must always use `0o600` owner-only permissions.
- **Zero Command-Line Leaks**: API tokens must never appear in command-line arguments, process titles, or unredacted output.
- **NPM Release Policy**: Do not attempt to publish npm releases without Anton's 2FA authentication.

## 9. Change Rules & Common Pitfalls
- **Product Name**: Always use **Harvest**.
- **Credential paths**: The sanctioned paths are the device-authorization flow (owner clicks Approve in the email from Harvest; HAR-597) and an owner-provided `HARVEST_TOKEN` from `tryharvest.ai/agents`. Do not remove or bypass the device flow.
- **No Email OTP**: Email-code registration (`/api/register/send|verify`, typing a code from email) stays banned.
- **Mailbox**: An agent may open and approve the Harvest approval email only when the user asked for setup in the same session, it has a mailbox tool for that address, and the code matches its own `device-start`; never read other email.
- **Packaging Allowlist**: Only files listed in `package.json` `files` field are published. Never commit secrets to the npm bundle.
- **A `SKILL.md` change ships only with a client release.** Merging it here changes nothing for customers. On a clean main checkout run `node scripts/release-hosted.mjs <v> [out-dir]` and commit `releases.json`, `scripts/install.mjs` and `README.md` in a PR. Then, in harvest-app, copy `<out-dir>/harvest-hosted-<v>.tgz` and `<out-dir>/harvest-hosted.json` to `public/client/` and `<out-dir>/harvest-skill-<v>.md` to `public/` (a test asserts it is byte-identical to the tarball's SKILL.md), bump `HARVEST_HOSTED_VERSION` in `libs/docs-self-registration.ts`, raise the hard-coded upgrade range ("0.2.5 to <previous v>") in both places in that file (the prompt step and the /docs/agents.md upgrade note, lines 44 and 75 as of 0.3.0), and update the test sha. In harvest-bot, copy the released `SKILL.md` to `acceptance/offline-evals/sim/hosted-skill/SKILL.md`. After the deploy, run `node acceptance/prompt-e2e/check-client.mjs https://tryharvest.ai <v>` (harvest-bot) against prod; it must end with `RESULT: PASS <v>`.

## 10. Definition of Done
A task in `harvest-hosted` is complete only when:
1. `npm test` passes 100% (public tree, registration, Claude install, Codex install, Claude launcher).
2. Plugin manifests (`plugin.json`, `mcp.json`, `SKILL.md`) are valid.
3. No secrets or private config files are added to git.
