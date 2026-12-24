<p align="center">
  <img src="./assets/q3harness/q3harness-web-icon-192x192.png" width="80" height="80" alt="Q3Harness logo" />
</p>

<h1 align="center">Q3Harness</h1>

<p align="center">Give Master one request across projects while each workspace and repository keeps its own rules.</p>

> **Notice:** Q3Harness is an independent, unofficial fork derived from the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

<p align="center">
  <a href="https://github.com/Q3yp/Q3-harness/releases">Releases</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

<p align="center">
  <img src="./.github/readme/q3harness-master.webp" width="100%" alt="Q3Harness Master thread coordinating three parallel Beacon project threads across API, dashboard, and docs, with grouped sidebar threads, inline reply cards, and the Brain and Dream panel" />
</p>

In the screenshot above, one request to **Master** fixes Beacon's 12-second webhook retry across three repositories: API, dashboard, and docs. Master starts a visible thread in each repository, lets each thread follow its own workspace and project rules, and brings the verification summary back to one conversation.

Q3Harness builds on T3 Code's multi-agent runtime, git worktrees, diff review, remote access, and [supported local providers](./docs/user/install.md#providers) (including [ACP](./docs/user/providers-acp.md) agents). It adds four pieces on top.

## How Q3Harness works

### Master

**Master** is a persistent cross-project orchestrator pinned at the top of the sidebar. It launches real, visible project threads grouped under that Master session in the sidebar so you can inspect or steer any of them directly, while leaving code edits and repository mechanics to those threads.

When a child reply is worth reading in place, Master can optionally embed it as a collapsible card you can expand inline, open side by side in split view, or jump into as a full thread.

### Agent Workspaces

An **Agent Workspace** is a folder for a body of work (such as `engineering`, `docs`, or `design`) with a top-level `AGENTS.md`. Every thread sees the registered workspace catalog, even when started with **No project**.

Threads opened inside a registered workspace inherit its top-level `AGENTS.md` automatically as governing instructions. Threads started outside a workspace can activate the matching workspace in-turn. Domain instructions stay scoped to that workspace while repository-local rules (`AGENTS.md`, `CLAUDE.md`, project settings) continue to apply inside each repo.

### Named model presets (`@`, `+/-`, `^`)

Define model and option shortcuts per environment in **Settings → Providers**. No presets are built in; names such as `quick` and `review` below are examples you configure against your own providers and models.

- Type `@name` in the composer to switch model and saved options on send.
- Append `+` or `-` to nudge supported reasoning effort up or down from the preset's saved level, clamped to the model's range. For example, if `@quick` is saved at Sol Low, `@quick+` previews and selects Medium, and `@quick++` selects High.
- Start a message with `^name <task>` (for example, `^review What's still untested?`) to launch a user-initiated subagent with recent parent context (up to the 5 most recent user messages and the latest assistant reply) that reports back to the main thread.

### Bounded memory and Dream

Master keeps its own state as plain Markdown files in its dedicated folder, inspectable beside chat with diff history:

- `constitution/CONSTITUTION.md` sets Master's boundaries and update principles and is treated as fixed during self-updates (modified only by you or Q3Harness upgrades).
- Context is separated across `SOUL.md` (identity), `AGENT.md` (cross-task judgment), `USER.md` (user portrait), `INTERACTIONS.md` (explicit collaboration and routing defaults), and `MEMORY.md` (revisable working notes). Domain and repo specifics stay in their workspace or repository `AGENTS.md` instead of being copied into shared Master memory.
- Always-on `MEMORY.md` is capped at 200 lines / 25 KB.
- `/dream` runs a fresh-context review pass against the Constitution to merge, revise, or prune Master's files instead of only appending. Run `/dream` manually, or turn on automatic background passes in **Settings → Workspaces** (runs when Master is idle after 24 hours and 5 completed dispatched tasks).

These boundaries slow down instruction bloat and drift rather than making drift impossible; every mutable file is plain Markdown you can edit or prune directly in the Brain inspector.

## Getting started

Check [GitHub Releases](https://github.com/Q3yp/Q3-harness/releases) for published Q3Harness builds. If a build for your platform is not available there, run Q3Harness from source below. Official App Store and Google Play listings belong to upstream T3 Code, not Q3Harness.

### Prerequisites

- At least one supported coding agent installed and signed in on your machine (for example `claude auth login` or `codex login`; see [Provider setup](./docs/user/install.md#providers)).
- [Vite+](https://viteplus.dev/guide/) (`vp`), which provides the pinned Node.js version from `package.json`:

```sh
# macOS / Linux
curl -fsSL https://vite.plus | bash
```

```powershell
# Windows (PowerShell)
irm https://vite.plus/ps1 | iex
```

### Run from source

macOS / Linux:

```sh
git clone https://github.com/Q3yp/Q3-harness.git
cd Q3-harness
vp i
vp run dev
```

Windows (PowerShell, with long paths enabled so `.repos/` checks out cleanly):

```powershell
git clone -c core.longpaths=true https://github.com/Q3yp/Q3-harness.git
cd Q3-harness
vp i
vp run dev
```

- `vp run dev` starts the server and web client and prints a local pairing URL. Open that URL in your browser to authenticate.
- `vp run dev:desktop` runs the Electron desktop app locally.
- Unsigned local desktop builds write to `release/` via `vp run dist:desktop:dmg`, `vp run dist:desktop:linux`, or `vp run dist:desktop:win` (see [Desktop artifacts](./docs/operations/00_development.md#desktop-artifacts) for platform prerequisites).
- Mobile source lives in [`apps/mobile`](./apps/mobile/README.md) if you want to build it from source.

### First-use setup

1. Open **Settings → Providers** to confirm your local agent CLI is detected and signed in. Add named presets here if you want `@name`, `+/-`, and `^name` shortcuts.
2. Click **Master** at the top of the sidebar and run `/init`. You do not need to preconfigure a workspace first: Master inspects your existing projects, workspaces, and global prompt files read-only, then proposes workspaces and initial preferences for you to confirm before writing anything.

If you prefer to create a workspace manually first, put a top-level `AGENTS.md` in a folder above related projects:

```text
~/workspaces/engineering/
├── AGENTS.md
├── beacon-api/
└── beacon-web/
```

Give that `AGENTS.md` YAML frontmatter with a lowercase-hyphen `name`, a single-line `description`, and shared rules for the folder:

```markdown
---
name: engineering
description: Backend services, web apps, and shared engineering standards.
---

Verify behavior changes against real tests or live runs before reporting done, and leave unrelated files untouched.
```

Then register `~/workspaces/engineering` in **Settings → Workspaces**. Any project under that folder inherits those rules automatically while keeping its own repo-local instructions.

## Documentation and upstream scope

Most guides in [`./docs/`](./docs/README.md) are inherited from upstream T3 Code and remain useful references for shared features such as [providers](./docs/user/install.md#providers), [permission modes](./docs/user/permission-modes.md), [source control](./docs/user/source-control.md), [remote access](./docs/user/remote-access.md), and [local development](./docs/operations/00_development.md).

Links and instructions inside those inherited docs that point to `t3.codes`, official `t3` binaries or package managers, App Store or Google Play listings, upstream Discord, or [`CONTRIBUTING.md`](./CONTRIBUTING.md) apply to upstream [T3 Code](https://github.com/pingdotgg/t3code), not Q3Harness.

## License and trademarks

- Source code in this repository is licensed under the [MIT License](./LICENSE).
- Q3Harness is an independent, unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code) source code by T3 Tools, Inc.
- The MIT License applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code**, **T3 Connect**, and **T3 Tools** names, wordmarks, logos, and application icons. If you fork or redistribute this repository further, keep your own branding and make unofficial status explicit. See [TRADEMARK.md](./TRADEMARK.md) for the full upstream trademark and branding policy.
