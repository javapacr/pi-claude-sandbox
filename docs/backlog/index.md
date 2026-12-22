# pi-claude-sandbox — backlog

One item per file (`item<N>.md`). The Status column is the truth; item files carry problem/design/acceptance/evidence. Created 2026-09-05 from the Claude Code env-protection parity analysis (claude code docs: `env-vars`, `sandboxing`, `security` — see item docs for URLs). The registry's inline scout backlog (PORT #76 / #75 / #68 / #62; SKIP cb205ca / #73 / #65) is unchanged and separate.

Carried to the unified lineage 2026-09-12 (reunification with carderne/pi-sandbox); item notes updated for the post-reunification structure — see [`../upstream-sync.md`](../upstream-sync.md) for the sync protocol. The analysis was originally made against the legacy single-file `index.ts` (tag `legacy-single-file`).

| Item | Title | Status | Effort |
|---|---|---|---|
| [item1](item1.md) | Env deny-scrub: strip credential env vars from sandboxed subprocesses | ready — re-base pending on unified | S–M |
| [item2](item2.md) | Sentinel + proxy credential masking (TLS-terminating MITM) | parked (needs concrete driver) | L–XL |
| [item3](item3.md) | Env-scrub coverage gap: hooks + MCP server spawns (pi-core) | upstream-candidate (file against carderne/pi-sandbox) | S (to file) |
| [item4](item4.md) | Exec denial misread as a write block (`/bin/ps` auto-granted into allowWrite) | fix in review ([PR #6](https://github.com/javapacr/pi-claude-sandbox/pull/6)) — sandbox.json cleanup is the user's call | S |

## Considered and dismissed (do not re-derive)

- **PID-namespace isolation** (Claude's Linux-only `/proc/*/environ` mitigation): N/A on macOS — no procfs, same-user processes cannot read each other's environ. Only relevant if a Linux runtime target ever appears (would need bwrap, different runtime).
- **"Repo settings can't self-authorize"**: pi-permissions' floor is already non-overridable by project config (deny floor; production-support ignores allows; project `.pi/` layer can only add protection). Parity with Claude's user/managed-settings-only mask rule exists by design.
