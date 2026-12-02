import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import { IPC_ENDPOINTS, type IpcEndpoint, LOCAL_SERVER_ID } from "@openbot/contracts/ipc";
import { isString } from "@openbot/contracts/runtime-values";
import { createOpenBotLogger, redactText } from "@openbot/logging";
import { Effect, Result } from "effect";
import { z } from "zod";
import type { DynamicToolCallParams } from "../protocol";
import { APP_ACTION_SIGNATURES } from "./app-action-signatures.generated";
import type { StandingApproval } from "./approval-rules";
import type { ToolApprovalDecision } from "./attention-registry";
import { type OpenBotToolResponse, openBotToolFailure, openBotToolResult } from "./routine-tools";
import type { ToolOperationFailed } from "./tool-operation";

// One registry of every user-facing app action: the request endpoints of IPC_ENDPOINTS.
// app_action_search lists them. app_action_call runs read actions at once, write and
// destructive actions only after the owner approves a card in a person's own request, and
// never person-only actions (see docs/architecture/app-actions.md).

const logger = createOpenBotLogger("app-actions");

export const APP_ACTION_RISKS = ["read", "write", "destructive", "person-only"] as const;
export type AppActionRisk = (typeof APP_ACTION_RISKS)[number];

export interface AppAction {
  /** `group.key`, as in IPC_ENDPOINTS.group.key. */
  id: string;
  group: string;
  key: string;
  channel: string;
  /** Scoped requests take AgentIpcRequest; app_action_call adds `{ serverId: "local" }`. */
  scoped: boolean;
  risk: AppActionRisk;
  reason: string;
  description: string;
  payloadType: string;
  resultType: string;
}

/**
 * Hand-reviewed reads: they return state and change nothing. Anything not listed here is
 * not "read", even when its name starts with get or list. Reads of secrets, credentials,
 * sign-in state, MCP or provider configuration (headers, env, keys), joined servers, and
 * native windows are left out on purpose.
 */
export const READ_ACTIONS: ReadonlySet<string> = new Set([
  // app
  "app.getAppInfo",
  "app.getSetupState",
  "app.getAnalyticsPreference",
  "app.getAnalyticsDefault",
  "app.getApprovalAutomation",
  "app.getBusyMessageModePreference",
  "app.getAgentDefaults",
  "app.getAgentMemoryLimitPreference",
  "app.getRemoteSessionReusePreference",
  "app.getRemoteNetworkRoute",
  "app.getAppBehaviorPreference",
  "app.getAppLanguagePreference",
  "app.getAppLogoColorPreference",
  "app.getAppAppearancePreference",
  "app.listInstalledFonts",
  "app.getAppInterfaceSizePreference",
  "app.getSentMessageStats",
  "app.getExternalLinkPreference",
  "app.listExternalLinkBrowsers",
  "app.getChatWindows",
  // providers and runtimes
  "providers.providerUsageResets",
  "providerRuntimes.getStatus",
  "providerDetection.getSettings",
  "acpRegistry.search",
  "acpRegistry.installed",
  "acpRegistry.status",
  "customAgents.list",
  "customAgents.usage",
  "providerAdmin.getRuntimes",
  // voice
  "voice.getModelStatus",
  "voice.getModelStatuses",
  "voice.getSettings",
  "voice.getSpeechSettings",
  "voice.getSpeechModelStatus",
  "voice.getServer",
  // background processes
  "backgroundProcesses.list",
  // skills
  "skills.localList",
  "skills.localGet",
  "skills.list",
  "skills.get",
  "skills.getBySlug",
  "skills.pluginCatalog",
  "skills.listMine",
  "skills.listInstalled",
  // messaging connections (overviews only, no link codes)
  "messaging.getSlackOverview",
  "messaging.getDiscordOverview",
  "messaging.getDiscordAccess",
  "messaging.getTelegramOverview",
  "messaging.getWhatsAppOverview",
  "messaging.listWhatsAppGroups",
  "messaging.hostOverview",
  "messaging.hostGetDiscordAccess",
  "messaging.hostGetWhatsAppOverview",
  "messaging.hostListWhatsAppGroups",
  // server settings of this computer
  "hostAdmin.getReleaseStatus",
  "hostAdmin.getUpdateStatus",
  "hostAdmin.getTimezone",
  "hostAdmin.getSignalHome",
  "hostAdmin.getVoiceModel",
  "hostAdmin.getTurnLimits",
  "hostAdmin.getAgentLimit",
  "hostAdmin.getPersonality",
  "hostAdmin.getAgentMemoryLimit",
  "hostAdmin.getMemoryReview",
  "hostAdmin.getSkillLearning",
  "hostAdmin.getBrowsingMemory",
  "hostAdmin.getRemoteChatContent",
  "hostAdmin.getMachineAlerts",
  "hostAdmin.getPromptCacheTtl",
  "hostAdmin.getCacheExpiryCompaction",
  "hostAdmin.getMediaApprovalCredits",
  "hostAdmin.getClaudeUserSetup",
  "hostAdmin.getClaudeCompactWindow",
  "hostAdmin.getModelVisibility",
  "hostAdmin.getAgentAccess",
  "hostAdmin.getAuditLog",
  "githubConnector.status",
  "githubConnector.hostStatus",
  "githubConnector.repositories",
  "githubConnector.hostRepositories",
  // sites, feeds, account state
  "hostedSites.list",
  "routineFeed.get",
  "referral.getState",
  "hostedServers.list",
  "hostedServers.plans",
  "marketplaceAgents.list",
  "marketplaceAgents.get",
  "marketplaceAgents.getListing",
  "marketplaceAgents.listMine",
  "agentTemplates.get",
  "update.getStatus",
  "update.getPreference",
  "notifications.getPreference",
  // agents, chats, channels, tasks
  "agent.getStatus",
  "agent.getRuntimeSnapshot",
  "agent.getAnalytics",
  "agent.getHostAnalytics",
  "agent.getUsage",
  "agent.listModels",
  "agent.listAgents",
  "agent.readAgentSessionSettings",
  "agent.listInstalledSkills",
  "agent.listChannels",
  "agent.readChannel",
  "agent.channelCompactAvailability",
  "agent.getSidebarLayout",
  "agent.getSidebarPins",
  "agent.listHiddenAgents",
  "agent.listAgentNotificationLevels",
  "agent.readConversation",
  "agent.readConversationPage",
  "agent.searchConversationMessages",
  "agent.searchConversationFiles",
  "agent.listConversationReads",
  "agent.listQueue",
  "agent.listActiveQueues",
  "agent.listWaits",
  "agent.listPinnedMessages",
  "agent.listTasks",
  "agent.listArchivedTasks",
  "agent.readTask",
  "agent.readTaskPage",
  "agent.readTaskAround",
  "agent.listTaskReads",
  "agent.readPendingApproval",
  "agent.readMediaApproval",
  "agent.readCreditsAskMuted",
  "agent.listPendingPrompts",
  "agentMemories.getMemorySelection",
  "agentMemories.listMemories",
  "sharedTables.listTables",
  "agentRoutines.listRoutines",
  "agentRoutines.listRoutineRuns",
  "agentRoutines.routineCalendar",
  "channelMemories.listChannelMemories",
  "channelFolders.listChannelFolders",
  "channelRoutines.listChannelRoutines",
  "channelRoutines.listChannelRoutineRuns",
  "workflows.list",
  "workflows.get",
  "workflows.versions",
  "workflows.versionGraph",
  "workflows.runs",
  "workflows.run",
  "workflows.stepSettings",
  "workflows.githubCatalog",
  "workflows.githubOptions",
  "workflows.githubHistory",
  "workflows.mediaProviders",
  "workflows.mediaCredits",
  "workflows.mediaCatalog",
  "workflows.mediaPrice",
  "workflows.folders",
  "crm.overview",
  "crm.customers",
  "crm.payments",
  "crm.activity",
  "crm.settings",
  "routineResults.options",
  "routineResults.destination",
  "routineResults.deliveries",
  "agentAttachments.listWorkspaceDirectory",
  "agentFolders.listAgentFolders",
  "agentInstructions.readAgentInstructions",
  "browser.listTabs",
  "browser.getDisplayState",
  "browser.getControlState",
  "servers.list",
  "servers.getPresence",
  "agentAdmin.getAgentHostSettings",
  "agentAdmin.getAgentBackupModels",
  "agentAdmin.getAgentNewChat",
  "agentAdmin.getAgentPlanCard",
  "agentAdmin.getAgentBuiltinMemory",
  "agentAdmin.getAgentFastMode",
  "agentAdmin.listBrowserProfiles",
  "agentAdmin.getAgentBrowserProfile",
  "agentAdmin.getAgentDefaultsOverview",
  "agentAdmin.getBrowserComputerSharing",
  "agentAdmin.listBrowserTabProfiles",
  "agentAdmin.getAgentAdminSettings",
  "agentAdmin.listAgentSkills",
  "mcpServers.getMcpAccess",
  "storage.getUsage",
  "storage.getDisk",
  "storage.getMachineMetrics",
  "storage.getLibraryFolders",
  "storage.getRemovableRuntimes",
  "instanceTransfer.summary",
  "host.getStatus",
  "host.getPresence",
  "host.listMembers",
  "host.getRemoteControlPolicy",
  "events.getStatus",
  "events.listActivity",
  "events.listRoutineRuns",
]);

/** Whole groups that hold credentials, money, account security, or this computer's native UI. */
export const PERSON_ONLY_GROUPS: Readonly<Record<string, string>> = {
  vault: "Saved secrets.",
  passwordManagers: "Password manager connections.",
  bitwardenConnector: "Password manager connection.",
  onePasswordConnector: "Password manager connection.",
  linkAccount: "Account linking.",
  nearWallet: "Crypto wallet and payments.",
  auth: "Account sign-in, sessions and devices.",
  billing: "Billing details and payments.",
  credits: "Credit purchases and transfers.",
  license: "License purchases.",
  macAutomation: "Native automation permission.",
  terminal: "A terminal on this computer.",
  agentDock: "Native dock window.",
  browserDock: "Native dock window.",
  dynamicIsland: "Native overlay window.",
  browserInput: "Live user input to the browser.",
  computerUse: "OS permission panes.",
  remoteDesktop: "Remote desktop sessions.",
  attachmentImports: "Native file import.",
};

/** Groups whose changes only a person makes: other computers, paid servers, sharing, updates, whole-data moves. */
const PERSON_ONLY_WRITE_GROUPS: Readonly<Record<string, string>> = {
  servers: "Joined server connections and their members.",
  hostedServers: "Paid hosted servers.",
  localServers: "Local server processes.",
  host: "Sharing this computer: invites, members, sessions, remote control.",
  update: "Installs updates and restarts the app.",
  maintenance: "Exports all data or diagnostics.",
  instanceTransfer: "Moves all data between servers.",
  agentImport: "Imports agents from files.",
};

/** Actions that answer approval cards or widen permissions: an agent must never do these, even with a card. */
export const PERSON_ONLY_ACTIONS: Readonly<Record<string, string>> = {
  "voice.startAgentVoice": "Opens a live microphone call.",
  "voice.agentVoiceAudio": "Live microphone audio of a call.",
  "voice.interruptAgentVoice": "Controls a live call.",
  "voice.stopAgentVoice": "Controls a live call.",
  "agent.respondToPrompt": "Answers a card meant for a person.",
  "agent.respondToApproval": "Answers a card meant for a person.",
  "agent.respondToMediaApproval": "Answers a card meant for a person.",
  "agent.respondToCreditsHold": "Answers a card meant for a person.",
  "agent.respondToBrowserSecret": "Answers a card meant for a person.",
  "agent.respondToBrowserTakeover": "Answers a card meant for a person.",
  "agent.setCreditsAskMuted": "Mutes credit cards.",
  "hostAdmin.setAgentAccess": "Changes who can use agents.",
  "mcpServers.setMcpAccess": "Changes MCP access.",
  "agentAdmin.updateAgentAdminSettings": "Changes agent permissions.",
};

/** Joined-server reads: the payload names a remote server. Kept out until remote access has its own gate. */
const JOINED_SERVER_ACTIONS: ReadonlySet<string> = new Set([
  "servers.getPresenceFor",
  "servers.listMembers",
  "servers.listInvites",
  "servers.listDirectThreads",
  "servers.readDirectConversation",
  "servers.readDirectConversationPage",
  "servers.previewInvite",
  // Local branch only says "unsupported"; these read a joined server.
  "providerAdmin.accounts",
  "providerAdmin.accountUsage",
  "providerAdmin.hostDefaultProvider",
  "providerAdmin.usageResets",
  "providerAdmin.providerUse",
  "channelFolders.browseChannelFolders",
  "agentFolders.browseAgentFolders",
]);

const PERSON_ONLY_WORDS =
  /ApiKey|Secret|Token|Password|SignIn|signIn|Login|login|CodeLogin|[Rr]eveal|[Cc]opy|Credential|[Cc]hoose|[Pp]ick|openExternal|openUrl|Window|Picture|[Dd]rag|setFrame|InputRegion|Interactive|XWayland|Environment|Codes?$|codes|[Cc]heckout|Portal|McpServer|ProviderEnvironment|OwnerTransfer|Identity|HostKey|takeControl|answerHttpSignIn/u;

const DESTRUCTIVE_PREFIX =
  /^(delete|remove|clear|reset|revoke|disconnect|uninstall|discard|logout|signOut|unpublish|wipe|freeze|rotate|restart|stop|lifecycle|deleteHistory)/u;

function words(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase();
}

function classify(id: string, group: string, key: string): { risk: AppActionRisk; reason: string } {
  if (READ_ACTIONS.has(id)) return { risk: "read", reason: "Reads state; changes nothing." };
  const groupReason = PERSON_ONLY_GROUPS[group];
  if (groupReason) return { risk: "person-only", reason: groupReason };
  if (JOINED_SERVER_ACTIONS.has(id)) return { risk: "person-only", reason: "Reaches a joined server." };
  const actionReason = PERSON_ONLY_ACTIONS[id] ?? PERSON_ONLY_WRITE_GROUPS[group];
  if (actionReason) return { risk: "person-only", reason: actionReason };
  if (PERSON_ONLY_WORDS.test(key))
    return { risk: "person-only", reason: "Secrets, sign-in, payments, or a native window or picker." };
  if (DESTRUCTIVE_PREFIX.test(key)) return { risk: "destructive", reason: "Removes, resets or stops something." };
  return { risk: "write", reason: "Changes state." };
}

function buildRegistry(): readonly AppAction[] {
  const actions: AppAction[] = [];
  const groups: Readonly<Record<string, Readonly<Record<string, IpcEndpoint>>>> = IPC_ENDPOINTS;
  for (const [group, endpoints] of Object.entries(groups)) {
    for (const [key, endpoint] of Object.entries(endpoints)) {
      if (endpoint.kind !== "request") continue;
      const id = `${group}.${key}`;
      const { risk, reason } = classify(id, group, key);
      const [payloadType, resultType] = APP_ACTION_SIGNATURES[endpoint.channel] ?? ["unknown", "unknown"];
      const scoped = "scope" in endpoint && endpoint.scope !== undefined;
      actions.push({
        id,
        group,
        key,
        channel: endpoint.channel,
        scoped,
        risk,
        reason,
        description: `${group}: ${words(key)}`,
        payloadType,
        resultType,
      });
    }
  }
  return actions;
}

export const APP_ACTIONS: readonly AppAction[] = buildRegistry();

const BY_ID: ReadonlyMap<string, AppAction> = new Map(
  APP_ACTIONS.flatMap((action) => [
    [action.id, action],
    [action.channel, action],
  ]),
);

export function findAppAction(idOrChannel: string): AppAction | undefined {
  return BY_ID.get(idOrChannel.trim());
}

/** The main process gives the agent tools this: it runs the real IPC handler logic in process. */
export interface AppActionInvoker {
  /** False when the handler needs a renderer window or sender check, so it cannot run here. */
  callable(channel: string): boolean;
  /** Runs the handler and returns its result as JSON text ("null" for no result). */
  invoke(channel: string, payload: unknown): Promise<string>;
}

/** Under the app data folder (~/.config/OpenBot on Linux). */
export const APP_ACTION_AUDIT_FILE = "app-actions-audit.jsonl";

export interface AppActionAudit {
  append(entry: AppActionAuditEntry): Promise<void>;
}

export interface AppActionAuditEntry {
  at: string;
  tool: "app_action_search" | "app_action_call";
  agentId: string;
  threadId: string;
  turnId: string;
  callId: string;
  actionId: string | null;
  risk: AppActionRisk | null;
  args: string;
  outcome:
    | "ok"
    | "refused"
    | "error"
    | "not-found"
    | "not-callable"
    | "invalid"
    | "approval-requested"
    | "approval-granted"
    | "approval-denied"
    | "approval-cancelled"
    | "approval-rule";
  detail?: string;
  durationMs?: number;
}

const SECRET_KEY = /pass(word)?|secret|token|api[-_]?key|key$|credential|auth|cookie|session|otp|code$/iu;
const ARGS_SUMMARY_LIMIT = 500;

export function summarizeArgs(value: unknown): string {
  let text: string;
  try {
    text =
      JSON.stringify(value ?? null, (key: string, item: unknown) => {
        if (key !== "" && SECRET_KEY.test(key)) return "[redacted]";
        return isString(item) ? redactText(item) : item;
      }) ?? "null";
  } catch {
    text = "[unserializable]";
  }
  return text.length > ARGS_SUMMARY_LIMIT ? `${text.slice(0, ARGS_SUMMARY_LIMIT)}…` : text;
}

export class JsonlAppActionAudit implements AppActionAudit {
  readonly #path: string;
  #ready: Promise<unknown> | null = null;
  constructor(path: string) {
    this.#path = path;
  }
  get path(): string {
    return this.#path;
  }
  async append(entry: AppActionAuditEntry): Promise<void> {
    this.#ready ??= mkdir(dirname(this.#path), { recursive: true });
    await this.#ready;
    await appendFile(this.#path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

export const appActionSearchToolSchema = z.strictObject({
  query: z.string().trim().max(200).optional(),
  group: z.string().trim().max(INPUT_LIMITS.identifier).optional(),
  risk: z.enum(APP_ACTION_RISKS).optional(),
  limit: z.number().int().min(1).max(1000).optional().describe("Default 50."),
});

export const appActionCallToolSchema = z.strictObject({
  action: z.string().trim().min(1).max(200).describe("An id from app_action_search."),
  payload: z.unknown().optional().describe("Of payloadType; for scoped, the inner payload."),
});

export const APP_ACTION_SEARCH_DESCRIPTION =
  "Search every OpenBot app action by words, group or risk (read, write, destructive, person-only). Gives ids, payload types, and run: now, owner-approval or no.";

export const APP_ACTION_CALL_DESCRIPTION =
  "Run one app action on this computer's Local server. Read runs now; write and destructive run only in a person's request after the owner approves a card; person-only is refused. Every call is logged. Prefer a dedicated tool.";

const RESULT_TEXT_LIMIT = 60_000;

function matches(action: AppAction, terms: readonly string[]): boolean {
  const haystack =
    `${action.id} ${action.channel} ${action.description} ${action.payloadType} ${action.resultType}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/**
 * The owner gate for write and destructive actions, as delete_agent has it. Without a gate
 * (tests, or a router without approvals) these actions are refused.
 */
export interface AppActionApprovalGate {
  /** A person's own message in their OpenBot chat or a thread they opened: not a routine, channel, teammate or remote turn. */
  requestedByPerson: boolean;
  /** Each person behind the turn can administer this server and has manage access to the agent (agent-access-store). */
  requestersAllowed: boolean;
  /** An owner-only card (attention.awaitToolApproval with ownerOnly: true). */
  approve(reason: string): Effect.Effect<ToolApprovalDecision, ToolOperationFailed>;
  /** The owner's standing rules (approval-rules.ts): the id of a rule that allows a write step, or null. */
  standing?: StandingApproval | undefined;
}

export interface AppActionToolOptions {
  invoker: AppActionInvoker | null;
  audit: AppActionAudit | null;
  redact(text: string): string;
  gate?: AppActionApprovalGate | null;
  now?: () => Date;
}

const APPROVAL_PAYLOAD_LIMIT = 300;

export function approvalReason(action: AppAction, args: string): string {
  const payload = args.length > APPROVAL_PAYLOAD_LIMIT ? `${args.slice(0, APPROVAL_PAYLOAD_LIMIT)}…` : args;
  return `Run the ${action.risk} app action ${action.id} (${action.description}) on this computer with payload ${payload}`;
}

function auditBase(params: DynamicToolCallParams, agentId: string, now: () => Date) {
  return {
    at: now().toISOString(),
    agentId,
    threadId: params.threadId,
    turnId: params.turnId,
    callId: params.callId,
  };
}

function writeAudit(audit: AppActionAudit | null, entry: AppActionAuditEntry): Effect.Effect<void> {
  if (!audit) return Effect.void;
  return Effect.tryPromise({ try: () => audit.append(entry), catch: (error) => error }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => logger.warn("The app action audit log write failed.", { error: String(error) })),
    ),
  );
}

function validJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function hasHandler(action: AppAction, invoker: AppActionInvoker | null): boolean {
  return invoker?.callable(action.channel) ?? false;
}

type RunMode = "now" | "owner-approval" | "no";

function runMode(action: AppAction, options: AppActionToolOptions): RunMode {
  if (action.risk === "person-only" || !hasHandler(action, options.invoker)) return "no";
  if (action.risk === "read") return "now";
  return options.gate ? "owner-approval" : "no";
}

export const handleAppActionTool = Effect.fn("AppActionTool.handle")(function* (
  params: DynamicToolCallParams,
  agentId: string,
  options: AppActionToolOptions,
) {
  const now = options.now ?? (() => new Date());
  const base = auditBase(params, agentId, now);

  if (params.tool === "app_action_search") {
    const parsed = appActionSearchToolSchema.safeParse(params.arguments ?? {});
    if (!parsed.success) {
      yield* writeAudit(options.audit, {
        ...base,
        tool: "app_action_search",
        actionId: null,
        risk: null,
        args: summarizeArgs(params.arguments),
        outcome: "invalid",
      });
      return openBotToolFailure(parsed.error.issues.map((issue) => issue.message).join(" "));
    }
    const { query, group, risk, limit = 50 } = parsed.data;
    const terms = (query ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
    const found = APP_ACTIONS.filter(
      (action) =>
        (group === undefined || action.group === group) &&
        (risk === undefined || action.risk === risk) &&
        matches(action, terms),
    );
    yield* writeAudit(options.audit, {
      ...base,
      tool: "app_action_search",
      actionId: null,
      risk: null,
      args: summarizeArgs(parsed.data),
      outcome: "ok",
      detail: `${found.length} matched`,
    });
    return openBotToolResult({
      total: APP_ACTIONS.length,
      matched: found.length,
      shown: Math.min(found.length, limit),
      actions: found.slice(0, limit).map((action) => ({
        id: action.id,
        description: action.description,
        risk: action.risk,
        run: runMode(action, options),
        payloadType: action.payloadType,
        resultType: action.resultType,
        ...(action.scoped ? { scoped: true } : {}),
      })),
      ...(found.length > limit ? { next: "Narrow the query or raise limit to see more." } : {}),
    });
  }

  const parsed = appActionCallToolSchema.safeParse(params.arguments ?? {});
  if (!parsed.success) {
    yield* writeAudit(options.audit, {
      ...base,
      tool: "app_action_call",
      actionId: null,
      risk: null,
      args: summarizeArgs(params.arguments),
      outcome: "invalid",
    });
    return openBotToolFailure(parsed.error.issues.map((issue) => issue.message).join(" "));
  }
  const { action: requested, payload } = parsed.data;
  const action = findAppAction(requested);
  const args = summarizeArgs(payload);
  if (!action) {
    yield* writeAudit(options.audit, {
      ...base,
      tool: "app_action_call",
      actionId: requested,
      risk: null,
      args,
      outcome: "not-found",
    });
    return openBotToolFailure(`No app action ${requested}. Find its id with app_action_search.`);
  }
  const audited = (outcome: AppActionAuditEntry["outcome"], detail?: string) =>
    writeAudit(options.audit, {
      ...base,
      tool: "app_action_call",
      actionId: action.id,
      risk: action.risk,
      args,
      outcome,
      ...(detail === undefined ? {} : { detail }),
    });
  if (action.risk === "person-only") {
    yield* audited("refused", action.reason);
    return openBotToolFailure(
      `${action.id} is person-only (${action.reason}) No tool can run it. Do not try it another way: tell the user to do it in the OpenBot app.`,
    );
  }
  const invoker = options.invoker;
  if (!invoker || !hasHandler(action, invoker)) {
    yield* audited("not-callable");
    return openBotToolFailure(
      `${action.id} is cataloged but cannot run from a tool: its handler needs an app window. Tell the user to open it in the app.`,
    );
  }
  if (action.risk !== "read") {
    const gate = options.gate;
    if (!gate) {
      yield* audited("refused", "No owner approval path.");
      return openBotToolFailure(
        `${action.id} is a ${action.risk} action and needs the owner's approval, which is not available here.`,
      );
    }
    if (!gate.requestedByPerson) {
      yield* audited("refused", "Not a person's own request (routine, channel, teammate or remote turn).");
      return openBotToolFailure(
        `${action.id} is a ${action.risk} action. Only a person's own message in your OpenBot chat can run it, not a routine, channel, teammate or remote request. Do not retry in this turn.`,
      );
    }
    if (!gate.requestersAllowed) {
      yield* audited("refused", "A requester lacks server admin or manage access to this agent.");
      return openBotToolFailure(
        `${action.id} needs a requester who can administer this server and manage this agent. Do not retry.`,
      );
    }
    const rule =
      gate.standing?.({ tool: "app_action_call", agentId: base.agentId, subject: action.id, risk: action.risk }) ??
      null;
    if (rule !== null) yield* audited("approval-rule", `Owner rule ${rule}`);
    else {
      yield* audited("approval-requested");
      const decision = yield* gate.approve(approvalReason(action, args));
      if (decision === "cancel") {
        yield* audited("approval-cancelled");
        return openBotToolResult({
          status: "cancelled",
          next: `Nobody answered the card, so ${action.id} did not run.`,
        });
      }
      if (decision !== "accept") {
        yield* audited("approval-denied");
        return openBotToolResult({
          status: "declined",
          next: `The owner selected Deny, so ${action.id} did not run. Do not run it another way, and do not ask again for this request.`,
        });
      }
      yield* audited("approval-granted");
    }
  }
  const wire = action.scoped ? { serverId: LOCAL_SERVER_ID, payload: payload ?? null } : payload;
  const started = Date.now();
  const outcome = yield* Effect.result(
    Effect.tryPromise({ try: () => invoker.invoke(action.channel, wire), catch: (error) => error }),
  );
  const durationMs = Date.now() - started;
  if (Result.isFailure(outcome)) {
    const cause = outcome.failure;
    const message = options.redact(cause instanceof Error ? cause.message : String(cause));
    yield* writeAudit(options.audit, {
      ...base,
      tool: "app_action_call",
      actionId: action.id,
      risk: action.risk,
      args,
      outcome: "error",
      detail: message.slice(0, 300),
      durationMs,
    });
    return openBotToolFailure(`${action.id} failed: ${message}`);
  }
  yield* writeAudit(options.audit, {
    ...base,
    tool: "app_action_call",
    actionId: action.id,
    risk: action.risk,
    args,
    outcome: "ok",
    durationMs,
  });
  const text = options.redact(outcome.success);
  if (text.length > RESULT_TEXT_LIMIT)
    return openBotToolResult({
      action: action.id,
      resultType: action.resultType,
      truncated: true,
      resultJsonPrefix: text.slice(0, RESULT_TEXT_LIMIT),
      next: "The result was cut. Ask for a smaller page or a narrower action.",
    });
  const result = validJson(text) ? text : JSON.stringify(text);
  return {
    success: true,
    contentItems: [
      {
        type: "inputText",
        text: `{"action":${JSON.stringify(action.id)},"resultType":${JSON.stringify(action.resultType)},"result":${result}}`,
      },
    ],
  } satisfies OpenBotToolResponse;
});

export const APP_ACTION_TOOL_NAMES: ReadonlySet<string> = new Set(["app_action_search", "app_action_call"]);
