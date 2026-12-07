/**
 * Compact plain-text formatters for read-only MCP tool outputs sent to thread agents.
 * Outside clients (`t3` CLI, peer forwarding) bypass this and keep JSON + `structuredContent`.
 */

type UnknownRecord = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const oneLine = (value: string): string => value.replaceAll(/\s+/g, " ").trim();

const formatModelSelection = (value: unknown): string | undefined => {
  if (!isRecord(value)) return undefined;
  const instanceId = asString(value.instanceId);
  const model = asString(value.model);
  if (!instanceId && !model) return undefined;
  return instanceId && model ? `${instanceId}/${model}` : (model ?? instanceId);
};

const formatProjectSummaryLine = (project: UnknownRecord): string => {
  const id = asString(project.id) ?? "?";
  const title = oneLine(asString(project.title) ?? "(untitled)");
  const workspaceRoot = asString(project.workspaceRoot) ?? "";
  const parts: Array<string> = [`- ${id} | ${title} | ${workspaceRoot}`];
  if (asString(project.archivedAt)) parts.push("archived");
  if (asString(project.pinnedAt)) parts.push("pinned");
  const model = formatModelSelection(project.defaultModelSelection);
  if (model) parts.push(`defaultModel=${model}`);
  const envMode = asString(project.defaultThreadEnvMode);
  if (envMode) parts.push(`envMode=${envMode}`);
  const folders = asArray(project.trackedFolders);
  if (folders.length > 0) parts.push(`folders=${folders.length}`);
  const scripts = asArray(project.scripts);
  if (scripts.length > 0) parts.push(`scripts=${scripts.length}`);
  return parts.join(" | ");
};

const formatProjectList = (data: UnknownRecord): string | undefined => {
  if (!Array.isArray(data.projects)) return undefined;
  const projects = data.projects.filter(isRecord);
  const nextCursor = asNumber(data.nextCursor);
  const headerMeta = [
    String(projects.length),
    ...(nextCursor === undefined ? [] : [`nextCursor=${nextCursor}`]),
  ].join(", ");
  if (projects.length === 0) return `Projects (${headerMeta})`;
  return [`Projects (${headerMeta}):`, ...projects.map(formatProjectSummaryLine)].join("\n");
};

const formatProjectRead = (project: UnknownRecord): string | undefined => {
  const id = asString(project.id);
  const title = asString(project.title);
  const workspaceRoot = asString(project.workspaceRoot);
  if (!id || !title || !workspaceRoot) return undefined;
  const lines: Array<string> = [
    `Project: ${oneLine(title)} (${id})`,
    `workspaceRoot: ${workspaceRoot}`,
  ];
  if (isRecord(project.repositoryIdentity)) {
    const repo =
      asString(project.repositoryIdentity.displayName) ??
      asString(project.repositoryIdentity.canonicalKey);
    if (repo) lines.push(`repository: ${repo}`);
  }
  const model = formatModelSelection(project.defaultModelSelection);
  if (model) lines.push(`defaultModel: ${model}`);
  const envMode = asString(project.defaultThreadEnvMode);
  if (envMode) lines.push(`defaultThreadEnvMode: ${envMode}`);
  if (project.autoPull === true) lines.push("autoPull: true");
  if (asString(project.pinnedAt)) lines.push(`pinnedAt: ${asString(project.pinnedAt)}`);
  if (asString(project.archivedAt)) lines.push(`archivedAt: ${asString(project.archivedAt)}`);
  const updatedAt = asString(project.updatedAt);
  if (updatedAt) lines.push(`updatedAt: ${updatedAt}`);
  const folders = asArray(project.trackedFolders).filter(isRecord);
  if (folders.length > 0) {
    lines.push("trackedFolders:");
    for (const folder of folders) {
      const name = asString(folder.name) ?? "folder";
      const folderPath = asString(folder.path) ?? "";
      const gitTag = folder.isGitRepository === true ? " (git)" : "";
      lines.push(`  - ${oneLine(name)}: ${folderPath}${gitTag}`);
    }
  }
  const scripts = asArray(project.scripts).filter(isRecord);
  if (scripts.length > 0) {
    lines.push("scripts:");
    for (const script of scripts) {
      const name = oneLine(asString(script.name) ?? "script");
      const scriptId = asString(script.id);
      const command = typeof script.command === "string" ? script.command : "";
      const flags = [
        ...(script.runOnWorktreeCreate === true ? ["runOnWorktreeCreate"] : []),
        ...(script.terminal === true ? ["terminal"] : []),
      ];
      const suffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
      if (command.includes("\n")) {
        lines.push(`  - ${name}${scriptId ? ` (${scriptId})` : ""}${suffix}:`);
        for (const cmdLine of command.split("\n")) {
          lines.push(`      ${cmdLine}`);
        }
      } else {
        lines.push(`  - ${name}${scriptId ? ` (${scriptId})` : ""}: ${command}${suffix}`);
      }
    }
  }
  return lines.join("\n");
};

const formatThreadList = (data: UnknownRecord): string | undefined => {
  if (!Array.isArray(data.threads)) return undefined;
  const threads = data.threads.filter(isRecord);
  const total = asNumber(data.total) ?? threads.length;
  const meta: Array<string> = [`showing ${threads.length} of ${total}`];
  const projectId = asString(data.projectId);
  if (projectId) meta.push(`projectId=${projectId}`);
  const currentThreadId = asString(data.currentThreadId);
  if (currentThreadId) meta.push(`currentThreadId=${currentThreadId}`);
  const nextCursor = asNumber(data.nextCursor);
  if (nextCursor !== undefined) meta.push(`nextCursor=${nextCursor}`);
  if (threads.length === 0) return `Threads (${meta.join(", ")})`;

  const lines = [`Threads (${meta.join(", ")}):`];
  for (const thread of threads) {
    const id = asString(thread.threadId) ?? "?";
    const title = oneLine(asString(thread.title) ?? "(untitled)");
    const status = asString(thread.status) ?? "idle";
    const provider = asString(thread.providerInstanceId);
    const model = asString(thread.model);
    const modelLabel = provider && model ? `${provider}/${model}` : (model ?? provider);
    const parts: Array<string> = [`- ${id}`, title, status];
    if (modelLabel) parts.push(modelLabel);
    const threadProjectId = asString(thread.projectId);
    if (threadProjectId && threadProjectId !== projectId) parts.push(`project=${threadProjectId}`);
    const updatedAt = asString(thread.updatedAt);
    if (updatedAt) parts.push(`updated=${updatedAt}`);
    const link = asString(thread.link);
    if (link) parts.push(`link=${link}`);
    const runtimeMode = asString(thread.runtimeMode);
    const interactionMode = asString(thread.interactionMode);
    if (
      runtimeMode &&
      interactionMode &&
      (runtimeMode !== "full-access" || interactionMode !== "default")
    ) {
      parts.push(`mode=${runtimeMode}/${interactionMode}`);
    }
    if (thread.settled === true) parts.push("settled");
    if (thread.snoozed === true) {
      const until = asString(thread.snoozedUntil);
      parts.push(until ? `snoozed(until=${until})` : "snoozed");
    }
    if (thread.pinned === true) parts.push("pinned");
    if (thread.blockedOnThreadWait === true) parts.push("blockedOnThreadWait");
    const parentThreadId = asString(thread.parentThreadId);
    if (parentThreadId) {
      const rel = asString(thread.relationshipToParent);
      parts.push(rel ? `parent=${parentThreadId}(${rel})` : `parent=${parentThreadId}`);
    }
    const pendingBg = asArray(thread.pendingBackgroundTasks);
    if (pendingBg.length > 0) parts.push(`bgTasks=${pendingBg.length}`);
    const openPrs = asNumber(thread.openPullRequestCount);
    const prCount = asNumber(thread.pullRequestCount);
    if (prCount !== undefined && prCount > 0) {
      parts.push(openPrs !== undefined ? `prs=${openPrs}/${prCount}` : `prs=${prCount}`);
    } else if (isRecord(thread.linkedPullRequest) && asString(thread.linkedPullRequest.url)) {
      parts.push(`pr=${asString(thread.linkedPullRequest.url)}`);
    }
    lines.push(parts.join(" | "));
  }
  return lines.join("\n");
};

const formatThreadSearch = (data: UnknownRecord): string | undefined => {
  if (!Array.isArray(data.matches)) return undefined;
  const matches = data.matches.filter(isRecord);
  const currentThreadId = asString(data.currentThreadId);
  const headerMeta = [
    String(matches.length),
    ...(currentThreadId ? [`currentThreadId=${currentThreadId}`] : []),
  ].join(", ");
  if (matches.length === 0) return `Thread search matches (${headerMeta})`;

  const lines = [`Thread search matches (${headerMeta}):`];
  for (const match of matches) {
    const id = asString(match.threadId) ?? "?";
    const title = oneLine(asString(match.title) ?? "(untitled)");
    const parts = [`- ${id}`, title];
    const projectId = asString(match.projectId);
    if (projectId) parts.push(`project=${projectId}`);
    const source = asString(match.source);
    if (source) parts.push(`source=${source}`);
    const link = asString(match.link);
    if (link) parts.push(`link=${link}`);
    const at = asString(match.messageCreatedAt);
    if (at) parts.push(`at=${at}`);
    lines.push(parts.join(" | "));
    const snippet = asString(match.snippet);
    if (snippet) lines.push(`  ${oneLine(snippet)}`);
  }
  return lines.join("\n");
};

const formatEnvironmentRead = (data: UnknownRecord): string | undefined => {
  const environmentId = asString(data.environmentId);
  const label = asString(data.label);
  const serverVersion = asString(data.serverVersion);
  if (!environmentId || !label || !serverVersion) return undefined;
  const platformParts: Array<string> = [];
  if (isRecord(data.platform)) {
    const os = asString(data.platform.os);
    const arch = asString(data.platform.arch);
    const machine = asString(data.platform.machine);
    if (os) platformParts.push(os);
    if (arch) platformParts.push(arch);
    if (machine) platformParts.push(machine);
  }
  const lines: Array<string> = [
    `Environment: ${oneLine(label)} (${environmentId})`,
    `serverVersion: ${serverVersion}${platformParts.length > 0 ? ` | platform: ${platformParts.join("/")}` : ""}`,
  ];
  if (isRecord(data.preferences)) {
    const prefs = data.preferences;
    const prefParts: Array<string> = [];
    const envMode = asString(prefs.defaultThreadEnvMode);
    if (envMode) prefParts.push(`defaultThreadEnvMode=${envMode}`);
    const startOrigin = asBoolean(prefs.newWorktreesStartFromOrigin);
    if (startOrigin !== undefined) prefParts.push(`newWorktreesStartFromOrigin=${startOrigin}`);
    if (isRecord(prefs.backgroundActivity) && asString(prefs.backgroundActivity.profile)) {
      prefParts.push(`backgroundActivity=${asString(prefs.backgroundActivity.profile)}`);
    }
    if (
      isRecord(prefs.sourceControlWritingStyle) &&
      asString(prefs.sourceControlWritingStyle.mode)
    ) {
      prefParts.push(`writingStyle=${asString(prefs.sourceControlWritingStyle.mode)}`);
    }
    if (prefParts.length > 0) lines.push(`preferences: ${prefParts.join(", ")}`);
  }
  if (isRecord(data.machine)) {
    const m = data.machine;
    const machineParts: Array<string> = [];
    if (isRecord(m.pressure)) {
      const p = m.pressure;
      machineParts.push(
        `pressure(cpu=${asString(p.cpu) ?? "?"}, mem=${asString(p.memory) ?? "?"}, io=${asString(p.io) ?? "?"}, disk=${asString(p.disk) ?? "?"})`,
      );
    }
    const cpuCount = asNumber(m.cpuCount);
    const cpuUsed = asNumber(m.cpuUsedPercent);
    if (cpuCount !== undefined) {
      machineParts.push(
        cpuUsed !== undefined ? `cpu=${cpuCount} (${cpuUsed}% used)` : `cpu=${cpuCount}`,
      );
    }
    const memAvail = asNumber(m.memoryAvailableGb);
    const memTotal = asNumber(m.memoryTotalGb);
    if (memAvail !== undefined && memTotal !== undefined) {
      machineParts.push(`mem=${memAvail}/${memTotal} GB free`);
    }
    const diskFree = asNumber(m.diskFreeGb);
    if (diskFree !== undefined) machineParts.push(`diskFree=${diskFree} GB`);
    if (machineParts.length > 0) lines.push(`machine: ${machineParts.join(" | ")}`);
  }
  return lines.join("\n");
};

const formatWorkspaceList = (data: UnknownRecord): string | undefined => {
  if (!Array.isArray(data.workspaces)) return undefined;
  const workspaces = data.workspaces.filter(isRecord);
  const errors = asArray(data.errors).filter((entry): entry is string => typeof entry === "string");
  const lines: Array<string> = [];
  if (isRecord(data.activeWorkspace)) {
    const name = asString(data.activeWorkspace.name);
    const activePath = asString(data.activeWorkspace.path);
    if (name && activePath) lines.push(`Active workspace: ${name} (${activePath})`);
  } else if (isRecord(data.governingWorkspace)) {
    const name = asString(data.governingWorkspace.name);
    const govPath = asString(data.governingWorkspace.path);
    if (name && govPath) lines.push(`Governing workspace (auto-loaded): ${name} (${govPath})`);
  }
  if (workspaces.length === 0) {
    lines.push("Workspaces (0)");
  } else {
    lines.push(`Workspaces (${workspaces.length}):`);
    for (const workspace of workspaces) {
      const name = asString(workspace.name) ?? "?";
      const description = oneLine(asString(workspace.description) ?? "");
      const workspacePath = asString(workspace.path) ?? "";
      lines.push(
        description
          ? `- ${name}: ${description} (${workspacePath})`
          : `- ${name} (${workspacePath})`,
      );
    }
  }
  if (errors.length > 0) {
    lines.push(`Errors (${errors.length}):`);
    for (const error of errors) lines.push(`- ${oneLine(error)}`);
  }
  return lines.join("\n");
};

const formatSecretMapKeys = (value: unknown): string | undefined => {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length === 0) return undefined;
  return entries
    .map(([key, entryValue]) =>
      isRecord(entryValue) && entryValue.stored === true
        ? `${key}={stored}`
        : `${key}=${String(entryValue)}`,
    )
    .join(", ");
};

const formatMcpServersRead = (data: UnknownRecord): string | undefined => {
  if (!isRecord(data.servers)) return undefined;
  const entries = Object.entries(data.servers);
  if (entries.length === 0) return "MCP servers (0)";
  const lines = [`MCP servers (${entries.length}):`];
  for (const [name, rawConfig] of entries) {
    if (!isRecord(rawConfig)) continue;
    const disabled = rawConfig.enabled === false ? " (disabled)" : "";
    const parts: Array<string> = [];
    const command = asString(rawConfig.command);
    const args = asArray(rawConfig.args).filter((arg): arg is string => typeof arg === "string");
    if (command) parts.push(args.length > 0 ? `${command} ${args.join(" ")}` : command);
    const url = asString(rawConfig.url);
    if (url) parts.push(url);
    const env = formatSecretMapKeys(rawConfig.env);
    if (env) parts.push(`env: ${env}`);
    const headers = formatSecretMapKeys(rawConfig.headers);
    if (headers) parts.push(`headers: ${headers}`);
    if (isRecord(rawConfig.oauth) && asString(rawConfig.oauth.clientId)) {
      parts.push(`oauth: clientId=${asString(rawConfig.oauth.clientId)}`);
    }
    lines.push(`- ${name}${disabled}${parts.length > 0 ? ` | ${parts.join(" | ")}` : ""}`);
  }
  return lines.join("\n");
};

const formatSchedule = (schedule: unknown): string => {
  if (!isRecord(schedule)) return "?";
  const type = asString(schedule.type);
  switch (type) {
    case "interval": {
      const everyMs = asNumber(schedule.everyMs);
      if (everyMs === undefined) return "interval";
      if (everyMs % 3_600_000 === 0) return `every ${everyMs / 3_600_000}h`;
      if (everyMs % 60_000 === 0) return `every ${everyMs / 60_000}m`;
      return `every ${everyMs}ms`;
    }
    case "fixed_time": {
      const timeOfDay = asString(schedule.timeOfDay) ?? "?";
      const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
      const weekdays = asArray(schedule.weekdays)
        .filter((day): day is number => typeof day === "number" && day >= 0 && day <= 6)
        .map((day) => weekdayNames[day] ?? String(day));
      return weekdays.length > 0 ? `${timeOfDay} (${weekdays.join(",")})` : `daily ${timeOfDay}`;
    }
    case "once":
      return `once at ${asString(schedule.runAt) ?? "?"}`;
    case "webhook":
      return "webhook";
    default:
      return type ?? "?";
  }
};

const formatScheduledTaskList = (data: UnknownRecord): string | undefined => {
  if (!Array.isArray(data.tasks)) return undefined;
  const tasks = data.tasks.filter(isRecord);
  if (tasks.length === 0) return "Scheduled tasks (0)";
  const lines = [`Scheduled tasks (${tasks.length}):`];
  for (const task of tasks) {
    const id = asString(task.scheduledTaskId) ?? "?";
    const title = oneLine(asString(task.title) ?? "(untitled)");
    const state = task.enabled === false ? "paused" : "enabled";
    const parts: Array<string> = [`- ${id}`, title, state];
    const projectId = asString(task.projectId);
    if (projectId) parts.push(`project=${projectId}`);
    const boundThreadId = asString(task.boundThreadId);
    if (boundThreadId) parts.push(`thread=${boundThreadId}`);
    if (task.freshSession === true) parts.push("freshSession");
    parts.push(`schedule=${formatSchedule(task.schedule)}`);
    const lastRunStatus = asString(task.lastRunStatus);
    if (lastRunStatus && lastRunStatus !== "never") parts.push(`last=${lastRunStatus}`);
    const nextRunAt = asString(task.nextRunAt);
    if (nextRunAt) parts.push(`next=${nextRunAt}`);
    const webhookSig = asString(task.webhookSignature);
    if (webhookSig) parts.push(`webhookSignature=${webhookSig}`);
    const blocked = asString(task.blockedByPolicy);
    if (blocked) parts.push(`blocked=${oneLine(blocked)}`);
    lines.push(parts.join(" | "));
    const prompt = asString(task.prompt);
    if (prompt) lines.push(`  prompt: ${oneLine(prompt)}`);
  }
  return lines.join("\n");
};

const formatWorktreeList = (data: UnknownRecord): string | undefined => {
  if (!Array.isArray(data.refs)) return undefined;
  const refs = data.refs.filter(isRecord);
  const totalCount = asNumber(data.totalCount) ?? refs.length;
  const meta: Array<string> = [`showing ${refs.length} of ${totalCount}`];
  if (data.isRepo === false) meta.push("not a git repo");
  if (data.hasPrimaryRemote === false && data.isRepo === true) meta.push("no remote");
  const nextCursor = asNumber(data.nextCursor);
  if (nextCursor !== undefined) meta.push(`nextCursor=${nextCursor}`);
  if (refs.length === 0) return `Worktrees & refs (${meta.join(", ")})`;

  const lines = [`Worktrees & refs (${meta.join(", ")}):`];
  for (const ref of refs) {
    const name = asString(ref.name) ?? "?";
    const flags: Array<string> = [];
    if (ref.current === true) flags.push("current");
    if (ref.isDefault === true) flags.push("default");
    if (ref.isRemote === true) flags.push("remote");
    const parts: Array<string> = [`- ${name}${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}`];
    const worktreePath = asString(ref.worktreePath);
    if (worktreePath) parts.push(`worktreePath=${worktreePath}`);
    const upstreamRef = asString(ref.upstreamRef);
    if (upstreamRef) parts.push(`upstream=${upstreamRef}`);
    lines.push(parts.join(" | "));
  }
  return lines.join("\n");
};

const formatEnvironmentLinks = (data: UnknownRecord): string | undefined => {
  if (!Array.isArray(data.links)) return undefined;
  const links = data.links.filter(isRecord);
  const lines: Array<string> = [];
  const environmentId = asString(data.environmentId);
  if (environmentId) lines.push(`Environment: ${environmentId}`);
  if (links.length === 0) {
    lines.push("Linked environments (0)");
  } else {
    lines.push(`Linked environments (${links.length}):`);
    for (const link of links) {
      const id = asString(link.environmentId) ?? "?";
      const label = oneLine(asString(link.label) ?? id);
      const status = asString(link.status) ?? "?";
      const access = asString(link.access) ?? "?";
      const parts = [`- ${id}`, label, status, `access=${access}`];
      const expiresAt = asString(link.expiresAt);
      if (expiresAt) parts.push(`expiresAt=${expiresAt}`);
      const lastError = asString(link.lastError);
      if (lastError) parts.push(`error=${oneLine(lastError)}`);
      lines.push(parts.join(" | "));
    }
  }
  const notListed = asString(data.notListed);
  if (notListed) lines.push(`Note: ${notListed}`);
  return lines.join("\n");
};

const formatCapabilityOptions = (options: unknown): string | undefined => {
  const list = asArray(options).filter(isRecord);
  if (list.length === 0) return undefined;
  return list
    .map((option) => {
      const id = asString(option.id) ?? "?";
      const values = asArray(option.values)
        .map((v) => String(v))
        .join("|");
      const def = option.default !== undefined ? ` (default=${String(option.default)})` : "";
      return `${id}=${values}${def}`;
    })
    .join(", ");
};

const formatOrchestratorCapabilities = (data: UnknownRecord): string | undefined => {
  if (!Array.isArray(data.providers)) return undefined;
  const providers = data.providers.filter(isRecord);
  const lines: Array<string> = ["Orchestrator capabilities:"];
  const currentParts: Array<string> = [];
  const parentThreadId = asString(data.parentThreadId);
  if (parentThreadId) currentParts.push(`thread=${parentThreadId}`);
  const inheritedProvider = asString(data.inheritedProviderInstanceId);
  const inheritedModel = asString(data.inheritedModel);
  if (inheritedProvider && inheritedModel) {
    currentParts.push(`inherited=${inheritedProvider}/${inheritedModel}`);
  } else if (inheritedProvider) {
    currentParts.push(`inheritedProvider=${inheritedProvider}`);
  }
  const inheritedOptions = asArray(data.inheritedOptions).filter(isRecord);
  if (inheritedOptions.length > 0) {
    currentParts.push(
      `inheritedOptions=${inheritedOptions.map((o) => `${String(o.id)}=${String(o.value)}`).join(",")}`,
    );
  }
  const runtimeMode = asString(data.runtimeMode);
  const interactionMode = asString(data.interactionMode);
  if (runtimeMode && interactionMode) currentParts.push(`modes=${runtimeMode}/${interactionMode}`);
  if (currentParts.length > 0) lines.push(`current: ${currentParts.join(" | ")}`);

  lines.push(`Providers (${providers.length}):`);
  for (const provider of providers) {
    const id = asString(provider.providerInstanceId) ?? "?";
    const driver = asString(provider.driverKind) ?? "?";
    const displayName = asString(provider.displayName);
    const headerParts = [
      `- ${id} (driver=${driver}${displayName && displayName !== id ? `, ${oneLine(displayName)}` : ""})`,
    ];
    const runtimeModes = asArray(provider.runtimeModes).filter(
      (m): m is string => typeof m === "string",
    );
    if (runtimeModes.length > 0) headerParts.push(`runtimeModes=${runtimeModes.join(",")}`);
    const constraints = asArray(provider.constraints).filter(
      (c): c is string => typeof c === "string",
    );
    if (constraints.length > 0) headerParts.push(`constraints=${constraints.join("; ")}`);
    lines.push(headerParts.join(" | "));
    const models = asArray(provider.models).filter(isRecord);
    for (const model of models) {
      const slug = asString(model.id) ?? "?";
      const label = asString(model.label);
      const fav = model.favorite === true ? " *" : "";
      const opts = formatCapabilityOptions(model.options);
      const labelPart = label && label !== slug ? ` (${oneLine(label)})` : "";
      const optsPart = opts ? ` [${opts}]` : "";
      lines.push(`  - ${slug}${labelPart}${fav}${optsPart}`);
    }
    const omitted = asNumber(provider.omittedModels);
    if (omitted !== undefined && omitted > 0) {
      lines.push(`  (+${omitted} more models; pass search to find)`);
    }
  }
  return lines.join("\n");
};

const AGENT_TOOL_FORMATTERS: Readonly<Record<string, (data: UnknownRecord) => string | undefined>> =
  {
    t3_project_list: formatProjectList,
    t3_project_read: formatProjectRead,
    t3_thread_list: formatThreadList,
    t3_thread_search: formatThreadSearch,
    t3_environment_read: formatEnvironmentRead,
    workspace_list: formatWorkspaceList,
    t3_mcp_servers_read: formatMcpServersRead,
    list_scheduled_tasks: formatScheduledTaskList,
    t3_worktree_list: formatWorktreeList,
    t3_environment_links: formatEnvironmentLinks,
    orchestrator_capabilities: formatOrchestratorCapabilities,
  };

const AGENT_FORMATTED_MCP_TOOLS: ReadonlySet<string> = new Set(Object.keys(AGENT_TOOL_FORMATTERS));

export function isAgentFormattedTool(toolName: string): boolean {
  return AGENT_FORMATTED_MCP_TOOLS.has(toolName);
}

export function formatAgentToolOutput(
  toolName: string,
  structuredContent: unknown,
): string | undefined {
  const formatter = AGENT_TOOL_FORMATTERS[toolName];
  if (formatter === undefined || !isRecord(structuredContent)) return undefined;
  return formatter(structuredContent);
}
