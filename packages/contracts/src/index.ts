import { z } from "zod";

import { AiAppId, TransferJob, transferCommands } from "./transfer.ts";
import { vaultCommands } from "./vault.ts";

export * from "./transfer.ts";
export * from "./vault.ts";

export const protocolVersion = 49;

// Restarting can't fix these, so the desktop supervisor gives up on them.
export const noRestartExitCodes = {
  invalidBootstrap: 78,
  storageFailed: 79,
} as const;

// Why the vault can't hold a secret. Bee never falls back to keeping one unprotected.
export const VaultProblem = z.enum([
  // Linux with no keyring: safeStorage's `basic_text` uses a key built into Chromium.
  "insecure_keyring",
  "keyring_unavailable",
  "key_unreadable",
  // Headless, with no key file.
  "no_key",
  // The key doesn't open the secrets already stored.
  "wrong_key",
]);
export type VaultProblem = z.infer<typeof VaultProblem>;

// The vault's key-encryption key: 32 bytes. Only ever travels on the bootstrap channel.
export const VaultKey = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), key: z.base64().length(44) }),
  z.object({ status: z.literal("unavailable"), problem: VaultProblem }),
]);
export type VaultKey = z.infer<typeof VaultKey>;

export const Bootstrap = z.object({
  port: z.number().int().min(0).max(65535),
  token: z.string().min(32),
  dataDir: z.string().min(1),
  allowedOrigins: z.array(z.string()),
  // Dev and tests only: lets bots be created on the fake engine.
  fakeEngine: z.boolean().optional(),
  // Tests only: replaces the `claude` binary, so they never touch the real CLI.
  claudeCommand: z.array(z.string().min(1)).min(1).optional(),
  // Tests only: replaces the `codex` binary, so they never touch the real CLI.
  codexCommand: z.array(z.string().min(1)).min(1).optional(),
  // Sent by the desktop, which unwraps it with the OS keyring. Headless reads a key file instead.
  vault: VaultKey.optional(),
  // Sent only by the desktop app: its server runs in the owner's session, so bots set to `host`
  // control may drive this desktop.
  hostControl: z.boolean().optional(),
  // Sent only by the desktop app when it ships trycua's cua-driver: host control then acts in
  // the background through it, with its own cursor, instead of moving the owner's pointer.
  cuaDriver: z.string().min(1).optional(),
  // Sent only by a packaged desktop app built with a PostHog key. Without it nothing is ever sent.
  // A bad one turns usage data off instead of refusing the whole bootstrap.
  telemetry: z
    .object({
      key: z.string().min(1).max(200),
      host: z.url({ protocol: /^https$/ }),
      appVersion: z.string().regex(/^\d+\.\d+\.\d+[\w.+-]{0,40}$/),
    })
    .optional()
    .catch(undefined),
});
export type Bootstrap = z.infer<typeof Bootstrap>;

// Each later stdin line from the desktop: the OS is about to sleep, or just woke.
export const PowerSignal = z.object({ power: z.enum(["suspend", "resume"]) });
export type PowerSignal = z.infer<typeof PowerSignal>;

// Also from the desktop, about once a second while it runs: seconds since the owner last used
// the mouse or keyboard (Electron's powerMonitor), so foreground input can wait for a pause.
export const IdleSignal = z.object({ idleSeconds: z.number().int().min(0) });
export type IdleSignal = z.infer<typeof IdleSignal>;

// Served at `GET /.well-known/bee-bot` without auth, so a client can identify a server before it connects.
export const ServerInfo = z.object({
  environmentId: z.string(),
  version: z.string(),
  protocolVersion: z.number().int(),
  capabilities: z.array(z.string()),
});
export type ServerInfo = z.infer<typeof ServerInfo>;

export const PauseReason = z.enum([
  "owner",
  "auth_failed",
  "cli_missing",
  // No longer set, since no CLI version blocks a bot. Kept so stored pauses still parse and clear.
  "cli_version",
  // The CLI was found but didn't start or answer.
  "cli_failed",
  "config_dir",
  // The CLI authenticated with a different credential source than the account's lane.
  "credential_source",
  // A site wants a sign-in or a challenge solved, or a browser action is the owner's to do.
  "browser_session",
]);
export type PauseReason = z.infer<typeof PauseReason>;

// What the catalog allows is decided by the server, which knows what the CLI offers today.
export const BotModel = z.string().trim().min(1).max(100);
export type BotModel = z.infer<typeof BotModel>;
export const defaultBotModel: BotModel = "sonnet";

export const Effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof Effort>;

export const BotMode = z.enum(["build", "plan"]);
export type BotMode = z.infer<typeof BotMode>;

export const BotAccess = z.enum(["supervised", "auto-edits", "full"]);
export type BotAccess = z.infer<typeof BotAccess>;

// Only a box run may be unattended.
export const BotBoundary = z.enum(["host", "box"]);
export type BotBoundary = z.infer<typeof BotBoundary>;

// Grants as data, such as `browser` or `gmail.send(to-allowlist)`.
export const Manifest = z.array(z.string().trim().min(1).max(200)).max(100);
// Only the owner's set-bot-manifest writes it.
export const teamManageGrant = "team.manage";
export type Manifest = z.infer<typeof Manifest>;
export const browserGrant = "browser";

// What a bot drives, one per bot. `browser`: its own browser in a box. `computer`: its own desktop
// in a box, with that browser on it. `host`: the owner's real desktop, only while the owner watches.
export const BotControl = z.enum(["browser", "computer", "host", "none"]);
export type BotControl = z.infer<typeof BotControl>;

export const EngineModel = z.object({
  id: BotModel,
  label: z.string(),
  efforts: z.array(Effort),
});
export type EngineModel = z.infer<typeof EngineModel>;

// By engine account. Absent accounts aren't offered on this server.
export const ModelCatalog = z.record(z.string(), z.array(EngineModel));
export type ModelCatalog = z.infer<typeof ModelCatalog>;

export const EngineAccountId = z.enum(["claude", "codex", "fake"]);

export const maxAvatarSeed = 0xffffffff;
export const AvatarSeed = z.number().int().min(0).max(maxAvatarSeed);

// On the host the credential stays in the vendor CLI's own store. In a box an API key lives in
// Bee's vault, and only the egress proxy ever sees it.
export const EngineLane = z.enum(["subscription", "api_key"]);
export type EngineLane = z.infer<typeof EngineLane>;

// Names only, checked again by the server: no scheme, port, path, wildcard or IP literal.
export const EgressHosts = z.array(z.string().trim().min(1).max(253)).max(100);

export const Bot = z.object({
  id: z.string(),
  name: z.string(),
  personality: z.string(),
  // Shown in chat instead of the personality. Null until written, and for an empty personality.
  summary: z.string().nullable(),
  status: z.enum(["ready", "paused"]),
  pauseReason: PauseReason.nullable(),
  // What the engine CLI said when it didn't start, for a `cli_failed` pause.
  pauseDetail: z.string().nullable(),
  roomId: z.string(),
  engineAccountId: z.string(),
  model: BotModel,
  // Null leaves the choice to the CLI.
  effort: Effort.nullable(),
  mode: BotMode,
  access: BotAccess,
  boundary: BotBoundary,
  manifest: Manifest,
  control: BotControl,
  // Whether its browser and box reach every public site. When off, only `egressHosts`.
  egressAnySite: z.boolean(),
  // Hosts a boxed bot may reach besides its engine's own, granted by the owner.
  egressHosts: EgressHosts,
  // R7: what a boxed bot uses on its own when an API key is saved. A subscription is an opt-in.
  unattendedLane: EngineLane,
  avatarSeed: AvatarSeed,
  // The real path of the owner's folder. Null keeps the bot in its private workspace.
  projectPath: z.string().nullable(),
  // Set while archived: the bot keeps its data but never runs, and no one can reach it.
  archivedAt: z.string().nullable(),
  // The lead that created it.
  parentBotId: z.string().nullable(),
  // Bumped on every edit.
  version: z.number().int(),
});
export type Bot = z.infer<typeof Bot>;

// A file the owner attached to a message. Bots find it in their inbox folder.
export const AttachmentRef = z.object({
  id: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
});
export type AttachmentRef = z.infer<typeof AttachmentRef>;

export const ChatMessage = z.object({
  id: z.string(),
  roomId: z.string(),
  author: z.enum(["human", "bot"]),
  body: z.string(),
  // In call order. `detail` is the short path or command the live row showed, kept on purpose so a
  // finished turn reads the same after a reload. The rest of tool input is never kept here.
  tools: z.array(
    z.object({ name: z.string(), detail: z.string().nullable(), failed: z.boolean() }),
  ),
  // How long the turn behind a bot message ran. Null for owners and for rows older than the column.
  workedMs: z.number().nullable(),
  // The bot that wrote it. Null for owners.
  botId: z.string().nullable(),
  replyToId: z.string().nullable(),
  chainId: z.string().nullable(),
  hop: z.number(),
  attachments: z.array(AttachmentRef),
  createdAt: z.string(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

export const RunStatus = z.enum([
  "Queued",
  "Refused",
  "Running",
  "Completed",
  "Failed",
  "Cancelled",
  "Interrupted",
  // Both hold neither the bot's slot nor the account gate.
  "WaitingUser",
  "WaitingQuota",
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const RunReason = z.enum([
  "unattended",
  "bot_paused",
  "engine_failed",
  "limited",
  "auth_failed",
  "stopped",
  "server_restarted",
  "folder_missing",
  // Unattended on a box bot while boxes can't run, or with no lane R7 allows.
  "box_unavailable",
  "automated_access",
  // Server mode: every box this user may run at once is running.
  "box_limit",
  // Server mode: this month's API-key spend reached the operator's budget.
  "budget",
  // Server mode: a Claude API key is saved while the subscription lane is chosen.
  "credential_conflict",
]);
export type RunReason = z.infer<typeof RunReason>;

export const Run = z.object({
  id: z.string(),
  botId: z.string(),
  status: RunStatus,
  reason: RunReason.nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  chainId: z.string().nullable(),
  hop: z.number(),
  depth: z.number(),
  taskId: z.string().nullable(),
});
export type Run = z.infer<typeof Run>;

export const EngineAccount = z.object({
  id: z.string(),
  label: z.string(),
  lane: EngineLane,
  blockedUntil: z.string().nullable(),
  maxConcurrentRuns: z.number().int(),
});
export type EngineAccount = z.infer<typeof EngineAccount>;

export const ApprovalTool = z.enum(["Read", "Write", "Edit", "Patch", "Glob", "Grep", "Bash"]);
export type ApprovalTool = z.infer<typeof ApprovalTool>;

// Durable, so it must never carry tool input: that can hold secrets.
export const Approval = z.object({
  id: z.string(),
  runId: z.string(),
  botId: z.string(),
  tool: ApprovalTool,
  digest: z.string(),
  status: z.enum(["pending", "allowed", "denied", "expired"]),
  reason: z.enum(["owner", "stopped", "server_restarted"]).nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type Approval = z.infer<typeof Approval>;

export const ApprovalChange = z.object({
  action: z.enum(["create", "replace", "write", "edit", "patch"]),
  removed: z.string().nullable(),
  added: z.string(),
  hiddenChars: z.number(),
  replaceAll: z.boolean(),
  // Only a patch has these. It can touch many files, so `removed` and `added` stay empty.
  files: z.array(z.object({ path: z.string(), removed: z.string(), added: z.string() })).optional(),
});
export type ApprovalChange = z.infer<typeof ApprovalChange>;

// The card's content. Lives only in server memory, for as long as the tool call is held.
export const PendingApproval = z.object({
  id: z.string(),
  detail: z.string(),
  change: ApprovalChange.nullable(),
  canAlwaysAllow: z.boolean(),
});
export type PendingApproval = z.infer<typeof PendingApproval>;

export const BoxState = z.enum(["absent", "creating", "stopped", "starting", "running", "failed"]);
export type BoxState = z.infer<typeof BoxState>;

export const BoxStatus = z.object({
  botId: z.string(),
  state: BoxState,
  reason: z.string().nullable(),
  updatedAt: z.string(),
});
export type BoxStatus = z.infer<typeof BoxStatus>;

export const BoxMachineName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

// Whether a `host` bot may drive this computer's own desktop. Only the desktop app's server can.
// `problem` is plain words for the owner, null when available.
export const HostControlAvailability = z.object({
  available: z.boolean(),
  problem: z.string().nullable(),
  // The owner took their computer back from the bots.
  held: z.boolean(),
});
export type HostControlAvailability = z.infer<typeof HostControlAvailability>;

// The computer the server runs on, so setup can name commands that work there.
export const HostPlatform = z.object({
  os: z.enum(["windows", "macos", "linux"]),
  // Which package manager installs Podman. Null off Linux, or on a distro Bee Bot doesn't know.
  linuxFamily: z.enum(["debian", "fedora", "arch", "suse"]).nullable(),
});
export type HostPlatform = z.infer<typeof HostPlatform>;

export const SetupStep = z.enum([
  "claude-install",
  "claude-login",
  "claude-update",
  "podman-install",
]);
export type SetupStep = z.infer<typeof SetupStep>;

// One place for the commands, so the screen shows exactly what the terminal will run. Null when
// there is no command for this computer.
export function setupCommand({ os, linuxFamily }: HostPlatform, step: SetupStep) {
  switch (step) {
    case "claude-install":
      return os === "windows"
        ? "irm https://claude.ai/install.ps1 | iex"
        : "curl -fsSL https://claude.ai/install.sh | bash";
    case "claude-login":
      return "claude auth login";
    case "claude-update":
      return "claude update";
    case "podman-install":
      if (os === "windows") {
        // Podman machines run on WSL 2; `wsl --install` is a no-op where it already is.
        return "winget install --exact --id RedHat.Podman --accept-source-agreements --accept-package-agreements; wsl --install --no-distribution";
      }
      if (os === "macos") {
        return "brew install podman";
      }
      return linuxFamily && linuxPodman[linuxFamily];
  }
}

const linuxPodman = {
  debian: "sudo apt-get update && sudo apt-get install -y podman",
  fedora: "sudo dnf install -y podman",
  arch: "sudo pacman -S --needed --noconfirm podman",
  suse: "sudo zypper install -y podman",
};

// Whether box bots can run on this computer, and what is missing if not. Never persisted.
export const BoxAvailability = z.object({
  machine: z.string(),
  podmanFound: z.boolean(),
  machineFound: z.boolean(),
  boxdInstalled: z.boolean(),
  imageBuilt: z.boolean(),
  available: z.boolean(),
  settingUp: z.boolean(),
  // What setup is doing, while it runs. `fraction` is how far through that step, only when it
  // can be measured; `detail` says the same in words, e.g. "41 MB of 162 MB".
  progress: z
    .object({
      label: z.string(),
      fraction: z.number().min(0).max(1).nullable(),
      detail: z.string().nullable(),
    })
    .nullable(),
  // Plain words for the owner. Null when boxes are available.
  problem: z.string().nullable(),
});
export type BoxAvailability = z.infer<typeof BoxAvailability>;

// Bee never runs a hand_off: the owner does it, and approving records that it was done.
export const ContinuationKind = z.enum(["approval", "hand_off"]);
export type ContinuationKind = z.infer<typeof ContinuationKind>;

// `claimed` is the broker running the action. A crash then leaves it `unknown`, never retried.
export const ContinuationStatus = z.enum([
  "waiting",
  "approved",
  "denied",
  "expired",
  "claimed",
  "succeeded",
  "failed",
  "unknown",
]);
export type ContinuationStatus = z.infer<typeof ContinuationStatus>;

export const ContinuationReason = z.enum([
  "owner",
  "timeout",
  "no_surface",
  "payload_changed",
  "stopped",
  "server_restarted",
]);
export type ContinuationReason = z.infer<typeof ContinuationReason>;

// `shown` is the whole action as the owner sees it, and `digest` binds a decision to it.
export const Continuation = z.object({
  id: z.string(),
  botId: z.string(),
  runId: z.string(),
  kind: ContinuationKind,
  tool: z.string(),
  shown: z.string(),
  digest: z.string(),
  status: ContinuationStatus,
  reason: ContinuationReason.nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type Continuation = z.infer<typeof Continuation>;

export const AuditInitiator = z.enum(["human", "routine", "bot", "system"]);
export type AuditInitiator = z.infer<typeof AuditInitiator>;

// Only what crossed Bee's gateways: native CLI shell and file tools never do.
export const AuditEntry = z.object({
  id: z.number(),
  runId: z.string().nullable(),
  botId: z.string().nullable(),
  // Both null on rows from before M3.
  initiator: AuditInitiator.nullable(),
  attended: z.boolean().nullable(),
  status: z.string(),
  reason: z.string().nullable(),
  tool: z.string().nullable(),
  // Of the action's payload, which is never kept here.
  digest: z.string().nullable(),
  createdAt: z.string(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

// Engine accounts whose API key the vault holds. Never the key itself.
export const VaultStatus = z.object({ apiKeys: z.array(z.string()) });
export type VaultStatus = z.infer<typeof VaultStatus>;

// Newest first. brokenRowId is the first row whose hash does not follow from the one before it.
export const AuditPage = z.object({
  entries: z.array(AuditEntry),
  brokenRowId: z.number().nullable(),
});
export type AuditPage = z.infer<typeof AuditPage>;

export const ApiKeyAccountId = EngineAccountId.exclude(["fake"]);
export type ApiKeyAccountId = z.infer<typeof ApiKeyAccountId>;

// The handoff socket: the owner watches the bot's browser and may take control of it. Nothing sent
// up this socket is logged, stored or shown to the bot.
// `takeover`: the bot asked the owner to drive its desktop (`request_takeover`).
export const HandoffReason = z.enum(["login", "captcha", "hand_off", "takeover"]);
export type HandoffReason = z.infer<typeof HandoffReason>;

// Coordinates are page CSS pixels.
export const HandoffInput = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mouse"),
    action: z.enum(["down", "up", "move", "wheel"]),
    x: z.number().min(0).max(10_000),
    y: z.number().min(0).max(10_000),
    button: z.enum(["none", "left", "middle", "right"]),
    deltaX: z.number().min(-10_000).max(10_000).optional(),
    deltaY: z.number().min(-10_000).max(10_000).optional(),
  }),
  z.object({
    type: z.literal("key"),
    action: z.enum(["down", "up"]),
    key: z.string().min(1).max(32),
    code: z.string().max(32),
  }),
]);
export type HandoffInput = z.infer<typeof HandoffInput>;

export const HandoffClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("take") }),
  z.object({ type: z.literal("give") }),
  z.object({ type: z.literal("input"), input: HandoffInput }),
  // The private sign-in field: typed into the page's focused field in one go.
  z.object({ type: z.literal("text"), text: z.string().min(1).max(1000) }),
  // The address bar and its buttons. Like `input`, refused unless this socket holds the lease.
  z.object({ type: z.literal("navigate"), url: z.string().min(1).max(2048) }),
  z.object({ type: z.literal("history"), direction: z.enum(["back", "forward"]) }),
  z.object({ type: z.literal("reload") }),
]);
export type HandoffClientMessage = z.infer<typeof HandoffClientMessage>;

export const HandoffServerMessage = z.discriminatedUnion("type", [
  // `mine` is this socket holding the lease, and only then is `leaseId` set: it is what a desktop
  // control ticket is bound to. `requested` is why the bot asked for a person.
  z.object({
    type: z.literal("lease"),
    holder: z.enum(["bot", "human"]),
    mine: z.boolean(),
    leaseId: z.uuid().nullable(),
    requested: HandoffReason.nullable(),
    note: z.string().nullable(),
  }),
  // A JPEG, base64, of a viewport `width` by `height` CSS pixels.
  z.object({ type: z.literal("frame"), data: z.string(), width: z.number(), height: z.number() }),
  z.object({ type: z.literal("unavailable") }),
  // The page the bot's browser shows, sent on joining and whenever it changes.
  z.object({
    type: z.literal("page"),
    url: z.string(),
    title: z.string(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
  }),
]);
export type HandoffServerMessage = z.infer<typeof HandoffServerMessage>;

// An image, base64, of the owner's display, `width` by `height` pixels. A PNG when cua-driver
// takes it, since it gives no JPEG.
export const HostFrame = z.object({
  data: z.string(),
  width: z.number(),
  height: z.number(),
  mime: z.enum(["image/jpeg", "image/png"]),
});
export type HostFrame = z.infer<typeof HostFrame>;

// Opens one `/display` socket, once, for a short while. `expiresAt` is epoch milliseconds.
export const DisplayTicket = z.object({ ticket: z.string(), expiresAt: z.number() });
export type DisplayTicket = z.infer<typeof DisplayTicket>;

export const MemoryType = z.enum(["user", "feedback", "project", "reference"]);
export type MemoryType = z.infer<typeof MemoryType>;
export const MemorySource = z.enum(["user", "agent"]);
export type MemorySource = z.infer<typeof MemorySource>;
export const MemoryStatus = z.enum(["pending", "active", "superseded", "forgotten"]);
export type MemoryStatus = z.infer<typeof MemoryStatus>;
// Team items are read by every bot and written only by the owner, who promotes a bot's proposal.
export const MemoryScope = z.enum(["bot", "team"]);
export type MemoryScope = z.infer<typeof MemoryScope>;

// One limit for the owner and the bot, so one item can never fill the primer.
export const MemoryText = z.string().trim().min(1).max(2000);

export const MemoryItem = z.object({
  id: z.uuid(),
  botId: z.string(),
  type: MemoryType,
  source: MemorySource,
  sourceRef: z.string(),
  status: MemoryStatus,
  created: z.string(),
  supersededBy: z.string().nullable(),
  text: z.string(),
  scope: MemoryScope.default("bot"),
});
export type MemoryItem = z.infer<typeof MemoryItem>;

// A pending item can be a request about another item. Its `text` is then the new text (supersede)
// or the bot's reason (forget).
export function memoryRequest({ status, sourceRef }: Pick<MemoryItem, "status" | "sourceRef">) {
  if (status !== "pending") {
    return undefined;
  }
  const [kind, targetId] = sourceRef.split(":");
  return (kind === "supersede" || kind === "forget") && targetId ? { kind, targetId } : undefined;
}

// Rows for the owner's limit bars. `usedPercent` is null when only a status or reset time is known:
// nothing may turn that into 0.
export const UsageWindow = z.object({
  id: z.string(),
  kind: z.enum(["session", "weekly", "monthly", "other"]),
  label: z.string(),
  windowDurationMins: z.number().nullable(),
  usedPercent: z.number().min(0).max(100).nullable(),
  resetsAt: z.string().nullable(),
  status: z.string().nullable(),
});
export type UsageWindow = z.infer<typeof UsageWindow>;

export const UsageLimits = z.object({
  accountId: z.string(),
  checkedAt: z.string().nullable(),
  windows: z.array(UsageWindow),
  unavailable: z
    .object({ reason: z.enum(["unsupported", "probeFailed"]), message: z.string().nullable() })
    .nullable(),
});
export type UsageLimits = z.infer<typeof UsageLimits>;

export const UsageRefreshResult = z.object({
  outcome: z.enum(["refreshed", "busy", "throttled", "unavailable"]),
});
export type UsageRefreshResult = z.infer<typeof UsageRefreshResult>;

const usageTokens = {
  input: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  output: z.number(),
};
export const UsageTokens = z.object(usageTokens);
export type UsageTokens = z.infer<typeof UsageTokens>;

// `costUsd` is an API-equivalent estimate, never spend. It leaves out `unpricedTokens`.
export const UsageRow = z.object({
  ...usageTokens,
  costUsd: z.number(),
  unpricedTokens: z.number(),
});
export type UsageRow = z.infer<typeof UsageRow>;

export const usageDays = [1, 7, 30, 90] as const;

export const UsageSummary = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unavailable") }),
  z.object({
    status: z.literal("ok"),
    days: z.number(),
    generatedAt: z.string(),
    // The oldest record on disk: transcripts older than this are gone.
    oldestAt: z.string().nullable(),
    files: z.number(),
    skippedLines: z.number(),
    unreadableFiles: z.number(),
    duplicatesDropped: z.number(),
    totals: UsageRow.extend({ sessions: z.number() }),
    models: z.array(UsageRow.extend({ model: z.string() })),
    // A null bot is work done outside Bee.
    bots: z.array(UsageRow.extend({ botId: z.string().nullable() })),
    // Local days, or ISO hours for a one-day window. Empty buckets included.
    series: z.array(UsageRow.extend({ start: z.string() })),
  }),
]);
export type UsageSummary = z.infer<typeof UsageSummary>;

// A skill is a folder holding SKILL.md. The name is also its folder, so it can't name a path.
export const SkillName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const skillLimits = { skillMdBytes: 256 * 1024, files: 200, bytes: 16 * 1024 * 1024 };
const unsafeChar = /[\u0000-\u001f\u007f<>:"|?*\\]/;
// Windows refuses these names in any folder, with or without an extension.
const deviceName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
// Relative and "/"-separated. No part may be empty, `.`, `..`, hidden, a device name, or end in a
// dot or space, which Windows drops.
export const SkillFilePath = z
  .string()
  .min(1)
  .max(1024)
  .refine((path) =>
    path
      .split("/")
      .every(
        (part) =>
          part !== "" &&
          !part.startsWith(".") &&
          !/[. ]$/.test(part) &&
          !unsafeChar.test(part) &&
          !deviceName.test(part),
      ),
  );

// `sha256` is of the files now, null when the folder can't be vouched for (a link, a hidden file).
// `reviewedSha256` is what the owner saw. A skill is on for a bot only while the two match.
export const Skill = z.object({
  name: SkillName,
  description: z.string(),
  source: z.enum(["pasted", "folder", "import", "claude", "codex"]),
  text: z.string(),
  sha256: z.string().nullable(),
  reviewedSha256: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  botIds: z.array(z.string()),
});
export type Skill = z.infer<typeof Skill>;

export const skillUsable = ({ sha256, reviewedSha256 }: Pick<Skill, "sha256" | "reviewedSha256">) =>
  sha256 !== null && sha256 === reviewedSha256;

// What both engines call a tool of the `connectors` MCP server.
export const connectorToolPrefix = "mcp__connectors__";
// That server names a tool `<slug>_<tool>`, so a slug never holds an underscore.
export const ConnectorSlug = z.string().regex(/^[a-z][a-z0-9]{0,15}$/);
export const ConnectorStatus = z.enum([
  "ok",
  "needs_sign_in",
  "needs_client",
  "unreachable",
  "error",
]);
export type ConnectorStatus = z.infer<typeof ConnectorStatus>;
export const ConnectorAuth = z.enum(["none", "bearer", "headers", "oauth"]);
export type ConnectorAuth = z.infer<typeof ConnectorAuth>;

// A tool as the server listed it. `excluded` says why Bee leaves it out, such as a schema too large.
export const ConnectorTool = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  readOnlyHint: z.boolean(),
  destructiveHint: z.boolean(),
  sha256: z.string(),
  excluded: z.string().nullable(),
});
export type ConnectorTool = z.infer<typeof ConnectorTool>;

// `allowWrites` are the write tools that run without asking the owner.
export const ConnectorGrant = z.object({
  botId: z.string(),
  tools: z.union([z.literal("*"), z.array(z.string())]),
  allowWrites: z.array(z.string()),
});
export type ConnectorGrant = z.infer<typeof ConnectorGrant>;

// Never a secret: only whether one is saved, and the header and env names it has values for.
// `ownerBotId` set makes it that bot's alone. Tools reach a bot only while `toolsHash` is
// `reviewedHash`, and a tool is read-only only if the owner marked it so in `readOnlyTools`.
export const Connector = z.object({
  id: z.string(),
  slug: ConnectorSlug,
  name: z.string(),
  transport: z.enum(["http", "stdio"]),
  url: z.string().nullable(),
  command: z.string().nullable(),
  args: z.array(z.string()),
  auth: ConnectorAuth,
  ownerBotId: z.string().nullable(),
  readsPrivate: z.boolean(),
  status: ConnectorStatus,
  lastError: z.string().nullable(),
  tools: z.array(ConnectorTool),
  toolsHash: z.string().nullable(),
  reviewedHash: z.string().nullable(),
  // What the owner saw at the last review, to show what changed since.
  reviewedTools: z.array(z.object({ name: z.string(), sha256: z.string() })),
  readOnlyTools: z.array(z.string()),
  hasSecret: z.boolean(),
  headerKeys: z.array(z.string()),
  envKeys: z.array(z.string()),
  // What a local server's box may reach. Nothing else, and no vendor.
  egressHosts: z.array(z.string()),
  authStatus: z.enum(["not_needed", "missing", "saved", "signed_in", "signed_out"]),
  grants: z.array(ConnectorGrant),
  // Off, it is never contacted or started, and no bot sees it.
  enabled: z.boolean(),
  importedFrom: AiAppId.nullable(),
  refreshedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type Connector = z.infer<typeof Connector>;

export const connectorUsable = ({
  toolsHash,
  reviewedHash,
}: Pick<Connector, "toolsHash" | "reviewedHash">) =>
  toolsHash !== null && toolsHash === reviewedHash;

const ConnectorName = z.string().trim().min(1).max(80);
const ConnectorUrl = z.string().trim().min(1).max(2048);
const ConnectorSecret = z.string().min(1).max(8192);
const SecretMap = z
  .record(z.string().min(1).max(256), ConnectorSecret)
  .refine((map) => Object.keys(map).length <= 32);
const ToolNames = z.array(z.string().max(256)).max(1000);

const MessageBody = z.string().trim().min(1).max(32_000);
export const maxAttachments = 10;
const RoutineName = z.string().trim().min(1).max(80);
const RoomName = z.string().trim().min(1).max(80);
const maxRoomMembers = 12;

export const MeetingTemplate = z.object({
  roomId: z.string(),
  title: z.string().trim().min(1).max(200),
  participants: z.array(z.string()).min(1).max(12),
  agenda: z.array(z.string().trim().min(1).max(200)).min(1).max(10),
  timeboxMin: z.number().int().min(5).max(240),
  maxRoundsPerItem: z.number().int().min(1).max(4).default(2),
  prepMinutes: z.number().int().min(5).max(120).nullable(),
});
export type MeetingTemplate = z.infer<typeof MeetingTemplate>;

export const Routine = z.object({
  id: z.string(),
  botId: z.string(),
  name: RoutineName,
  prompt: MessageBody,
  kind: z.enum(["cron", "once"]),
  cron: z.string().nullable(),
  fireAt: z.string().nullable(),
  timezone: z.string(),
  enabled: z.boolean(),
  skipIfLaterMins: z.number().nullable(),
  // The cron slot. The routine comes due `staggerMs` after it. Null while disabled.
  nextFireAt: z.string().nullable(),
  staggerMs: z.number(),
  // `owner_away` keeps scheduling and records each slot as skipped. `setup_failed` turned it off.
  pausedReason: z.enum(["owner_away", "setup_failed"]).nullable(),
  lastTickAt: z.string().nullable(),
  lastAttemptAt: z.string().nullable(),
  createdAt: z.string(),
  approvedAt: z.string().nullable(),
  // The goal task this routine fires for.
  taskId: z.string().nullable(),
  meeting: MeetingTemplate.nullable(),
});
export type Routine = z.infer<typeof Routine>;

export const FiringReason = z.enum([
  "no_boundary",
  "asleep",
  "bot_paused",
  "disabled",
  "too_late",
  "owner_away",
  "catch_up",
]);
export type FiringReason = z.infer<typeof FiringReason>;

export const RoutineFiring = z.object({
  id: z.string(),
  routineId: z.string(),
  slot: z.string(),
  status: z.enum(["ready", "ran", "skipped", "missed"]),
  reason: FiringReason.nullable(),
  // Earlier slots this one passed over. They have no rows of their own.
  missedBefore: z.number(),
  attempts: z.number(),
  // Set after a failed attempt: the card reopens then, once.
  retryAt: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type RoutineFiring = z.infer<typeof RoutineFiring>;

// `mention` is a bot's room message naming another bot.
export const WakeSource = z.enum([
  "human",
  "routine",
  "task",
  "approval",
  "continue",
  "mention",
  "wait",
  "meeting",
]);
export type WakeSource = z.infer<typeof WakeSource>;

export const LimitRefusal = z.enum([
  "hop",
  "depth",
  "fan_out",
  "mentions",
  "post_budget",
  "backoff",
  "repeated_failure",
  "chain_turns",
  "chain_time",
  "routine_approval",
  "wake_approval",
  "progress_budget",
  "tree_budget",
  "ring",
  "escalation",
  "duplicate",
]);
export type LimitRefusal = z.infer<typeof LimitRefusal>;

const limit = z.number().int().nonnegative();
export const Limits = z.object({
  hop: limit,
  depth: limit,
  fanOut: limit,
  mentions: limit,
  posts: limit,
  postWindowMs: limit,
  chainTurns: limit,
  chainWallMs: limit,
  progressRequests: limit,
  treeTurns: limit,
  ringWindowMs: limit,
  ringBreakMs: limit,
  escalationCap: limit,
  dedupeWindowMs: limit,
});
export type Limits = z.infer<typeof Limits>;
export const LimitOverrides = Limits.partial();
export type LimitOverrides = z.infer<typeof LimitOverrides>;

const minute = 60_000;
export const limitDefaults: Limits = {
  hop: 2,
  depth: 2,
  fanOut: 3,
  mentions: 4,
  posts: 2,
  postWindowMs: 5 * minute,
  chainTurns: 20,
  chainWallMs: 60 * minute,
  progressRequests: 24,
  treeTurns: 300,
  ringWindowMs: 2 * minute,
  ringBreakMs: 5 * minute,
  escalationCap: 2,
  dedupeWindowMs: minute,
};

export const limitCeilings: Limits = { ...limitDefaults, hop: 4, depth: 4 };

export const ResponderMode = z.enum(["mentions", "default", "everyone_optional", "lead", "auto"]);
export type ResponderMode = z.infer<typeof ResponderMode>;

export const Room = z.object({
  id: z.string(),
  kind: z.enum(["dm", "group"]),
  // Null for a DM, which goes by its bot's name.
  name: z.string().nullable(),
  defaultBotId: z.string().nullable(),
  // Bot IDs, in the order they joined.
  members: z.array(z.string()),
  createdAt: z.string(),
  responderMode: ResponderMode,
  leadBotId: z.string().nullable(),
  // Set by the owner only, and shown to the room's bots as trusted text.
  bulletin: z.string(),
  // Room checks only. Delegation keeps the workspace limits.
  limits: LimitOverrides,
  // Bots stay quiet until `heldUntil`, or for escalation until a human posts.
  held: z.enum(["ring", "escalation"]).nullable(),
  heldUntil: z.string().nullable(),
  hidden: z.boolean(),
});
export type Room = z.infer<typeof Room>;

// How an @mention names a room member: the name lowercased, without its spaces. A mention matches
// the member whose key it equals, or else the one member whose key it starts.
export const mentionKey = (name: string) => name.toLowerCase().replace(/\s+/g, "");

// `args` is the continuation's shown text, never raw input, which could carry a typed secret.
export const NeedsApproval = z.object({
  tool: z.string(),
  args: z.string(),
  reason: z.enum(["approval", "hand_off"]),
  continuationId: z.string(),
});
export type NeedsApproval = z.infer<typeof NeedsApproval>;

// `board` marks a goal, in the origin and the kind. Stored rows hold it, so the name stays.
export const TaskOrigin = z.enum(["human", "routine", "meeting", "wake", "board"]);
export type TaskOrigin = z.infer<typeof TaskOrigin>;
export const Task = z.object({
  id: z.string(),
  kind: z.enum(["delegate", "handoff", "consult", "meeting_action", "board"]),
  chainId: z.string(),
  hop: z.number(),
  depth: z.number(),
  // Null for a goal the owner set.
  parentRunId: z.string().nullable(),
  requesterBotId: z.string(),
  ownerBotId: z.string(),
  roomId: z.string(),
  goal: z.string(),
  status: z.enum([
    "queued",
    "open",
    "waiting",
    "needs_input",
    "done",
    "refused",
    "failed",
    "cancelled",
  ]),
  resultMessageId: z.string().nullable(),
  parentTaskId: z.string().nullable(),
  rootTaskId: z.string(),
  origin: TaskOrigin,
  doneWhen: z.string().nullable(),
  outcome: z.object({ summary: z.string().optional() }).nullable(),
  needsApproval: NeedsApproval.nullable(),
  progressAt: z.string().nullable(),
  blockedBy: z.array(z.string()),
  fork: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof Task>;
export const activeTaskStatuses = ["queued", "open", "waiting", "needs_input"] as const;

export const TeamRequestKind = z.enum([
  "create_bot",
  "update_bot",
  "archive_bot",
  "create_room",
  "invite_to_room",
]);
export type TeamRequestKind = z.infer<typeof TeamRequestKind>;
export const TeamRequest = z.object({
  id: z.string(),
  kind: TeamRequestKind,
  payload: z.record(z.string(), z.unknown()),
  requestedByBotId: z.string(),
  runId: z.string(),
  status: z.enum(["pending", "applied", "declined", "failed"]),
  result: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type TeamRequest = z.infer<typeof TeamRequest>;

export const MeetingStatus = z.enum(["scheduled", "open", "running", "closed", "cancelled"]);
export type MeetingStatus = z.infer<typeof MeetingStatus>;
export const AgendaItem = z.object({
  id: z.string(),
  title: z.string(),
  ownerBotId: z.string().nullable(),
  status: z.enum(["pending", "active", "done", "deferred"]),
  summary: z.string().nullable(),
});
export type AgendaItem = z.infer<typeof AgendaItem>;
export const MeetingRecordKind = z.enum([
  "decision",
  "action",
  "note",
  "risk",
  "proposal",
  "position",
]);
export type MeetingRecordKind = z.infer<typeof MeetingRecordKind>;
export const MeetingRecord = z.object({
  id: z.string(),
  meetingId: z.string(),
  kind: MeetingRecordKind,
  itemId: z.string().nullable(),
  text: z.string(),
  ownerBotId: z.string().nullable(),
  ownerIsHuman: z.boolean(),
  taskId: z.string().nullable(),
  due: z.string().nullable(),
  proposalId: z.string().nullable(),
  options: z.array(z.string()),
  doneAt: z.string().nullable(),
  createdByBotId: z.string(),
  createdAt: z.string(),
});
export type MeetingRecord = z.infer<typeof MeetingRecord>;
export const Meeting = z.object({
  id: z.string(),
  roomId: z.string(),
  facilitatorBotId: z.string(),
  title: z.string(),
  scheduledAt: z.string(),
  timeboxMin: z.number(),
  status: MeetingStatus,
  participants: z.array(z.string()),
  agenda: z.array(AgendaItem),
  currentItem: z.string().nullable(),
  round: z.number(),
  maxRoundsPerItem: z.number(),
  minutesMessageId: z.string().nullable(),
  turnCap: z.number().nullable(),
  turnsUsed: z.number(),
  startedAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  timesUpAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  createdAt: z.string(),
  records: z.array(MeetingRecord),
});
export type Meeting = z.infer<typeof Meeting>;

// The snapshot and the event reducer both filter with this, so replay matches a snapshot.
export const keepsMeeting = ({ status, records }: Meeting) =>
  status === "scheduled" ||
  status === "open" ||
  status === "running" ||
  records.some(({ kind, ownerIsHuman, doneAt }) => kind === "action" && ownerIsHuman && !doneAt);

// `runs` holds only the latest run of each bot.
export const ChatState = z.object({
  bots: z.array(Bot),
  accounts: z.array(EngineAccount),
  messages: z.array(ChatMessage),
  runs: z.array(Run),
  approvals: z.array(Approval),
  // Active and pending only, for every bot.
  memories: z.array(MemoryItem),
  usageLimits: z.array(UsageLimits),
  routines: z.array(Routine),
  skills: z.array(Skill),
  connectors: z.array(Connector),
  // Only the latest of each routine. An open card always is its routine's latest.
  firings: z.array(RoutineFiring),
  rooms: z.array(Room),
  // Active tasks only.
  tasks: z.array(Task),
  noticeAcknowledgedAt: z.string().nullable(),
  boxes: z.array(BoxStatus),
  // Waiting only.
  continuations: z.array(Continuation),
  vault: VaultStatus,
  // The owner was told the vendor's automated-access terms bind them for unattended bots (R7).
  automatedAccessAcknowledgedAt: z.string().nullable(),
  // Null until the owner answers the usage-data question. Off unless they turned it on.
  usageData: z.boolean().nullable(),
  limits: Limits,
  // Pending only.
  teamRequests: z.array(TeamRequest),
  leadsActWithoutAsking: z.boolean(),
  // Live, or still holding an owner's open action item.
  meetings: z.array(Meeting),
});
export type ChatState = z.infer<typeof ChatState>;

export const EventBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("bot.changed"), bot: Bot }),
  z.object({ type: z.literal("bot.archived"), bot: Bot }),
  z.object({ type: z.literal("bot.restored"), bot: Bot }),
  // Its DM and everything it owned went with it. Its messages in other rooms stay, with no bot.
  z.object({ type: z.literal("bot.deleted"), botId: z.string() }),
  z.object({ type: z.literal("account.changed"), account: EngineAccount }),
  z.object({ type: z.literal("message.created"), message: ChatMessage }),
  z.object({ type: z.literal("run.changed"), run: Run }),
  z.object({ type: z.literal("approval.changed"), approval: Approval }),
  z.object({ type: z.literal("memory.changed"), memory: MemoryItem }),
  z.object({ type: z.literal("usage.changed"), limits: UsageLimits }),
  z.object({ type: z.literal("notice.acknowledged"), acknowledgedAt: z.string() }),
  z.object({ type: z.literal("routine.changed"), routine: Routine }),
  z.object({ type: z.literal("routine.deleted"), routineId: z.string() }),
  z.object({ type: z.literal("skill.changed"), skill: Skill }),
  z.object({ type: z.literal("skill.deleted"), name: z.string() }),
  z.object({ type: z.literal("connector.changed"), connector: Connector }),
  z.object({ type: z.literal("connector.deleted"), connectorId: z.string() }),
  z.object({ type: z.literal("firing.changed"), firing: RoutineFiring }),
  z.object({ type: z.literal("room.changed"), room: Room }),
  z.object({ type: z.literal("task.changed"), task: Task }),
  z.object({ type: z.literal("box.changed"), box: BoxStatus }),
  z.object({ type: z.literal("continuation.changed"), continuation: Continuation }),
  z.object({ type: z.literal("vault.changed"), vault: VaultStatus }),
  z.object({ type: z.literal("automated-access.acknowledged"), acknowledgedAt: z.string() }),
  z.object({ type: z.literal("usage-data.changed"), on: z.boolean() }),
  z.object({ type: z.literal("limits.changed"), limits: Limits }),
  z.object({ type: z.literal("team-request.changed"), request: TeamRequest }),
  z.object({ type: z.literal("team-settings.changed"), leadsActWithoutAsking: z.boolean() }),
  z.object({ type: z.literal("meeting.changed"), meeting: Meeting }),
]);
export type EventBody = z.infer<typeof EventBody>;

export const ServerEvent = z.intersection(
  EventBody,
  z.object({ seq: z.number().int().positive(), createdAt: z.string() }),
);
export type ServerEvent = z.infer<typeof ServerEvent>;

export const ClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), afterSeq: z.number().int().nonnegative() }),
  // The monitor wall is open in this client. Thumbnails are taken only while one is.
  z.object({ type: z.literal("wall"), watching: z.boolean() }),
  // Whether this client's window can be seen. Bots use the owner's computer only while one can.
  z.object({ type: z.literal("visibility"), visible: z.boolean() }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// `claude update` for this computer's CLI, run in the background. Never persisted.
export const ClaudeUpdate = z.discriminatedUnion("status", [
  z.object({ status: z.literal("idle") }),
  z.object({ status: z.literal("updating") }),
  // The CLI answered afterwards. `changed`: with another version than before.
  z.object({ status: z.literal("done"), version: z.string().nullable(), changed: z.boolean() }),
  // `detail` is the last line the updater printed.
  z.object({ status: z.literal("failed"), detail: z.string().nullable() }),
]);
export type ClaudeUpdate = z.infer<typeof ClaudeUpdate>;

export const ServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("event"), event: ServerEvent }),
  z.object({ type: z.literal("replay"), events: z.array(ServerEvent) }),
  // Replaces client state: the cursor was pruned or is ahead of the server.
  z.object({
    type: z.literal("snapshot"),
    seq: z.number().int().nonnegative(),
    state: ChatState,
  }),
  // Live output of a running turn. Never persisted, so it has no seq.
  z.object({ type: z.literal("delta"), runId: z.string(), text: z.string() }),
  // Live thinking state. `text` is what to append, and is empty when the CLI hides the thought.
  z.object({
    type: z.literal("thinking"),
    runId: z.string(),
    active: z.boolean(),
    text: z.string(),
  }),
  // A tool call started, or its detail became known: same `toolId`, so clients upsert.
  // `detail` is a short path or command. The reply keeps it in `ChatMessage.tools`; the rest of
  // tool input stays in memory.
  z.object({
    type: z.literal("tool-start"),
    runId: z.string(),
    toolId: z.string(),
    name: z.string(),
    detail: z.string().nullable(),
  }),
  z.object({
    type: z.literal("tool-end"),
    runId: z.string(),
    toolId: z.string(),
    failed: z.boolean(),
  }),
  // The whole pending set, sent on subscribe and on every change. Never persisted.
  z.object({ type: z.literal("pending-approvals"), approvals: z.array(PendingApproval) }),
  // The whole catalog, sent on subscribe and on every change. Never persisted.
  z.object({ type: z.literal("model-catalog"), models: ModelCatalog }),
  // Sent on subscribe and on every change, by a server that can run boxes.
  z.object({ type: z.literal("box-availability"), availability: BoxAvailability }),
  // Sent on subscribe and on every change.
  z.object({ type: z.literal("host-control"), availability: HostControlAvailability }),
  // Sent on subscribe and on every change, by a server that can update Claude Code.
  z.object({ type: z.literal("claude-update"), update: ClaudeUpdate }),
  // `GET /vault` answers differently now.
  z.object({ type: z.literal("vault-changed") }),
  z.object({ type: z.literal("transfer-job"), job: TransferJob.nullable() }),
  // A small JPEG of a bot's screen, base64, sent only to clients watching the wall. Never persisted.
  z.object({
    type: z.literal("thumbnail"),
    botId: z.string(),
    mime: z.literal("image/jpeg"),
    data: z.string(),
    at: z.number(),
  }),
  // The bots a person controls right now, sent to wall watchers on joining and on every change.
  z.object({ type: z.literal("wall"), held: z.array(z.string()) }),
  // An action the bot just took on its screen. `x` and `y` are fractions of the screen's width and
  // height. Typed text is masked as `•••` when it may be secret; `key` carries the keys pressed and
  // `scroll` the direction.
  z.object({
    type: z.literal("activity"),
    botId: z.string(),
    kind: z.enum(["click", "type", "key", "scroll"]),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    text: z.string().nullable(),
  }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

// Usage data (product analytics), sent to PostHog only when the owner turned it on. Each event
// lists exactly the properties it may carry, and the strict schemas refuse any other. Never add
// a free-form string: no message text, names, paths, URLs, hosts, tool names or error messages.
const Count = z.number().int().min(0).max(1_000_000);
const Ms = z
  .number()
  .int()
  .min(0)
  .max(30 * 24 * 60 * 60_000);
// An error's `name` or `code`, such as `TypeError` or `ENOENT`. Never its message.
export const ErrorName = z.string().regex(/^[A-Za-z_]\w{0,63}$/);
const Version = z.string().regex(/^\d+\.\d+\.\d+[\w.+-]{0,40}$/);

export const UsageEvents = {
  app_launched: z.strictObject({ server_ready_ms: Ms }),
  app_foregrounded: z.strictObject({}),
  onboarding_viewed: z.strictObject({}),
  engine_checked: z.strictObject({
    engine: EngineAccountId,
    cli_found: z.boolean(),
    auth: z.enum(["authenticated", "unauthenticated", "unknown"]),
    pause_reason: PauseReason.nullable(),
  }),
  box_setup_completed: z.strictObject({ duration_ms: Ms }),
  box_setup_failed: z.strictObject({
    duration_ms: Ms,
    stage: z.enum(["podman", "machine", "image", "host"]),
  }),
  bot_created: z.strictObject({
    engine: EngineAccountId,
    boundary: BotBoundary,
    control: BotControl,
    access: BotAccess,
    has_project_folder: z.boolean(),
    first: z.boolean(),
  }),
  bot_works_on_changed: z.strictObject({ boundary: BotBoundary, control: BotControl }),
  bot_engine_changed: z.strictObject({
    engine: EngineAccountId,
    model_changed: z.boolean(),
    effort: Effort.nullable(),
    mode: BotMode,
    access: BotAccess,
  }),
  connector_added: z.strictObject({
    transport: z.enum(["http", "stdio"]),
    auth: z.enum(["none", "bearer", "headers", "oauth"]),
    source: z.enum(["url", "import"]),
    bot_only: z.boolean(),
  }),
  connector_oauth_completed: z.strictObject({ ok: z.boolean() }),
  routine_created: z.strictObject({ enabled: z.boolean(), has_skip_window: z.boolean() }),
  routine_fired: z.strictObject({
    status: z.enum(["ran", "skipped", "missed"]),
    reason: FiringReason.nullable(),
    missed_before: Count,
  }),
  message_sent: z.strictObject({
    room: z.enum(["dm", "group"]),
    chars: Count,
    attachments: Count,
    mentions: Count,
    is_reply: z.boolean(),
  }),
  run_started: z.strictObject({
    engine: EngineAccountId,
    boundary: BotBoundary,
    source: WakeSource,
    attended: z.boolean(),
    queued_ms: Ms,
  }),
  run_finished: z.strictObject({
    engine: EngineAccountId,
    boundary: BotBoundary,
    status: RunStatus,
    reason: RunReason.nullable(),
    duration_ms: Ms,
  }),
  approval_requested: z.strictObject({ kind: z.enum(["tool", "action", "hand_off"]) }),
  approval_decided: z.strictObject({
    kind: z.enum(["tool", "action", "hand_off"]),
    decision: z.enum(["allow", "deny", "always", "expired"]),
    wait_ms: Ms,
  }),
  browser_handoff_requested: z.strictObject({
    reason: z.enum(["human_only", "challenge", "other"]),
  }),
  quota_limited: z.strictObject({ engine: EngineAccountId, lane: EngineLane }),
  command_failed: z.strictObject({
    command: z.lazy(() => CommandType),
    status: z.number().int().min(400).max(599),
    code: ErrorName,
  }),
  server_crashed: z.strictObject({
    exit_code: z.number().int().nullable(),
    signal: ErrorName.nullable(),
    uptime_ms: Ms,
    will_restart: z.boolean(),
  }),
  update_installed: z.strictObject({ from_version: Version, to_version: Version }),
  update_failed: z.strictObject({
    stage: z.enum(["check", "download"]),
    code: ErrorName.nullable(),
  }),
};
export type UsageEventName = keyof typeof UsageEvents;
export type UsageProperties<E extends UsageEventName> = z.input<(typeof UsageEvents)[E]>;

// The only events the web app may send.
export const WebUsageEvent = z.enum(["onboarding_viewed"]);

// A stack frame with no path: only the file's base name, which the release's source maps resolve.
export const ErrorFrame = z.strictObject({
  filename: z.string().regex(/^[\w.-]{1,120}$/),
  // An identifier path such as `Object.<anonymous>`, never words.
  function: z.string().regex(/^(?:(?:async|new) )?[\w$.<>[\]]{0,120}$/),
  lineno: z.number().int().min(0),
  colno: z.number().int().min(0),
  chunk_id: z
    .string()
    .regex(/^[\w-]{1,80}$/)
    .optional(),
});
export type ErrorFrame = z.infer<typeof ErrorFrame>;

// An exception's type and frames. Never its message, which can quote the owner's content.
export const ErrorReport = z.strictObject({
  source: z.enum(["server", "desktop", "web"]),
  name: ErrorName,
  frames: z.array(ErrorFrame).max(50),
});
export type ErrorReport = z.infer<typeof ErrorReport>;

const stackLine = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;
const baseName = (location: string) => location.split(/[\\/]/).at(-1)?.split(/[?#]/)[0] ?? "";

// Reads V8's stack format, which Node, Electron and Chromium all use. The stack starts with the
// message, which can quote another program's stack, so its lines are skipped, not parsed.
export function toErrorReport(error: unknown, source: ErrorReport["source"]): ErrorReport {
  const value = error instanceof Error ? error : undefined;
  const code = (value as { code?: unknown } | undefined)?.code;
  const name =
    [code, value?.name].find(
      (candidate): candidate is string => ErrorName.safeParse(candidate).success,
    ) ?? "Error";
  const chunks = chunkIds();
  const messageLines = (value?.message ?? "").split("\n").length;
  const frames = (value?.stack ?? "")
    .split("\n")
    .slice(messageLines)
    .flatMap((line) => {
      const match = stackLine.exec(line);
      if (!match) {
        return [];
      }
      const [, fn = "", location = "", lineno, colno] = match;
      const filename = baseName(location);
      const chunk = chunks.get(filename);
      const frame = ErrorFrame.safeParse({
        filename,
        function: ErrorFrame.shape.function.safeParse(fn).success ? fn : "",
        lineno: Number(lineno),
        colno: Number(colno),
        ...(chunk !== undefined && { chunk_id: chunk }),
      });
      return frame.success ? [frame.data] : [];
    });
  return { source, name, frames: frames.slice(0, 50) };
}

// `posthog-cli sourcemap inject` keys each bundle's chunk ID by a stack taken inside that bundle.
function chunkIds() {
  const ids = (globalThis as { _posthogChunkIds?: Record<string, string> })._posthogChunkIds ?? {};
  const byFile = new Map<string, string>();
  for (const [stack, id] of Object.entries(ids)) {
    const location = stack
      .split("\n")
      .map((line) => stackLine.exec(line)?.[2])
      .find((found) => found !== undefined);
    if (location) {
      byFile.set(baseName(location), id);
    }
  }
  return byFile;
}

// Each later stdin line may also be one of these, from the desktop's main process.
export const DesktopUsage = z.object({
  usage: z.object({
    event: z.enum([
      "app_launched",
      "app_foregrounded",
      "server_crashed",
      "update_installed",
      "update_failed",
    ]),
    properties: z.record(z.string(), z.unknown()),
  }),
});
export type DesktopUsage = z.infer<typeof DesktopUsage>;
export const DesktopError = z.object({ error: ErrorReport });
export type DesktopError = z.infer<typeof DesktopError>;

const botFields = {
  name: z.string().trim().min(1).max(80),
  personality: z.string().trim().max(4000),
  model: BotModel.optional(),
  // Sent so a saved bot keeps the face its form previewed. The server picks one when it's missing.
  avatarSeed: AvatarSeed.optional(),
  // Missing keeps the value, and null clears it.
  projectPath: z.string().trim().min(1).max(1024).nullable().optional(),
};

// Cron and timezone are checked by the server, which gives each its own refusal.
const routineFields = {
  name: RoutineName,
  prompt: MessageBody,
  cron: z.string().trim().min(1).max(100),
  timezone: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  skipIfLaterMins: z.number().int().min(1).max(1440).nullable(),
};

export const Command = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("create-bot"),
    ...botFields,
    engineAccountId: EngineAccountId.optional(),
  }),
  z.object({
    type: z.literal("update-bot"),
    botId: z.uuid(),
    ...botFields,
    // Only so a change can be refused: a session belongs to one vendor.
    engineAccountId: EngineAccountId.optional(),
  }),
  // A partial update. A missing field keeps its value, and a null effort clears it.
  z.object({
    type: z.literal("set-bot-engine"),
    botId: z.uuid(),
    engineAccountId: EngineAccountId.optional(),
    model: BotModel.optional(),
    effort: Effort.nullable().optional(),
    mode: BotMode.optional(),
    access: BotAccess.optional(),
  }),
  z.object({ type: z.literal("set-bot-paused"), botId: z.uuid(), paused: z.boolean() }),
  z
    .object({
      type: z.literal("send-message"),
      messageId: z.uuid(),
      roomId: z.uuid(),
      // Empty only when it carries files.
      body: z.string().trim().max(32_000),
      replyToId: z.uuid().optional(),
      // Uploaded first, through POST /attachments.
      attachmentIds: z.array(z.uuid()).max(maxAttachments).optional(),
      // Bots named with the @ menu. In a DM they aren't woken: the DM's bot is told about them.
      mentions: z.array(z.uuid()).max(maxRoomMembers).optional(),
    })
    .refine(({ body, attachmentIds }) => body !== "" || (attachmentIds?.length ?? 0) > 0),
  z.object({
    type: z.literal("create-room"),
    name: RoomName,
    memberIds: z.array(z.uuid()).min(1).max(maxRoomMembers),
    defaultBotId: z.uuid().nullable().optional(),
  }),
  // Missing keeps the value, and a null default clears it.
  z.object({
    type: z.literal("update-room"),
    roomId: z.uuid(),
    name: RoomName.optional(),
    defaultBotId: z.uuid().nullable().optional(),
    responderMode: ResponderMode.optional(),
    leadBotId: z.uuid().nullable().optional(),
    bulletin: z.string().max(4000).optional(),
    limits: LimitOverrides.optional(),
  }),
  z.object({ type: z.literal("add-room-member"), roomId: z.uuid(), botId: z.uuid() }),
  z.object({ type: z.literal("remove-room-member"), roomId: z.uuid(), botId: z.uuid() }),
  z.object({ type: z.literal("stop-bot"), botId: z.uuid() }),
  z.object({ type: z.literal("archive-bot"), botId: z.uuid() }),
  z.object({ type: z.literal("restore-bot"), botId: z.uuid() }),
  z.object({ type: z.literal("delete-bot"), botId: z.uuid() }),
  z.object({ type: z.literal("stop-all") }),
  z.object({
    type: z.literal("set-account-lane"),
    engineAccountId: EngineAccountId,
    lane: EngineLane,
  }),
  z.object({
    type: z.literal("set-account-concurrency"),
    accountId: EngineAccountId,
    maxConcurrentRuns: z.number().int(),
  }),
  z.object({ type: z.literal("continue-run"), runId: z.uuid() }),
  z.object({ type: z.literal("cancel-meeting"), meetingId: z.uuid() }),
  z.object({ type: z.literal("finish-meeting-action"), recordId: z.uuid() }),
  z.object({
    type: z.literal("decide-approval"),
    approvalId: z.uuid(),
    digest: z.string(),
    decision: z.enum(["allow", "deny", "always"]),
  }),
  z.object({
    type: z.literal("add-memory"),
    botId: z.uuid(),
    text: MemoryText,
    memoryType: MemoryType,
    // Also how the owner edits an item.
    supersedes: z.uuid().optional(),
  }),
  z.object({
    type: z.literal("decide-memory"),
    memoryId: z.uuid(),
    decision: z.enum(["approve", "reject"]),
  }),
  z.object({ type: z.literal("forget-memory"), memoryId: z.uuid() }),
  z.object({ type: z.literal("acknowledge-notice") }),
  z.object({ type: z.literal("create-routine"), botId: z.uuid(), ...routineFields }),
  z.object({ type: z.literal("update-routine"), routineId: z.uuid(), ...routineFields }),
  z.object({ type: z.literal("delete-routine"), routineId: z.uuid() }),
  z.object({ type: z.literal("start-firing"), firingId: z.uuid() }),
  // Exactly one of the two: SKILL.md pasted, or a folder on this computer to copy in.
  z.object({
    type: z.literal("add-skill"),
    text: z.string().max(skillLimits.skillMdBytes).optional(),
    folder: z.string().trim().min(1).max(1024).optional(),
  }),
  // `sha256` is the one the owner was shown: a skill that changed since can't be marked seen.
  z.object({ type: z.literal("review-skill"), name: SkillName, sha256: z.string() }),
  z.object({ type: z.literal("set-bot-skill"), botId: z.uuid(), name: SkillName, on: z.boolean() }),
  z.object({ type: z.literal("delete-skill"), name: SkillName }),
  // A remote MCP server by URL. A local one comes only from `import-connectors`.
  z.object({
    type: z.literal("add-connector"),
    name: ConnectorName,
    url: ConnectorUrl,
    ownerBotId: z.uuid().nullable().optional(),
    bearer: ConnectorSecret.optional(),
    headers: SecretMap.optional(),
  }),
  // A pasted `{"mcpServers": {...}}` block, as Claude Desktop, Cursor and Claude Code write it.
  z.object({
    type: z.literal("import-connectors"),
    json: z
      .string()
      .min(1)
      .max(256 * 1024),
    ownerBotId: z.uuid().nullable().optional(),
  }),
  // Missing keeps the value. A new URL needs a new sign-in.
  z.object({
    type: z.literal("update-connector"),
    connectorId: z.uuid(),
    name: ConnectorName.optional(),
    url: ConnectorUrl.optional(),
    readsPrivate: z.boolean().optional(),
    egressHosts: EgressHosts.optional(),
  }),
  // `toolsHash` is the list the owner was shown: one that changed since can't be marked seen.
  z.object({
    type: z.literal("review-connector"),
    connectorId: z.uuid(),
    toolsHash: z.string(),
    readOnly: ToolNames,
  }),
  // Replaces what is saved: `bearer` or `headers` for a remote server. A local one's `env` values
  // replace only the names given.
  // `clientId`, with `clientSecret` if it has one, is the OAuth client for a server without
  // dynamic registration, and replaces only that.
  z.object({
    type: z.literal("set-connector-secret"),
    connectorId: z.uuid(),
    bearer: ConnectorSecret.optional(),
    headers: SecretMap.optional(),
    env: SecretMap.optional(),
    clientId: z.string().trim().min(1).max(512).optional(),
    clientSecret: ConnectorSecret.optional(),
  }),
  // Answers `{ authorizationUrl }` for the owner's browser, or `{ needsClient: true }`.
  z.object({ type: z.literal("start-connector-oauth"), connectorId: z.uuid() }),
  z.object({ type: z.literal("refresh-connector"), connectorId: z.uuid() }),
  z.object({ type: z.literal("disconnect-connector"), connectorId: z.uuid() }),
  z.object({ type: z.literal("delete-connector"), connectorId: z.uuid() }),
  z.object({
    type: z.literal("set-bot-connector"),
    botId: z.uuid(),
    connectorId: z.uuid(),
    on: z.boolean(),
    tools: z.union([z.literal("*"), ToolNames]),
    allowWrites: ToolNames,
  }),
  z.object({ type: z.literal("skip-firing"), firingId: z.uuid() }),
  // Box mode (R17). On a hand_off, "approve" means the owner did it themselves. "always" is for a
  // connector write or a vault item only: it stops asking for that one, then approves.
  z.object({
    type: z.literal("decide-continuation"),
    continuationId: z.uuid(),
    digest: z.string(),
    decision: z.enum(["approve", "deny", "always"]),
  }),
  z.object({
    type: z.literal("store-api-key"),
    engineAccountId: ApiKeyAccountId,
    key: z.string().trim().min(1).max(1000),
  }),
  z.object({ type: z.literal("delete-api-key"), engineAccountId: ApiKeyAccountId }),
  z.object({ type: z.literal("acknowledge-automated-access") }),
  z.object({ type: z.literal("set-bot-manifest"), botId: z.uuid(), manifest: Manifest }),
  z.object({ type: z.literal("set-bot-boundary"), botId: z.uuid(), boundary: BotBoundary }),
  // `host` needs `hostConsent`: the owner agreeing, just now, to let the bot use this PC.
  z.object({
    type: z.literal("set-bot-control"),
    botId: z.uuid(),
    control: BotControl,
    hostConsent: z.literal(true).optional(),
  }),
  // The owner's live view of their own display, while a host bot works.
  z.object({ type: z.literal("host-frame") }),
  z.object({ type: z.literal("host-hold"), held: z.boolean() }),
  z.object({ type: z.literal("set-box-machine"), machine: BoxMachineName }),
  z.object({ type: z.literal("set-up-boxes") }),
  // Opens a terminal on this computer with the step's command typed out, run only on Enter.
  z.object({ type: z.literal("open-setup-terminal"), step: SetupStep }),
  // Runs in the background: progress arrives as claude-update.
  z.object({ type: z.literal("update-claude") }),
  // Control (input) is issued only for the lease the asker holds.
  z.object({
    type: z.literal("display-ticket"),
    botId: z.uuid(),
    mode: z.enum(["view", "control"]),
    leaseId: z.uuid().optional(),
  }),
  z.object({
    type: z.literal("set-bot-egress-hosts"),
    botId: z.uuid(),
    anySite: z.boolean(),
    hosts: EgressHosts,
  }),
  z.object({ type: z.literal("set-bot-unattended-lane"), botId: z.uuid(), lane: EngineLane }),
  z.object({ type: z.literal("set-usage-data"), on: z.boolean() }),
  z.object({ type: z.literal("set-limits"), limits: LimitOverrides }),
  z.object({
    type: z.literal("decide-team-request"),
    requestId: z.uuid(),
    decision: z.enum(["apply", "decline"]),
  }),
  z.object({ type: z.literal("set-team-settings"), leadsActWithoutAsking: z.boolean() }),
  // From the web app, which never talks to PostHog itself. Dropped unless usage data is on.
  z.object({ type: z.literal("track"), event: WebUsageEvent }),
  z.object({ type: z.literal("report-error"), error: ErrorReport }),
  ...vaultCommands,
  ...transferCommands,
]);
export type Command = z.infer<typeof Command>;
const commandTypes = new Set<string>(Command.options.map((option) => option.shape.type.value));
const CommandType = z.string().refine((type) => commandTypes.has(type));

// Strict, because the probe reads output holding the owner's organization and more. The email goes
// only to the owner's own screen, and is never logged or stored.
export const EngineStatus = z.strictObject({
  cliFound: z.boolean(),
  // Shown, never required: no CLI version blocks a bot.
  version: z.string().nullable(),
  // `unknown` when this CLI version can't report its login. It doesn't block: each run checks again.
  auth: z.enum(["authenticated", "unauthenticated", "unknown"]),
  email: z.string().nullable(),
  pauseReason: PauseReason.nullable(),
});
export type EngineStatus = z.infer<typeof EngineStatus>;

export const ProtocolNotice = z.object({
  code: z.literal("protocol_mismatch"),
  message: z.string(),
  serverProtocolVersion: z.number().int(),
});
export type ProtocolNotice = z.infer<typeof ProtocolNotice>;

// What the desktop app's updater is doing, sent from its main process to the web app over the preload.
export type DesktopUpdateState =
  | { status: "disabled" }
  | { status: "idle" }
  | { status: "checking" }
  | { status: "downloading"; version: string; percent: number }
  | { status: "ready"; version: string };
