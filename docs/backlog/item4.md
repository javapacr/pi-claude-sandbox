# item4 — Exec denial misread as a write block (`/bin/ps` auto-granted into allowWrite)

**Status:** fix in review · **Effort:** S · **Origin:** sandboxed `ps` denial observed in a session

## Problem

A sandboxed `ps` failed with `bash: /bin/ps: Operation not permitted` (an **exec** denial). The D6 write-grant flow's classifier, `extractBlockedWritePath`, matched any `(bash|sh|…): <path>: Operation not permitted` line and treated it as a blocked **write** to `/bin/ps`, so `/bin/ps` ended up granted into allowWrite.

The same misclassification makes the upstream acceptance test `blocked execution does not prompt for write access or retry earlier side effects` (`test/session-isolation.test.ts`, from carderne/pi-sandbox #112) fail on macOS: an exec denial of a denyRead script under allowWrite was read as a write block to an already-writable path, and the bash tool silently re-ran the whole command, repeating its earlier side effects.

## Fix

- `extractBlockedWritePath(output, command?)` never returns paths under `/bin`, `/sbin`, `/usr/bin`, `/usr/sbin`, `/System`, and, given the user's original command, skips a shell-reported path the command executes (argv[0], or the script of `bash file` / `source file`).
- `handleBlockedWrite` returns pass-through (original output, no re-run) when the path is already writable under the policy the command ran with; it re-runs only if the sandbox policy changed since the command was wrapped.

## Acceptance criteria

- [x] An exec/read denial (`bash: /bin/ps: Operation not permitted`, or a denied script the command runs) does not trigger the write-grant prompt or a grant.
- [x] An already-writable path never causes a silent re-run of the command (default and hook mode).
- [ ] Drop the stray `/bin/ps` entry from the user's `sandbox.json` allowWrite (user's call).

## Evidence / log

- 2026-12-20 — fix in [PR #6](https://github.com/javapacr/pi-claude-sandbox/pull/6) (`fix/d6-exec-denial-not-write-block`); classifier + no-silent-re-run, unit tests in `test/policy.test.ts` and `test/write-grant.test.ts`. macOS acceptance (`session-isolation.test.ts` 5/5 unsandboxed) pending maintainer run.
