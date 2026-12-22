import type { ISandboxManager } from "@carderne/sandbox-runtime";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Unit tests for the D6 blocked-write grant flow (handleBlockedWrite) with a
 * stubbed manager and pi: an exec denial must not prompt, and a path that is
 * already writable under an unchanged policy must come back as pass-through
 * with zero extra executions (no re-run, no auto-retry).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import assert from "node:assert/strict";

import type { SandboxConfig } from "../src/config.ts";

import { type WriteGrantContext, handleBlockedWrite } from "../src/hook-mode.ts";

function harness(t: TestContext, options: { generationNow?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-grant-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const calls = { executions: 0, prompts: 0, refreshes: 0 };
  // Every sandboxed (re-)execution goes through wrapWithSandbox.
  const manager = {
    wrapWithSandbox: async (command: string) => {
      calls.executions++;
      return command;
    },
    cleanupAfterCommand: () => {},
  } as unknown as ISandboxManager;
  // Any prompt would go through pi's event bus / UI; fail loudly if reached.
  const pi = new Proxy(
    {},
    {
      get() {
        calls.prompts++;
        throw new Error("unexpected prompt");
      },
    },
  ) as unknown as ExtensionAPI;
  const ctx = {
    cwd: root,
    hasUI: true,
    ui: {
      notify: () => {},
      select: async () => {
        calls.prompts++;
        throw new Error("unexpected prompt");
      },
    },
  } as unknown as ExtensionContext;

  const config: SandboxConfig = {
    enabled: true,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [root], denyWrite: [] },
  } as SandboxConfig;
  const grant: WriteGrantContext = {
    pi,
    manager,
    loadConfig: () => config,
    getConfigPaths: () => ({
      projectPath: join(root, ".pi/sandbox.json"),
      globalPath: join(root, "agent/sandbox.json"),
    }),
    effectiveWritePaths: () => [root],
    writePromptHooks: () => {
      throw new Error("unexpected prompt hooks");
    },
    refreshSandbox: async () => {
      calls.refreshes++;
    },
    originalCommands: new Map(),
    commandPolicyGenerations: new Map(),
    policyGeneration: () => options.generationNow ?? 3,
    autoRetried: new Set(),
  };
  return { root, calls, ctx, grant };
}

test("exec denial of a script under allowWrite: pass-through, no prompt, no re-run", async (t) => {
  const { root, calls, ctx, grant } = harness(t);
  const script = join(root, "blocked.sh");
  grant.originalCommands.set("call-1", `printf 'attempt\\n' >> "${root}/attempts"; "${script}"`);
  grant.commandPolicyGenerations.set("call-1", 3);

  const outcome = await handleBlockedWrite(
    grant,
    ctx,
    `bash: line 1: ${script}: Operation not permitted`,
    "call-1",
  );

  assert.deepEqual(outcome, { kind: "pass-through" });
  assert.deepEqual(calls, { executions: 0, prompts: 0, refreshes: 0 });
  assert.equal(grant.originalCommands.has("call-1"), false);
  assert.equal(grant.commandPolicyGenerations.has("call-1"), false);
});

test("already-writable path under an unchanged policy: pass-through, zero extra executions", async (t) => {
  // Same output with no command to disambiguate: the classifier falls back to
  // treating it as a write block, and the path is already in allowWrite.
  const { root, calls, ctx, grant } = harness(t, { generationNow: 3 });
  grant.commandPolicyGenerations.set("call-2", 3);

  const outcome = await handleBlockedWrite(
    grant,
    ctx,
    `bash: ${join(root, "out.txt")}: Operation not permitted`,
    "call-2",
  );

  assert.deepEqual(outcome, { kind: "pass-through" });
  assert.equal(calls.executions, 0);
  assert.equal(calls.prompts, 0);
});

test("already-writable path with no recorded policy generation never re-runs", async (t) => {
  const { root, calls, ctx, grant } = harness(t, { generationNow: 5 });

  const outcome = await handleBlockedWrite(
    grant,
    ctx,
    `bash: ${join(root, "out.txt")}: Operation not permitted`,
    "call-3",
  );

  assert.deepEqual(outcome, { kind: "pass-through" });
  assert.equal(calls.executions, 0);
});

test("path granted after the command was wrapped: allow (re-run under the new policy)", async (t) => {
  const { root, calls, ctx, grant } = harness(t, { generationNow: 4 });
  grant.originalCommands.set("call-4", `echo hi > "${root}/out.txt"`);
  grant.commandPolicyGenerations.set("call-4", 3);

  const outcome = await handleBlockedWrite(
    grant,
    ctx,
    `bash: ${join(root, "out.txt")}: Operation not permitted`,
    "call-4",
  );

  assert.equal(outcome.kind, "allow");
  assert.equal(calls.refreshes, 1);
  assert.equal(calls.prompts, 0);
  // handleBlockedWrite itself never executes in the allow branch; the caller re-runs.
  assert.equal(calls.executions, 0);
});

test("system binary exec denial (backlog item4) is not a write block", async (t) => {
  const { calls, ctx, grant } = harness(t);
  grant.originalCommands.set("call-5", "ps aux");

  const outcome = await handleBlockedWrite(
    grant,
    ctx,
    "bash: /bin/ps: Operation not permitted",
    "call-5",
  );

  assert.deepEqual(outcome, { kind: "pass-through" });
  assert.deepEqual(calls, { executions: 0, prompts: 0, refreshes: 0 });
});
