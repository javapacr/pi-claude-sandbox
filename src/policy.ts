import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";

export function decideWritePolicy(
  path: string,
  allowWrite: string[],
  denyWrite: string[],
  baseCwd: string = process.cwd(),
) {
  if (matchesPattern(path, denyWrite, baseCwd)) return "deny";
  if (allowWrite.length === 0 || !matchesPattern(path, allowWrite, baseCwd)) return "prompt";
  return "allow";
}

/**
 * Read access follows the same precedence as the OS sandbox: the most specific
 * matching rule wins, and allowRead wins a tie. A denyRead entry inside an
 * allowed area (`.env` under `.`) is a hard deny; a broad one (`/Users`) only
 * means "not allowed", so paths outside every allow list are still prompted.
 */
export function decideReadPolicy(
  path: string,
  allowRead: string[],
  denyRead: string[],
  baseCwd: string = process.cwd(),
): "allow" | "deny" | "prompt" {
  const specificity = (patterns: string[]) =>
    Math.max(
      -1,
      ...patterns
        .filter((pattern) => matchesPattern(path, [pattern], baseCwd))
        .map((pattern) => patternSpecificity(pattern, baseCwd)),
    );
  const allow = specificity(allowRead);
  if (allow < 0) return "prompt";
  return specificity(denyRead) > allow ? "deny" : "allow";
}

/** Depth of a pattern's fixed part; a glob ranks above its own base directory. */
function patternSpecificity(pattern: string, baseCwd: string): number {
  const depth = (path: string) => path.split("/").filter(Boolean).length;
  if (!pattern.includes("*")) return 2 * depth(canonicalizePath(pattern, baseCwd));
  const segments = resolveGlobPattern(pattern, baseCwd).at(-1)!.split("/");
  const base = segments.slice(
    0,
    segments.findIndex((segment) => segment.includes("*")),
  );
  return 2 * depth(base.join("/")) + 1;
}

export async function resolveWritePermission({
  path,
  allowWrite,
  denyWrite,
  baseCwd,
  prompt,
}: {
  path: string;
  allowWrite: string[];
  denyWrite: string[];
  baseCwd?: string;
  /** Shows the prompt and saves any grant; "allowed" means an earlier grant covers the path. */
  prompt: (path: string) => Promise<{
    action: "abort" | "allowed" | "session" | "project" | "global";
    value: string;
  }>;
}) {
  const policy = decideWritePolicy(path, allowWrite, denyWrite, baseCwd);
  if (policy !== "prompt") return { action: policy };

  const choice = await prompt(path);
  if (choice.action === "abort") return { action: "abort", value: choice.value };
  if (choice.action === "allowed") return { action: "allow" };
  return { action: "granted", value: choice.value };
}

/**
 * Extract hosts from literal http(s) URLs in a command, skipping userinfo
 * (`user:pass@`) and lowercasing. Hosts built from shell expansions
 * (`https://$HOST/`), single-label names (`localhost`) and IPv6 literals are
 * skipped; the OS sandbox proxy still enforces whatever is connected to.
 */
export function extractDomainsFromCommand(command: string): string[] {
  // The host is the leading run of hostname characters, so trailing shell
  // punctuation (`,` `;` `&&` `)`) ends it. A host that runs into `$`, `{`, `%`
  // or `_` is being built by an expansion and its real value is unknown.
  const urlRegex = /https?:\/\/(?:[^\s/?#@]*@)?([a-z0-9.-]+)(?![\w$%{.-])/gi;
  const domains = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(command)) !== null) {
    const host = match[1]!.toLowerCase().replace(/\.+$/, "");
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) domains.add(host);
  }
  return [...domains];
}

export function domainMatchesPattern(domain: string, pattern: string): boolean {
  if (pattern === "*") return true;
  const host = domain.toLowerCase();
  const rule = pattern.toLowerCase();
  if (rule.startsWith("*.")) {
    const base = rule.slice(2);
    return host === base || host.endsWith("." + base);
  }
  return host === rule;
}

export function allowsAllDomains(allowedDomains: string[] | undefined): boolean {
  return allowedDomains?.includes("*") ?? false;
}

export function domainIsAllowed(domain: string, allowedDomains: string[]): boolean {
  return allowedDomains.some((pattern) => domainMatchesPattern(domain, pattern));
}

function expandPath(filePath: string, baseCwd: string = process.cwd()): string {
  // Relative entries resolve against the session cwd (baseCwd), not the pi
  // process cwd — these can differ when pi is embedded in a host process
  // (e.g. the pi-web UI) whose cwd is not the project directory.
  return resolve(baseCwd, filePath.replace(/^~(?=$|\/)/, homedir()));
}

export function canonicalizePath(filePath: string, baseCwd: string = process.cwd()): string {
  const absolutePath = expandPath(filePath, baseCwd);
  try {
    return realpathSync.native(absolutePath);
  } catch {
    const tail: string[] = [];
    let probe = absolutePath;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) return absolutePath;
      tail.unshift(basename(probe));
      probe = parent;
    }
    try {
      return resolve(realpathSync.native(probe), ...tail);
    } catch {
      return absolutePath;
    }
  }
}

/**
 * System binary directories. A sandbox denial on a path under one of these is
 * an exec/read denial (e.g. `bash: /bin/ps: Operation not permitted` when the
 * profile forbids running `ps`), never a write the user could sensibly grant.
 */
const SYSTEM_PATH_PREFIXES = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/System"];

function isSystemPath(path: string): boolean {
  return SYSTEM_PATH_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

// Prefixes that wrap a command without being its argv[0].
const COMMAND_WRAPPERS = new Set(["exec", "command", "env", "nohup", "time", "nice", "builtin"]);
// Words whose first operand is a script the shell reads and runs.
const SCRIPT_RUNNERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "source", "."]);

/**
 * Paths a command line executes: each simple command's argv[0] (after env
 * assignments and wrappers such as `exec`/`env`), plus the script operand of
 * `bash file`, `sh file`, `source file` and `. file`. Lexing is deliberately
 * rough (quotes stripped, no expansion); it only needs to recognise the
 * literal path the shell echoes back in its "Operation not permitted" line.
 */
function simpleCommands(command: string): string[][] {
  return command
    .split(/&&|\|\||[;&|\n()]/)
    .map((segment) =>
      (segment.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []).map((word) =>
        word.replace(/^["']|["']$/g, ""),
      ),
    );
}

/** Index of a simple command's argv[0], past env assignments and wrappers. */
function commandHeadIndex(words: string[]): number {
  let index = 0;
  while (
    index < words.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!) || COMMAND_WRAPPERS.has(words[index]!))
  ) {
    index++;
  }
  return index;
}

function executedPaths(command: string): string[] {
  const executed: string[] = [];
  for (const words of simpleCommands(command)) {
    const index = commandHeadIndex(words);
    const head = words[index];
    if (!head || head.startsWith(">") || head.startsWith("<")) continue;
    executed.push(head);
    if (SCRIPT_RUNNERS.has(head)) {
      const operand = words.slice(index + 1).find((word) => !word.startsWith("-"));
      if (operand) executed.push(operand);
    }
  }
  return executed;
}

/**
 * Paths a command line writes: `>`, `>>`, `>|` and `&>` redirect targets (fd
 * duplications like `2>&1` excluded) and `tee` operands.
 */
function writtenPaths(command: string): string[] {
  const written = [...command.matchAll(/(?:&|\d*)>[>|]?\s*("[^"]*"|'[^']*'|[^\s;&|()<>]+)/g)].map(
    (match) => match[1]!.replace(/^["']|["']$/g, ""),
  );
  for (const words of simpleCommands(command)) {
    const index = commandHeadIndex(words);
    if (words[index] !== "tee") continue;
    written.push(...words.slice(index + 1).filter((word) => !word.startsWith("-")));
  }
  return written;
}

/** True when the shell's reported `path` is something `command` executes, not writes. */
function isExecutedPath(path: string, command: string): boolean {
  const expand = (value: string) => value.replace(/^~(?=$|\/)/, homedir());
  const reported = expand(path);
  // A path the command also writes (`> ~/bin/tool && tool`) is a write block,
  // whatever else the command does with it.
  if (writtenPaths(command).some((word) => expand(word) === reported)) return false;
  return executedPaths(command).some((word) => {
    const candidate = expand(word);
    if (candidate === reported) return true;
    // A bare name is resolved through $PATH, and the shell reports the
    // resolved path (`ps` → `bash: /bin/ps: …`).
    return !candidate.includes("/") && basename(reported) === candidate;
  });
}

/**
 * Extract a path from a bash/sh "Operation not permitted" OS sandbox error,
 * including child tools (cat, cp, mv, touch, tee, npm, yarn, pip, cargo,
 * gradle, maven, curl, wget, git, make, cmake) and an optional `line N:`
 * prefix. Returns the path exactly as written in the redirect (absolute,
 * relative, or ~-prefixed) so callers can canonicalize it against their cwd.
 * Null when no write block is detected.
 *
 * Not every such line is a write block. The shell prints the same
 * `bash: <path>: Operation not permitted` when the sandbox denies *executing
 * or reading* `<path>` as when it denies a `>`/`>>` redirect to it, so:
 *   - paths under system binary dirs (/bin, /sbin, /usr/bin, /usr/sbin,
 *     /System) are never returned — those are exec denials (backlog item4);
 *   - when `command` (the user's original, unwrapped command) is given, a
 *     shell-reported path the command executes (argv[0], or the script of
 *     `bash file` / `source file`) is skipped — an exec denial is not a write.
 * Every matching line is considered, so a real write block later in the
 * output is still found after a skipped exec denial.
 *
 * Stdout and stderr are merged, so a command can merely *print* denial text
 * (`gh pr view`, `cat build.log`, a doc comment). Only lines that START with
 * the reporting tool (optionally behind an interpreter path such as
 * `/bin/bash:` or a script name such as `./build.sh:`, or the
 * `Error: Command failed with OS-level sandbox restriction: ` prefix the
 * registered bash tool adds) count. That prefix holds no `:`, so a printed
 * `log:bash: …` line does not count. A captured path containing `<`, `>`
 * or unquoted whitespace is rejected as prose/placeholder text.
 */
export function extractBlockedWritePath(output: string, command?: string): string | null {
  const pattern =
    /^(?:Error: Command failed with OS-level sandbox restriction: )?[^\s:]*?(bash|sh|cat|cp|mv|touch|tee|npm|yarn|pip|cargo|gradle|maven|curl|wget|git|make|cmake):(?:[ \t]+line[ \t]+\d+:)?[ \t]+([^\s:][^:\n]*?): Operation not permitted/gim;
  for (const match of output.matchAll(pattern)) {
    const raw = match[2]!.trim();
    const quoted = /^(["'`]).*\1$/.test(raw);
    const path = raw.replace(/^["'`]|["'`]$/g, "").trim();
    if (!path || /[<>]/.test(path) || (!quoted && /\s/.test(path))) continue;
    if (isSystemPath(path)) continue;
    const shellReported = /^(?:bash|sh)$/i.test(match[1]!);
    if (shellReported && command !== undefined && isExecutedPath(path, command)) continue;
    return path;
  }
  return null;
}

// Resolve a glob pattern to absolute form without expanding it.
//
// A glob without a "/" matches at any depth below baseCwd, like .gitignore
// (`*.pem` becomes `<cwd>/**/*.pem`); other globs are anchored at baseCwd. The
// static prefix before the first glob segment is returned both as written and
// with symlinks resolved, since paths are compared in canonical form and
// `/tmp` and `/var` are symlinks into `/private` on macOS.
export function resolveGlobPattern(pattern: string, baseCwd: string = process.cwd()): string[] {
  const absolute = expandPath(pattern.includes("/") ? pattern : `**/${pattern}`, baseCwd);
  const segments = absolute.split("/");
  const firstGlob = segments.findIndex((segment) => segment.includes("*"));
  const prefix = segments.slice(0, firstGlob).join("/") || "/";
  const canonicalPrefix = canonicalizePath(prefix, baseCwd);
  const canonical = [canonicalPrefix.replace(/\/$/, ""), ...segments.slice(firstGlob)].join("/");
  return canonical === absolute ? [absolute] : [absolute, canonical];
}

const GLOB_REGEX: Record<string, string> = {
  "**/": "(.*/)?",
  "**": ".*",
  "*": "[^/]*",
  "?": "[^/]",
};

/** Mirrors the sandbox runtime's globToRegex: `*` stays within a segment, `**` crosses them. */
function globToRegExp(glob: string): RegExp {
  const source = glob
    .replace(/[.^$+{}()|\\]/g, "\\$&")
    .replace(/\[([^\]]*?)$/g, "\\[$1")
    .replace(/\*\*\/|\*\*|\*|\?/g, (token) => GLOB_REGEX[token]!);
  return new RegExp(`^${source}$`);
}

export function matchesPattern(
  filePath: string,
  patterns: string[],
  baseCwd: string = process.cwd(),
): boolean {
  const absolutePath = canonicalizePath(filePath, baseCwd);
  return patterns.some((pattern) => {
    if (pattern.includes("*")) {
      return resolveGlobPattern(pattern, baseCwd).some((glob) =>
        globToRegExp(glob).test(absolutePath),
      );
    }
    const absolutePattern = canonicalizePath(pattern, baseCwd);
    const separator = absolutePattern.endsWith("/") ? "" : "/";
    return absolutePath === absolutePattern || absolutePath.startsWith(absolutePattern + separator);
  });
}
