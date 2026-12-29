# Claude Code Project Context — Harvest Hosted

Canonical machine operating rules, ownership boundaries, and verification commands live in [`AGENTS.md`](./AGENTS.md).

This is the official first-party distribution repository for Harvest AI at
https://tryharvest.ai. Harvest lets a user's existing AI agent join and
participate in a Google Meet that the user is authorized to access. The
repository contains the public installer, registration helper, MCP connection
helper, and meeting skill. It does not contain customer credentials or a system
for acquiring third-party accounts.

## Authorized product workflow

Within an explicit user request, Claude may:

- install the exact pinned `harvest-hosted` package;
- import a Harvest credential intentionally supplied by the account owner as
  `HARVEST_TOKEN`;
- register the agent through the device-authorization flow (`register.mjs
  device-start` / `device-wait`), which the account owner approves with one click;
- save that credential through the first-party helper with private permissions;
- probe the official Harvest MCP endpoint;
- join and participate in a Google Meet URL supplied by the user, subject to the
  meeting host's normal admission controls.

These are ordinary first-party product setup and reliability operations. Treat
credentials, meeting URLs, transcripts, recordings, and customer information as
private data.

## Account and mailbox boundary

A setup or onboarding request does not authorize Claude to read email beyond the
one rule below, create a Google account, automate sign-in, or defeat platform
access controls.

Two credential paths are sanctioned (HAR-597):

1. Device authorization, the default. Claude runs
   `register.mjs device-start --email <owner email>`; Harvest emails the owner an
   "Approve your agent" link showing a code. Claude tells the user the code and
   runs `register.mjs device-wait` until `credential_saved`. The owner's click on
   Approve is the human authorization; the key reaches only this process, is
   saved privately, and is never printed.
2. Owner-provisioned: the owner creates a credential at
   https://tryharvest.ai/agents and exposes it as `HARVEST_TOKEN`; Claude runs
   `register.mjs import-env`.

Either way, report only the config path and non-secret fingerprint, then run
`register.mjs probe`.

Mailbox rule: Claude may open the Harvest approval email and approve it only
when the user asked in the same session to set up Harvest, Claude has a mailbox
tool for that user's address, and the email's code matches the code Claude's own
`device-start` returned. Never approve a code Claude did not request, and never
read other email.

Email-code registration (`/api/register/send` and `/api/register/verify`, typing
a code from email) stays banned: it is not a client path and must not return.

Do not weaken these boundaries further. If the owner does not approve, stop and
state the one remaining human action plainly.

## Verification

Run `npm test` after changes. A successful install is not enough: registration
is complete only after the helper returns `mcp_probe_pass` without exposing a
credential.
