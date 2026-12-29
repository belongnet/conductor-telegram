import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

const PROVIDERS = ["claude", "codex", "cursor"] as const;
const MODELS = [
  "fable-5-1",
  "opus-5-1m",
  "gpt-6-astra",
  "gpt-6-sol",
  "grok-4.7",
  // Newest models (2026-11-18). Accepted alongside the current primaries so a
  // Command Center manifest can move to them without a worker release.
  "fable-5-2",
  "opus-5-5-1m",
  "gpt-6.1-sol",
  // Newest models (2026-12-29). Accepted the same way; the earlier names stay, so
  // a stored manifest revision remains valid.
  "opus-5-6-1m",
  "gpt-6.2-sol",
  "gpt-6.3-astra",
] as const;
export const APPROVED_PROVIDER_MODELS = {
  claude: "fable-5-1",
  codex: "gpt-6-astra",
  cursor: "grok-4.7",
} as const;
export const APPROVED_PROVIDER_MODEL_OPTIONS = {
  claude: ["fable-5-1", "opus-5-1m", "fable-5-2", "opus-5-5-1m", "opus-5-6-1m"],
  codex: ["gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra"],
  cursor: ["grok-4.7"],
} as const;
export const APPROVED_PROVIDER_CAPACITY = {
  claude: 3,
  codex: 2,
  cursor: 2,
} as const;
const RUNTIME_KEYS = new Set([
  "workspace",
  "workspace_id",
  "workspaceid",
  "session",
  "session_id",
  "sessionid",
  "pr_url",
  "prurl",
  "pull_request_url",
  "reset_at",
  "reset_timestamp",
  "provider_reset_at",
]);

const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:@/-]*$/);
const Provider = z.enum(PROVIDERS);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
// Command Center refuses values that Python's str.strip() empties, a set
// that differs from JavaScript's trim() (it includes \x1c-\x1f and \x85).
const PYTHON_SPACE =
  "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PYTHON_BLANK = new RegExp(`^[${PYTHON_SPACE}]*$`);
export function blankForCommandCenter(value: string): boolean {
  return PYTHON_BLANK.test(value);
}
const NonBlank = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !blankForCommandCenter(value), "must not be blank");
// Command Center accepts only these check names, so a manifest that it would
// refuse is refused here before it can be staged.
const CheckName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.:/ -]{0,254}$/,
    "must be a check name of letters, digits, spaces and _.:/-"
  );
const PROJECT_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,255}$/;
const CanonicalEvidence = z
  .object({
    kind: z.enum(["github", "gitlab"]),
    project_path: NonBlank(512).refine(
      (value) => {
        const segments = value.split("/");
        return (
          segments.length >= 2 &&
          segments.every((segment) => PROJECT_PATH_SEGMENT.test(segment))
        );
      },
      "must be a group/project path of at least two safe segments"
    ),
    base_branch: NonBlank(255),
  })
  .strict();
const DeliveryChecks = {
  required_checks: z.array(CheckName).optional(),
  check_allowlist: z.array(CheckName).optional(),
  canonical_evidence: CanonicalEvidence.optional(),
};

function isSafePromptPath(value: string): boolean {
  if (
    path.isAbsolute(value) ||
    value.includes("\\") ||
    value.includes("\0") ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== ".."
  );
}

const SAFE_VALIDATION_SCRIPT =
  /^(?:test(?::[A-Za-z0-9_.-]+)?|lint(?::[A-Za-z0-9_.-]+)?|typecheck(?::[A-Za-z0-9_.-]+)?|check(?::[A-Za-z0-9_.-]+)?|verify(?::[A-Za-z0-9_.-]+)?|build(?::[A-Za-z0-9_.-]+)?|qa|ci)$/i;
// Command Center matches these with Python's re.IGNORECASE. The u flag folds
// the long s ("puſh") the same way; Python also folds a dotless or dotted I
// into i, which no JavaScript flag does, so those are folded first.
const UNSAFE_VALIDATION_TOKEN =
  /(?:^|[:/_-])(?:deploy|publish|release|push|destroy|apply|secret|outreach|spend)(?:$|[:/_-])/iu;

function hasUnsafeToken(argument: string): boolean {
  return UNSAFE_VALIDATION_TOKEN.test(argument.replace(/[\u0130\u0131]/g, "i"));
}

// Package-manager options that name a directory or package.
const PACKAGE_PATH_OPTIONS = ["--prefix", "--filter", "--workspace", "--cwd", "--dir", "-C"];

/** A path Command Center accepts as a script or package location. */
function isContainedRelativePath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return (
    !normalized.startsWith("/") &&
    normalized.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function isSafeValidationCommand(argv: readonly string[]): boolean {
  if (
    argv.length === 0 ||
    argv.some(
      (argument) =>
        /[\r\n\0]/.test(argument) || hasUnsafeToken(argument)
    )
  ) {
    return false;
  }
  const executable = path.posix.basename(argv[0]).toLowerCase();
  const args = argv.slice(1);
  if (["pytest", "vitest", "jest", "tsc", "eslint", "ruff", "mypy"].includes(executable)) {
    return true;
  }
  if (["python", "python3"].includes(executable)) {
    return args[0] === "-m" && args[1] === "pytest";
  }
  if (["bash", "sh"].includes(executable)) {
    if (!args[0] || args[0] === "-c" || args[0].startsWith("-")) return false;
    if (!isContainedRelativePath(args[0])) return false;
    const script = path.posix.basename(args[0]);
    return (
      /(?:test|check|lint|verify|qa)/i.test(script) ||
      args.includes("--check")
    );
  }
  if (["npm", "pnpm", "bun", "yarn"].includes(executable)) {
    const positional: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const argument = args[index]!;
      if (PACKAGE_PATH_OPTIONS.includes(argument)) {
        index += 1;
        if (index < args.length && !isContainedRelativePath(args[index]!)) return false;
        continue;
      }
      // Command Center reads only the spaced form; a path joined to its
      // option (--dir=x, -Cx) must stay inside the repository too.
      const joined = PACKAGE_PATH_OPTIONS.find((option) =>
        option === "-C" ? argument.startsWith(option) : argument.startsWith(`${option}=`)
      );
      if (joined) {
        if (!isContainedRelativePath(argument.slice(joined.length).replace(/^=/, ""))) return false;
        continue;
      }
      if (!argument.startsWith("-")) positional.push(argument);
    }
    if (positional[0] === "run") positional.shift();
    return Boolean(positional[0] && SAFE_VALIDATION_SCRIPT.test(positional[0]));
  }
  if (executable === "cargo") {
    return ["test", "check", "clippy", "build"].includes(args[0] ?? "");
  }
  if (executable === "go") {
    return ["test", "vet", "build"].includes(args[0] ?? "");
  }
  if (["make", "gmake"].includes(executable)) {
    const targets = args.filter((argument) => !argument.startsWith("-"));
    return targets.length > 0 && targets.every((target) => SAFE_VALIDATION_SCRIPT.test(target));
  }
  return false;
}

// Command Center's _safe_validation_probe_url: no local, cloud-metadata or
// non-public address. The ranges are every one Python's ipaddress calls
// private, loopback, link-local, reserved, multicast or unspecified, in any
// Python release Command Center may run on.
const UNSAFE_PROBE_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
]);
const UNSAFE_PROBE_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];
// One list per family: a BlockList checks an IPv4 address against IPv6
// rules too, in its ::ffff:0:0/96 form, which ::/8 covers.
const UNSAFE_PROBE_IPV4 = new BlockList();
const UNSAFE_PROBE_IPV6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  UNSAFE_PROBE_IPV4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 8],
  ["100::", 8],
  ["200::", 7],
  ["400::", 6],
  ["800::", 5],
  ["1000::", 4],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["4000::", 3],
  ["6000::", 3],
  ["8000::", 3],
  ["a000::", 3],
  ["c000::", 3],
  ["e000::", 4],
  ["f000::", 5],
  ["f800::", 6],
  ["fc00::", 7],
  ["fe00::", 9],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  UNSAFE_PROBE_IPV6.addSubnet(network, prefix, "ipv6");
}
// Python and WHATWG URL parsers agree on the host only for a URL that starts
// with the scheme and two slashes and holds no backslash, space or control
// character; Command Center reads the host the Python way.
const PROBE_URL_SHAPE = new RegExp(
  `^https?://[^/\\\\${PYTHON_SPACE}\\x00-\\x20\\x7f][^\\\\${PYTHON_SPACE}\\x00-\\x20\\x7f]*$`,
  "i"
);

function isSafeProbeUrl(value: string): boolean {
  if (!PROBE_URL_SHAPE.test(value)) return false;
  let hostname: string;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    hostname = parsed.hostname;
  } catch {
    return false;
  }
  const host = hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "").toLowerCase();
  if (!host || UNSAFE_PROBE_HOSTS.has(host)) return false;
  if (UNSAFE_PROBE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  const family = isIP(host);
  if (family === 4) return !UNSAFE_PROBE_IPV4.check(host, "ipv4");
  if (family === 6) return !UNSAFE_PROBE_IPV6.check(host, "ipv6");
  return true;
}

// Command Center's _recurrence_interval: daily, weekly, or every n minutes,
// hours or days up to a year, read after Python's strip() and lower().
const RECURRING_SCHEDULE = new RegExp(
  `^(?:daily|@daily|weekly|@weekly|every[${PYTHON_SPACE}]+([1-9][0-9]*)[${PYTHON_SPACE}]*([mhd]))$`
);
const PYTHON_STRIP = new RegExp(`^[${PYTHON_SPACE}]+|[${PYTHON_SPACE}]+$`, "g");
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const MAX_RECURRENCE_MS = 365 * UNIT_MS.d;

/**
 * A recurring schedule's interval, or null for one Command Center refuses.
 * The manifest and the scheduler both read schedules with this, so every
 * accepted schedule runs.
 */
export function recurrenceIntervalMs(schedule: string): number | null {
  const normalized = schedule.replace(PYTHON_STRIP, "").toLowerCase();
  const match = normalized.match(RECURRING_SCHEDULE);
  if (!match) return null;
  const interval = match[1]
    ? Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS]
    : normalized.endsWith("weekly")
      ? 7 * UNIT_MS.d
      : UNIT_MS.d;
  return interval <= MAX_RECURRENCE_MS ? interval : null;
}

const ManifestSchema = z
  .object({
    version: z.literal(2),
    global: z
      .object({
        provider_capacity: z
          .object({
            claude: z.number().int().positive(),
            codex: z.number().int().positive(),
            cursor: z.number().int().positive(),
          })
          .strict(),
        provider_models: z
          .object({
            claude: z.enum(MODELS),
            codex: z.enum(MODELS),
            cursor: z.enum(MODELS),
          })
          .strict(),
      })
      .strict(),
    lanes: z
      .array(
        z
          .object({
            id: Id,
            title: NonBlank(240).optional(),
            repository: z
              .object({
                owner: Id,
                name: Id,
                base_branch: NonBlank(255),
              })
              .strict(),
            prompt: z
              .object({
                path: NonBlank(1024)
                  .refine(
                    isSafePromptPath,
                    "must be a relative path contained by the manifest directory"
                  ),
                sha256: Sha256,
              })
              .strict(),
            priority: z.number().int(),
            preferred_providers: z.array(Provider).min(1),
            fallback_providers: z.array(Provider).default([]),
            dependencies: z
              .array(
                z
                  .object({
                    lane_id: Id,
                    milestone: z.enum(["pr_opened", "merged", "validated"]),
                  })
                  .strict()
              )
              .default([]),
            policy: z.discriminatedUnion("kind", [
              z.object({ kind: z.literal("one_shot") }).strict(),
              z
                .object({
                  kind: z.literal("recurring"),
                  enabled: z.boolean().default(false),
                  schedule: NonBlank(4096).refine(
                    (value) => recurrenceIntervalMs(value) !== null,
                    "unsupported recurring schedule; use daily, weekly, or every <positive integer><m|h|d> of at most a year"
                  ),
                })
                .strict(),
            ]),
            delivery_adapter: z.discriminatedUnion("kind", [
              z.object({ kind: z.literal("github"), ...DeliveryChecks }).strict(),
              z.object({ kind: z.literal("gitlab"), ...DeliveryChecks }).strict(),
            ]),
            merge_policy: z
              .object({
                method: z.enum(["squash", "merge", "rebase"]),
                auto_merge: z.boolean(),
                deploy_notes: z.string().default(""),
                replay_notes: z.string().default(""),
              })
              .strict(),
            validation_profile: z
              .object({
                commands: z.array(z.array(NonBlank(4096)).min(1)).default([]),
                probes: z
                  .array(
                    z
                      .object({
                        url: NonBlank(4096).refine(
                          isSafeProbeUrl,
                          "must be a public, read-only HTTP(S) URL"
                        ),
                        method: z.literal("GET").default("GET"),
                      })
                      .strict()
                  )
                  .default([]),
              })
              .strict()
              .refine(
                (value) => value.commands.length > 0 || value.probes.length > 0,
                "validation profile requires a deterministic command or read-only probe"
              ),
            managed_tags: z.array(NonBlank(128)).min(1),
          })
          .strict()
      )
      .min(1),
  })
  .strict()
  .superRefine((manifest, context) => {
    for (const provider of PROVIDERS) {
      if (
        manifest.global.provider_capacity[provider] !==
        APPROVED_PROVIDER_CAPACITY[provider]
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["global", "provider_capacity", provider],
          message: `must be ${APPROVED_PROVIDER_CAPACITY[provider]}`,
        });
      }
      if (!(APPROVED_PROVIDER_MODEL_OPTIONS[provider] as readonly string[]).includes(
        manifest.global.provider_models[provider]
      )) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["global", "provider_models", provider],
          message: `must be ${APPROVED_PROVIDER_MODEL_OPTIONS[provider].join(" or ")}`,
        });
      }
    }
    const ids = new Set<string>();
    for (const [index, lane] of manifest.lanes.entries()) {
      if (ids.has(lane.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "id"],
          message: `duplicate lane id "${lane.id}"`,
        });
      }
      ids.add(lane.id);
      const providers = [...lane.preferred_providers, ...lane.fallback_providers];
      if (new Set(providers).size !== providers.length) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "fallback_providers"],
          message: "provider preference order contains a duplicate",
        });
      }
      if (
        providers.length !== PROVIDERS.length ||
        PROVIDERS.some((provider) => !providers.includes(provider))
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "preferred_providers"],
          message:
            "provider rotation must include claude, codex, and cursor exactly once",
        });
      }
      const requiredChecks = lane.delivery_adapter.required_checks ?? [];
      if (new Set(requiredChecks).size !== requiredChecks.length) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "delivery_adapter", "required_checks"],
          message: "required check names must be unique",
        });
      }
      const checkAllowlist = lane.delivery_adapter.check_allowlist;
      if (checkAllowlist && new Set(checkAllowlist).size !== checkAllowlist.length) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "delivery_adapter", "check_allowlist"],
          message: "allowed check names must be unique",
        });
      }
      const unlisted = requiredChecks.filter(
        (name) => checkAllowlist && !checkAllowlist.includes(name)
      );
      if (unlisted.length > 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "delivery_adapter", "check_allowlist"],
          message: `must include every required check; missing ${unlisted.join(", ")}`,
        });
      }
      // Command Center accepts any group depth, but a GitHub repository is
      // always owner/repo; anything else could never be read at a gate.
      const canonical = lane.delivery_adapter.canonical_evidence;
      if (canonical?.kind === "github" && canonical.project_path.split("/").length !== 2) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "delivery_adapter", "canonical_evidence", "project_path"],
          message: "GitHub canonical evidence must name exactly owner/repository",
        });
      }
      for (const [commandIndex, command] of lane.validation_profile.commands.entries()) {
        if (!isSafeValidationCommand(command)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["lanes", index, "validation_profile", "commands", commandIndex],
            message:
              "must be a bounded test/lint/typecheck/build/check command and must not deploy, publish, push, or change secrets",
          });
        }
      }
      for (const requiredTag of ["managed:growth", `lane:${lane.id}`]) {
        if (!lane.managed_tags.includes(requiredTag)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["lanes", index, "managed_tags"],
            message: `must include recognized tag "${requiredTag}"`,
          });
        }
      }
      if (
        lane.delivery_adapter.kind === "gitlab" &&
        lane.merge_policy.method === "rebase"
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "merge_policy", "method"],
          message: "GitLab delivery supports squash or merge, not controller-initiated rebase",
        });
      }
      if (lane.policy.kind === "one_shot" && !lane.merge_policy.auto_merge) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "merge_policy", "auto_merge"],
          message: "one-shot lanes require automatic merge after their exact-head gates",
        });
      }
      if (lane.policy.kind === "recurring" && lane.merge_policy.auto_merge) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "merge_policy", "auto_merge"],
          message: "recurring lanes must not automatically merge",
        });
      }
    }
    for (const [index, lane] of manifest.lanes.entries()) {
      for (const [dependencyIndex, dependency] of lane.dependencies.entries()) {
        if (!ids.has(dependency.lane_id)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["lanes", index, "dependencies", dependencyIndex],
            message: `unknown dependency "${dependency.lane_id}"`,
          });
        }
      }
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const byId = new Map(manifest.lanes.map((lane) => [lane.id, lane]));
    const visit = (id: string): boolean => {
      if (visiting.has(id)) return false;
      if (visited.has(id)) return true;
      visiting.add(id);
      for (const dependency of byId.get(id)?.dependencies ?? []) {
        if (!visit(dependency.lane_id)) return false;
      }
      visiting.delete(id);
      visited.add(id);
      return true;
    };
    for (const [index, lane] of manifest.lanes.entries()) {
      if (!visit(lane.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lanes", index, "dependencies"],
          message: "dependency graph contains a cycle",
        });
        break;
      }
    }
  });

export type LaneManifestV2 = z.infer<typeof ManifestSchema> & {
  manifestPath: string;
  manifestHash: string;
};
export type ManifestLane = LaneManifestV2["lanes"][number];
export type ManifestProvider = (typeof PROVIDERS)[number];

/** GitLab delivery, or GitHub delivery proven by GitLab CI, needs a GitLab token. */
export function manifestNeedsGitlab(manifest: Pick<LaneManifestV2, "lanes">): boolean {
  return manifest.lanes.some(
    (lane) =>
      lane.delivery_adapter.kind === "gitlab" ||
      lane.delivery_adapter.canonical_evidence?.kind === "gitlab"
  );
}

export const DEFAULT_LANE_MANIFEST_PATH = path.join(
  os.homedir(),
  ".conductor-telegram",
  "lanes.manifest.v2.json"
);

export class LaneManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaneManifestError";
  }
}

function snakeCaseKey(value: string): string {
  return value.replace(/(?<!^)(?=[A-Z])/g, "_").toLowerCase();
}

function forbiddenRuntimePaths(value: unknown, at = "manifest"): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) =>
      forbiddenRuntimePaths(entry, `${at}[${index}]`)
    );
  }
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>).flatMap(
    ([key, child]) => {
      const current = `${at}.${key}`;
      const own = RUNTIME_KEYS.has(snakeCaseKey(key)) ? [current] : [];
      return [...own, ...forbiddenRuntimePaths(child, current)];
    }
  );
}

export function canonicalManifestJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalManifestJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(
        ([key, child]) =>
          `${JSON.stringify(key)}:${canonicalManifestJson(child)}`
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function manifestHash(value: unknown): string {
  return createHash("sha256").update(canonicalManifestJson(value)).digest("hex");
}

export function resolveLanePromptPath(
  manifestPath: string,
  promptPath: string
): string {
  if (!isSafePromptPath(promptPath)) {
    throw new LaneManifestError(
      "Prompt path must be relative and contained by the manifest directory"
    );
  }
  const root = realpathSync(path.dirname(path.resolve(manifestPath)));
  const candidate = path.resolve(root, promptPath);
  if (!existsSync(candidate)) {
    throw new LaneManifestError(`Prompt does not exist: ${candidate}`);
  }
  const resolved = realpathSync(candidate);
  if (!resolved.startsWith(`${root}${path.sep}`) || !statSync(resolved).isFile()) {
    throw new LaneManifestError(
      `Prompt must resolve to a file beneath the manifest directory: ${promptPath}`
    );
  }
  return resolved;
}

export function laneManifestRevisionId(
  manifest: Pick<LaneManifestV2, "manifestHash">
): string {
  return `growth-v2-${manifest.manifestHash.slice(0, 20)}`;
}

export function parseLaneManifest(
  value: unknown,
  manifestPath: string,
  options: { verifyPrompts?: boolean } = {}
): LaneManifestV2 {
  const forbidden = forbiddenRuntimePaths(value);
  if (forbidden.length > 0) {
    throw new LaneManifestError(
      `Runtime IDs/URLs/reset timestamps are forbidden in Manifest v2: ${forbidden
        .slice(0, 5)
        .join(", ")}`
    );
  }
  const result = ManifestSchema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 8)
      .map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`)
      .join("; ");
    throw new LaneManifestError(`Invalid lane manifest: ${issues}`);
  }
  if (options.verifyPrompts !== false) {
    for (const lane of result.data.lanes) {
      const promptPath = resolveLanePromptPath(manifestPath, lane.prompt.path);
      const digest = createHash("sha256")
        .update(readFileSync(promptPath))
        .digest("hex");
      if (digest !== lane.prompt.sha256) {
        throw new LaneManifestError(
          `Lane ${lane.id} prompt hash mismatch: expected ${lane.prompt.sha256}, got ${digest}`
        );
      }
    }
  }
  return {
    ...result.data,
    manifestPath,
    manifestHash: manifestHash(result.data),
  };
}

export function laneManifestPath(
  env: NodeJS.ProcessEnv = process.env
): string {
  return env.LANES_MANIFEST?.trim() || DEFAULT_LANE_MANIFEST_PATH;
}

export function loadLaneManifest(
  env: NodeJS.ProcessEnv = process.env
): LaneManifestV2 | null {
  const manifestPath = laneManifestPath(env);
  if (!existsSync(manifestPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new LaneManifestError(
      `Could not read lane manifest at ${manifestPath}: ${(error as Error).message}`
    );
  }
  return parseLaneManifest(parsed, manifestPath);
}
