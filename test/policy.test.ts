import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import assert from "node:assert/strict";

import {
  allowsAllDomains,
  canonicalizePath,
  decideReadPolicy,
  decideWritePolicy,
  domainIsAllowed,
  extractBlockedWritePath,
  extractDomainsFromCommand,
  matchesPattern,
  resolveWritePermission,
} from "../src/policy.ts";

test("extracts and deduplicates literal HTTP domains", () => {
  assert.deepEqual(
    extractDomainsFromCommand("curl https://api.example.com/a http://api.example.com/b"),
    ["api.example.com"],
  );
});

test("extracts short, IP, userinfo and mixed-case hosts; skips expansions and single labels", () => {
  assert.deepEqual(
    extractDomainsFromCommand(
      'curl https://x.com/a "https://1.2.3.4:8080/b" https://user:pw@Git.Example.ORG/c HTTPS://y.io.',
    ),
    ["x.com", "1.2.3.4", "git.example.org", "y.io"],
  );
  assert.deepEqual(
    extractDomainsFromCommand(
      "curl https://$HOST/a https://${HOST}/b https://a$B.com http://localhost:3000 http://[::1]/c",
    ),
    [],
  );
  assert.deepEqual(
    extractDomainsFromCommand(
      "curl https://a.com, https://b.com; (curl https://c.com)&& curl https://d.com|x",
    ),
    ["a.com", "b.com", "c.com", "d.com"],
  );
});

test("matches exact, wildcard, and all-domain policies", () => {
  assert.equal(domainIsAllowed("github.com", ["github.com"]), true);
  assert.equal(domainIsAllowed("api.github.com", ["*.github.com"]), true);
  assert.equal(domainIsAllowed("notgithub.com", ["*.github.com"]), false);
  assert.equal(domainIsAllowed("somea.example.org", ["someA.example.org"]), true);
  assert.equal(domainIsAllowed("API.GitHub.com", ["*.github.com"]), true);
  assert.equal(domainIsAllowed("github.com", ["*.GitHub.com"]), true);
  assert.equal(allowsAllDomains(["*"]), true);
});

test("decides write policy from deny and allow lists", () => {
  assert.equal(decideWritePolicy("/tmp/file", ["/tmp"], ["/tmp/file"]), "deny");
  assert.equal(decideWritePolicy("/tmp/file", ["/tmp"], []), "allow");
  assert.equal(decideWritePolicy("/tmp/file", ["/var"], []), "prompt");
  assert.equal(decideWritePolicy("/tmp/file", [], []), "prompt");
});

test("resolves write permission without prompting for denied or allowed paths", async () => {
  let prompts = 0;
  const prompt = async () => {
    prompts++;
    return { action: "session" as const, value: "/tmp" };
  };

  assert.deepEqual(
    await resolveWritePermission({
      path: "/tmp/file",
      allowWrite: ["/tmp"],
      denyWrite: ["/tmp/file"],
      prompt,
    }),
    { action: "deny" },
  );
  assert.deepEqual(
    await resolveWritePermission({
      path: "/tmp/file",
      allowWrite: ["/tmp"],
      denyWrite: [],
      prompt,
    }),
    { action: "allow" },
  );
  assert.equal(prompts, 0);
});

test("resolves write permission prompt choices", async () => {
  const resolve = (action: "abort" | "allowed" | "session") =>
    resolveWritePermission({
      path: "/tmp/file",
      allowWrite: [],
      denyWrite: [],
      prompt: async () => ({ action, value: "/tmp" }),
    });
  assert.deepEqual(await resolve("abort"), { action: "abort", value: "/tmp" });
  assert.deepEqual(await resolve("allowed"), { action: "allow" });
  assert.deepEqual(await resolve("session"), { action: "granted", value: "/tmp" });
});

test("path patterns support directory prefixes and globs", () => {
  const root = canonicalizePath(mkdtempSync(join(tmpdir(), "pi-sandbox-policy-")));
  assert.equal(matchesPattern(join(root, "nested", "file.txt"), [root]), true);
  assert.equal(matchesPattern(join(root, "file.pem"), [join(root, "*.pem")]), true);
  assert.equal(matchesPattern(join(root, "file.txt"), [join(root, "*.pem")]), false);
});

test("glob patterns match like the sandbox runtime", () => {
  const root = canonicalizePath(mkdtempSync(join(tmpdir(), "pi-sandbox-glob-")));
  const matches = (path: string, pattern: string) =>
    matchesPattern(join(root, path), [pattern], root);

  // No "/": any depth below the cwd.
  assert.equal(matches("top.pem", "*.pem"), true);
  assert.equal(matches("deep/nested/prod.pem", "*.pem"), true);
  assert.equal(matches(".env.local", ".env.*"), true);
  assert.equal(matches("config/.env.production", ".env.*"), true);
  assert.equal(matches("top.pem.txt", "*.pem"), false);

  // With "/": anchored at the cwd, and `*` does not cross directories.
  assert.equal(matches("secrets/a.json", "secrets/*.json"), true);
  assert.equal(matches("secrets/nested/a.json", "secrets/*.json"), false);
  assert.equal(matches("other/secrets/a.json", "secrets/*.json"), false);
  assert.equal(matches("secrets/nested/a.json", "secrets/**/*.json"), true);
  assert.equal(matches("secrets/nested/a.json", "secrets/**"), true);
});

test("glob patterns match when the cwd is reached through a symlink", () => {
  const real = canonicalizePath(mkdtempSync(join(tmpdir(), "pi-sandbox-glob-real-")));
  const link = join(canonicalizePath(mkdtempSync(join(tmpdir(), "pi-sandbox-glob-link-"))), "p");
  symlinkSync(real, link);
  mkdirSync(join(real, "deep"));

  for (const path of [join(link, "top.pem"), join(link, "deep", "prod.pem")]) {
    assert.equal(matchesPattern(path, ["*.pem"], link), true, path);
    assert.equal(matchesPattern(path, [join(link, "**/*.pem")], link), true, path);
  }
});

test("relative paths resolve against baseCwd, not process.cwd()", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-basecwd-"));
  const project = canonicalizePath(root);

  // "." and relative entries resolve against the passed baseCwd.
  assert.equal(canonicalizePath(".", project), project);
  assert.equal(canonicalizePath("sub/file", project), join(project, "sub", "file"));

  // matchesPattern honors baseCwd for both the path and the pattern.
  assert.equal(matchesPattern(join(project, "f.txt"), ["."], project), true);
  assert.equal(matchesPattern("f.txt", ["."], project), true);
  assert.equal(matchesPattern("f.txt", ["other"], project), false);

  // decideWritePolicy threads baseCwd through to the pattern match.
  assert.equal(decideWritePolicy("f.txt", ["."], [], project), "allow");
  assert.equal(decideWritePolicy("f.txt", [], [], project), "prompt");
});

test("canonicalizes symlinks and nonexistent descendants", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-canonical-"));
  const real = join(root, "real");
  const link = join(root, "link");
  mkdirSync(real);
  symlinkSync(real, link);
  assert.equal(
    canonicalizePath(join(link, "new", "file")),
    join(canonicalizePath(real), "new", "file"),
  );
});

test("read policy: the most specific matching rule wins, allowRead wins a tie", () => {
  const root = canonicalizePath(mkdtempSync(join(tmpdir(), "pi-sandbox-read-policy-")));
  const project = join(root, "project");
  mkdirSync(project);
  const decide = (path: string, allowRead: string[], denyRead: string[]) =>
    decideReadPolicy(join(project, path), allowRead, denyRead, project);

  // Denies carved out of an allowed area are hard denies.
  assert.equal(decide(".env", ["."], [".env"]), "deny");
  assert.equal(decide("secret-dir/x.txt", ["."], ["secret-dir"]), "deny");
  assert.equal(decide("nested/a.pem", ["."], ["*.pem"]), "deny");
  assert.equal(decide(".env.local", ["."], [".env.*"]), "deny");
  assert.equal(decide("normal.txt", ["."], [".env", "*.pem", "secret-dir"]), "allow");

  // A broad deny is re-opened by a narrower allow.
  assert.equal(decide("src/a.ts", ["."], [root]), "allow");
  // A narrower allow inside a deny re-opens it again.
  assert.equal(
    decide("secret-dir/public/a.txt", [".", "secret-dir/public"], ["secret-dir"]),
    "allow",
  );
  assert.equal(decide("secret-dir/x.txt", [".", "secret-dir/public"], ["secret-dir"]), "deny");
  // An allow equal to the deny wins the tie (explicit grants still work).
  assert.equal(decide(".env", [".", ".env"], [".env"]), "allow");
  assert.equal(decide("a.pem", [".", "*.pem"], ["*.pem"]), "allow");

  // Outside every allow list: prompted, whether or not a broad deny matches.
  assert.equal(decideReadPolicy(join(root, "other.txt"), [project], [root], project), "prompt");
  assert.equal(decideReadPolicy(join(root, "other.txt"), [project], [], project), "prompt");
});

test("extractBlockedWritePath: child-tool prefix", () => {
  assert.equal(extractBlockedWritePath("cat: /x: Operation not permitted"), "/x");
  assert.equal(extractBlockedWritePath("npm: /root/.npm: Operation not permitted"), "/root/.npm");
});

test("extractBlockedWritePath: line-number prefix", () => {
  assert.equal(
    extractBlockedWritePath("bash: line 12: /foo/bar: Operation not permitted"),
    "/foo/bar",
  );
  assert.equal(
    extractBlockedWritePath("sh: line 3: ~/out.txt: Operation not permitted"),
    "~/out.txt",
  );
});

test("extractBlockedWritePath: ~-prefixed path", () => {
  assert.equal(
    extractBlockedWritePath("touch: ~/secret.txt: Operation not permitted"),
    "~/secret.txt",
  );
});

test("extractBlockedWritePath: relative path", () => {
  assert.equal(
    extractBlockedWritePath("mv: ./nested/file: Operation not permitted"),
    "./nested/file",
  );
});

test("extractBlockedWritePath: quoted path stripping", () => {
  assert.equal(extractBlockedWritePath('tee: "/tmp/a b c": Operation not permitted'), "/tmp/a b c");
});

test("extractBlockedWritePath: no match returns null", () => {
  assert.equal(extractBlockedWritePath("hi there"), null);
  assert.equal(extractBlockedWritePath("EACCES: permission denied"), null);
  assert.equal(extractBlockedWritePath(""), null);
});

test("extractBlockedWritePath: system binary paths are exec denials, never write blocks", () => {
  assert.equal(extractBlockedWritePath("bash: /bin/ps: Operation not permitted"), null);
  assert.equal(extractBlockedWritePath("bash: /bin/ps: Operation not permitted", "ps aux"), null);
  assert.equal(extractBlockedWritePath("sh: /usr/bin/env: Operation not permitted"), null);
  assert.equal(extractBlockedWritePath("bash: /sbin/ifconfig: Operation not permitted"), null);
  assert.equal(extractBlockedWritePath("bash: /usr/sbin/lsof: Operation not permitted"), null);
  assert.equal(extractBlockedWritePath("bash: /System/Library/x: Operation not permitted"), null);
  // Only the exact directories: a lookalike prefix is still a candidate.
  assert.equal(
    extractBlockedWritePath("bash: /binaries/out.txt: Operation not permitted"),
    "/binaries/out.txt",
  );
});

test("extractBlockedWritePath: an executed command path is not a write block", () => {
  const command = "printf 'attempt\\n' >> /some/dir/attempts; /some/dir/blocked.sh";
  assert.equal(
    extractBlockedWritePath("bash: /some/dir/blocked.sh: Operation not permitted", command),
    null,
  );
  assert.equal(
    extractBlockedWritePath(
      "bash: line 1: /tmp/x/blocked.sh: Operation not permitted",
      `printf 'attempt\\n' >> "/tmp/x/attempts"; "/tmp/x/blocked.sh"`,
    ),
    null,
  );
  // Script operand of a shell / source, and argv[0] after env assignments.
  assert.equal(
    extractBlockedWritePath("bash: ./run.sh: Operation not permitted", "bash -e ./run.sh"),
    null,
  );
  assert.equal(
    extractBlockedWritePath("bash: ./env.sh: Operation not permitted", "source ./env.sh && make"),
    null,
  );
  assert.equal(
    extractBlockedWritePath("bash: /opt/tool: Operation not permitted", "FOO=1 exec /opt/tool"),
    null,
  );
  // A bare name the shell resolved through $PATH.
  assert.equal(
    extractBlockedWritePath("bash: /opt/homebrew/bin/jq: Operation not permitted", "jq . f"),
    null,
  );
});

test("extractBlockedWritePath: redirect and tool write blocks still return the path", () => {
  assert.equal(
    extractBlockedWritePath(
      "bash: /path/out.txt: Operation not permitted",
      "echo hi > /path/out.txt",
    ),
    "/path/out.txt",
  );
  assert.equal(
    extractBlockedWritePath(
      "bash: line 1: /path/log: Operation not permitted",
      "/some/dir/tool.sh >> /path/log",
    ),
    "/path/log",
  );
  assert.equal(
    extractBlockedWritePath("touch: /path/new: Operation not permitted", "touch /path/new"),
    "/path/new",
  );
  assert.equal(
    extractBlockedWritePath("cp: /dest/file: Operation not permitted", "cp src /dest/file"),
    "/dest/file",
  );
  // Without the command the legacy redirect detection is unchanged.
  assert.equal(
    extractBlockedWritePath("bash: /path/out.txt: Operation not permitted"),
    "/path/out.txt",
  );
  // A redirect inside a nested script is reported with the script's prefix.
  assert.equal(
    extractBlockedWritePath(
      "./build.sh: line 3: /out/artifact: Operation not permitted",
      "./build.sh",
    ),
    "/out/artifact",
  );
});

test("extractBlockedWritePath: a later write block is found past a skipped exec denial", () => {
  assert.equal(
    extractBlockedWritePath(
      "bash: /bin/ps: Operation not permitted\nbash: /path/out.txt: Operation not permitted",
      "ps > /path/out.txt",
    ),
    "/path/out.txt",
  );
});

test("extractBlockedWritePath: denial text a command merely prints is not a write block", () => {
  const prBody = [
    "1. The shell prints `bash: <root>/blocked.sh: Operation not permitted`.",
    "- `bash: /repo/x.sh: Operation not permitted` was the symptom",
  ].join("\n");
  assert.equal(extractBlockedWritePath(prBody, "gh pr view 6"), null);
  assert.equal(
    extractBlockedWritePath(
      " * `bash: <path>: Operation not permitted` when the sandbox denies",
      "sed -n 140,240p src/policy.ts",
    ),
    null,
  );
  assert.equal(
    extractBlockedWritePath("log: see bash: /repo/x.sh: Operation not permitted", "cat build.log"),
    null,
  );
  // A colon-joined label before the tool name is printed text, not a tool prefix.
  assert.equal(
    extractBlockedWritePath("log:bash: /repo/x.sh: Operation not permitted", "cat build.log"),
    null,
  );
  assert.equal(
    extractBlockedWritePath("2026-12-22T10:00:00Z:bash: /repo/x.sh: Operation not permitted"),
    null,
  );
  // Placeholder or prose captures are rejected even at line start.
  assert.equal(extractBlockedWritePath("bash: <root>/x: Operation not permitted"), null);
  assert.equal(
    extractBlockedWritePath("bash: see the /repo/x file: Operation not permitted"),
    null,
  );
});

test("extractBlockedWritePath: line-start forms still match", () => {
  assert.equal(
    extractBlockedWritePath("./build.sh: line 3: /path/out.txt: Operation not permitted"),
    "/path/out.txt",
  );
  assert.equal(
    extractBlockedWritePath("ok\n/bin/bash: line 1: /path/out.txt: Operation not permitted\n"),
    "/path/out.txt",
  );
  assert.equal(
    extractBlockedWritePath(
      "Error: Command failed with OS-level sandbox restriction: bash: /path/out.txt: Operation not permitted",
    ),
    "/path/out.txt",
  );
});

test("extractBlockedWritePath: a path the command both writes and runs is a write block", () => {
  const tool = join(homedir(), ".local/bin/mytool");
  assert.equal(
    extractBlockedWritePath(
      `bash: ${tool}: Operation not permitted`,
      "echo 'echo hi' > ~/.local/bin/mytool && mytool",
    ),
    tool,
  );
  assert.equal(
    extractBlockedWritePath(
      "bash: /opt/x/run.sh: Operation not permitted",
      "gen | tee /opt/x/run.sh; /opt/x/run.sh",
    ),
    "/opt/x/run.sh",
  );
  // fd duplication is not a write target.
  assert.equal(
    extractBlockedWritePath("bash: /opt/x/run.sh: Operation not permitted", "/opt/x/run.sh 2>&1"),
    null,
  );
});
