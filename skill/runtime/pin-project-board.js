;(() => {
  const VERSION = 2;
  const PROTOCOL = 1;
  const SECTION_HEADING = "Pinned";
  const DEBOUNCE_MS = 250;
  const REGISTRY_CACHE_MS = 5_000;
  const METADATA_PREFIX = "codex_plus_";
  const OFFICIAL_METADATA_PREFIXES = ["manager", "github", "heartbeat"];

  const old = globalThis.__codexPlusPinProjectBoard;
  old?.dispose?.();
  // No background RPC or delivery on the host-managed read-only page.
  if (globalThis.location?.protocol === "app:") return;

  let disposed = false;
  let refreshTimer = null;
  let refreshPending = false;
  let refreshPromise = null;
  let observer = null;
  let generation = 0;
  let appServerRequestSequence = 0;
  let appServerMessageListener = null;
  const appServerPending = new Map();
  const projectStates = new Map();
  let registryCache = {
    at: 0,
    projects: [],
    invalid: [],
    error: null,
  };
  let officialMetadataCache = {
    at: 0,
    value: null,
    error: "",
  };
  let lastError = "";
  let lastRefreshAt = 0;

  function normalizePath(value) {
    return typeof value === "string"
      ? value.trim().replace(/\\/g, "/").replace(/\/+$/u, "")
      : "";
  }

  function normalizeThreadID(value) {
    const match =
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu
        .exec(typeof value === "string" ? value.trim() : "");
    return match?.[1].toLowerCase() ?? "";
  }

  function normalizeRepository(value) {
    const text = typeof value === "string" ? value.trim() : "";
    const match =
      /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u
        .exec(text);
    if (match && !["." , ".."].includes(match[2])) {
      return `${match[1]}/${match[2]}`;
    }
    const plain = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/u.exec(text);
    return plain && !["." , ".."].includes(plain[2])
      ? `${plain[1]}/${plain[2]}`
      : "";
  }

  function metadataValue(metadata, name) {
    const aliases = {
      managerBindingSource: ["managerBindingSource", "codex_plus_manager_binding_source"],
      githubProject: ["githubProject", "codex_plus_github_project"],
      projectIssue: ["projectIssue", "codex_plus_project_issue"],
      githubProjectOwner: ["githubProjectOwner", "codex_plus_github_project_owner"],
      heartbeatAutomationID: ["heartbeatAutomationID", "automationId", "codex_plus_heartbeat_automation_id"],
      heartbeatRrule: ["heartbeatRrule", "rrule", "codex_plus_heartbeat_rrule"],
    };
    for (const key of aliases[name] ?? [name, `codex_plus_${name}`]) {
      const value = metadata?.[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  }

  function officialMetadataValue(metadata, name) {
    const value = metadata?.[name];
    return typeof value === "string" ? value.trim() : "";
  }

  function parseOfficialMetadata(value) {
    const data = value && typeof value === "object" ? value : value?.result;
    const metadata = data?.metadata ?? data?.project?.metadata ?? data;
    if (!metadata || typeof metadata !== "object") return null;
    const managerThreadID = normalizeThreadID(
      officialMetadataValue(metadata, "managerThreadId")
    );
    const repository = normalizeRepository(
      officialMetadataValue(metadata, "repository") ||
      officialMetadataValue(metadata, "githubRepository") ||
      officialMetadataValue(metadata, "ownerRepo")
    );
    return managerThreadID && repository ? metadata : null;
  }

  function projectRoots(project) {
    return (project?.roots ?? [])
      .map(root => typeof root === "string" ? root : root?.path)
      .map(normalizePath)
      .filter(Boolean);
  }

  function parseGitHubProject(value) {
    if (value === "") {
      return {reference: null, absenceConfirmed: true, error: ""};
    }
    const match = /^([A-Za-z0-9-]+)#([1-9][0-9]*)$/u.exec(value);
    if (!match) {
      return {
        reference: null,
        absenceConfirmed: false,
        error: "github_project_invalid",
      };
    }
    return {
      reference: {owner: match[1], number: Number(match[2])},
      absenceConfirmed: false,
      error: "",
    };
  }

  function parseIssueURL(value) {
    if (!value) return {reference: null, error: ""};
    const match =
      /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)$/u
        .exec(value);
    if (!match || [".", ".."].includes(match[2])) {
      return {reference: null, error: "project_issue_invalid"};
    }
    return {
      reference: {
        url: match[0],
        repositoryPath: `${match[1]}/${match[2]}`,
        issueNumber: Number(match[3]),
      },
      error: "",
    };
  }

  function normalizeManualHold(value) {
    return value === "true" || value === "false" || value === "unknown"
      ? value
      : "unknown";
  }

  function projectRegistryRecord(project) {
    const metadata = project?.metadata ?? {};
    const keys = Object.keys(metadata)
      .filter(key =>
        key.startsWith(METADATA_PREFIX) ||
        OFFICIAL_METADATA_PREFIXES.some(prefix => key.startsWith(prefix))
      );
    if (keys.length === 0) return null;

    const missing = [];
    const supervisorThreadID = normalizeThreadID(
      metadataValue(metadata, "managerThreadId") ||
      metadataValue(metadata, "codex_plus_supervisor_thread_id")
    );
    const bindingSource = metadataValue(metadata, "managerBindingSource");
    const registrySource = metadataValue(metadata, "registry_source");
    const registryIssue = parseIssueURL(registrySource);
    const repository = normalizeRepository(
      metadataValue(metadata, "repository") ||
      metadataValue(metadata, "codex_plus_repository")
    );
    const githubProjectRaw = metadataValue(metadata, "githubProject") ||
      metadataValue(metadata, "codex_plus_github_project");
    const githubProject = parseGitHubProject(githubProjectRaw);
    const githubProjectOwner = metadataValue(
      metadata,
      "githubProjectOwner"
    );
    const heartbeatMetadata = metadata.heartbeat ?? metadata.codex_plus_heartbeat ?? {};
    const heartbeatAutomationID = typeof heartbeatMetadata === "string"
      ? heartbeatMetadata
      : metadataValue(heartbeatMetadata, "automationId") ||
        metadataValue(heartbeatMetadata, "id") ||
        metadataValue(metadata, "heartbeat.automationId") ||
        metadataValue(metadata, "heartbeatAutomationID");
    const heartbeatRrule = typeof heartbeatMetadata === "string"
      ? ""
      : metadataValue(heartbeatMetadata, "rrule") ||
        metadataValue(metadata, "heartbeat.rrule") ||
        metadataValue(metadata, "heartbeatRrule");
    const projectIssueRaw = metadataValue(
      metadata,
      "projectIssue"
    );
    const projectIssue = parseIssueURL(projectIssueRaw);
    const manualHold = normalizeManualHold(
      metadataValue(metadata, "manual_hold")
    );
    const manualHoldReason = metadataValue(
      metadata,
      "manual_hold_reason"
    );
    const manualHoldAt = metadataValue(
      metadata,
      "manual_hold_at"
    );
    const manualHoldActor = metadataValue(
      metadata,
      "manual_hold_actor"
    );

    if (!supervisorThreadID) missing.push("managerThreadId");
    const explicitBinding = bindingSource === "explicit_request";
    const registrySourceBinding = Boolean(
      registryIssue.reference &&
      registryIssue.reference.repositoryPath === repository
    );
    if (!explicitBinding && !registrySourceBinding) {
      missing.push("managerBindingSource_or_unique_registry_source");
    }
    if (!repository) missing.push("repository");
    if (githubProject.error) missing.push("githubProject");
    if (
      !githubProject.reference &&
      !/^[A-Za-z0-9-]+$/u.test(githubProjectOwner)
    ) {
      missing.push("githubProjectOwner");
    }
    if (
      !heartbeatAutomationID &&
      !heartbeatRrule
    ) {
      missing.push("heartbeat.automationId_or_rrule");
    }
    if (
      heartbeatAutomationID &&
      !/^[A-Za-z0-9._-]+$/u.test(heartbeatAutomationID)
    ) {
      missing.push("heartbeat.automationId");
    }
    if (heartbeatRrule && !/^FREQ=/u.test(heartbeatRrule)) {
      missing.push("heartbeat.rrule");
    }
    if (projectIssue.error) missing.push("projectIssue");
    if (
      projectIssue.reference &&
      projectIssue.reference.repositoryPath !== repository
    ) {
      missing.push("projectIssue");
    }
    if (!registrySource) missing.push("registry_source");
    if (
      registrySource &&
      !projectIssue.reference &&
      !registrySourceBinding
    ) {
      missing.push("registry_source");
    }
    if (
      manualHold === "true" &&
      (!manualHoldReason ||
        !manualHoldAt ||
        Number.isNaN(Date.parse(manualHoldAt)) ||
        !manualHoldActor)
    ) {
      missing.push("manual_hold_metadata");
    }

    const unique = [...new Set(missing)];
    if (unique.length) {
      return {
        projectGroupID: project.id,
        error: "registry_incomplete",
        missing: unique,
      };
    }

    return {
      projectGroupID: project.id,
      supervisorThreadID,
      repository,
      githubProject,
      heartbeatAutomationID,
      roots: projectRoots(project),
      error: "",
    };
  }

  function ensureAppServerListener() {
    if (appServerMessageListener) return;
    appServerMessageListener = event => {
      const data = event.data;
      if (data?.type !== "mcp-response" || !data.message?.id) return;
      const pending = appServerPending.get(data.message.id);
      if (!pending) return;
      appServerPending.delete(data.message.id);
      clearTimeout(pending.timer);
      if (data.message.error) {
        pending.reject(new Error(
          data.message.error.message || "Codex 页面接口失败"
        ));
      } else {
        pending.resolve(data.message.result ?? {});
      }
    };
    window.addEventListener("message", appServerMessageListener);
  }

  function appServerRequest(method, params) {
    if (disposed) {
      return Promise.reject(new Error("Codex Plus Pin runtime 已卸载"));
    }
    const adapter = globalThis.__codexPlusAppServerAdapter;
    if (typeof adapter?.request === "function") {
      return adapter.request(method, params, {
        requestID:
          `codex-plus-pin-${method.replaceAll("/", "-")}-` +
          `${Date.now()}-${++appServerRequestSequence}`,
      });
    }
    const bridge = globalThis.electronBridge;
    if (typeof bridge?.sendMessageFromView !== "function") {
      return Promise.reject(new Error("Codex 页面接口不可用"));
    }
    ensureAppServerListener();
    const messageID =
      `codex-plus-pin-${method.replaceAll("/", "-")}-` +
      `${Date.now()}-${++appServerRequestSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        appServerPending.delete(messageID);
        reject(new Error(`Codex 页面接口超时：${method}`));
      }, 8_000);
      appServerPending.set(messageID, {resolve, reject, timer});
      Promise.resolve(bridge.sendMessageFromView({
        type: "mcp-request",
        hostId: "local",
        request: {id: messageID, method, params},
      })).catch(error => {
        clearTimeout(timer);
        appServerPending.delete(messageID);
        reject(error);
      });
    });
  }

  async function officialProjectMetadata() {
    const now = Date.now();
    if (
      officialMetadataCache.value &&
      now - officialMetadataCache.at < REGISTRY_CACHE_MS &&
      !officialMetadataCache.error
    ) {
      return officialMetadataCache;
    }
    let result = null;
    let error = "";
    try {
      result = await appServerRequest("project/list", {});
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const parsed = parseOfficialMetadata(result);
    officialMetadataCache = {
      at: now,
      value: parsed,
      error: parsed ? "" : error || "official_project_metadata_invalid",
    };
    return officialMetadataCache;
  }

  async function projectList() {
    const projects = [];
    let cursor = null;
    for (let page = 0; page < 100; page += 1) {
      const result = await appServerRequest(
        "project/list",
        cursor ? {cursor} : {}
      );
      if (!Array.isArray(result?.data)) {
        throw new Error("project/list 返回格式不符");
      }
      projects.push(...result.data);
      cursor = result.nextCursor ?? null;
      if (!cursor) return projects;
    }
    throw new Error("project/list 分页未结束");
  }

  async function threadRead(threadID) {
    const officialThread = globalThis.__codexPlusOfficialThread;
    if (
      officialThread &&
      normalizeThreadID(officialThread.id) === threadID
    ) {
      return officialThread;
    }
    const result = await appServerRequest("thread/read", {
      threadId: threadID,
      includeTurns: false,
    });
    if (!result?.thread) throw new Error("thread/read 没有返回线程");
    return result.thread;
  }

  async function loadRegistry(force = false) {
    const now = Date.now();
    if (
      !force &&
      registryCache.projects.length + registryCache.invalid.length > 0 &&
      now - registryCache.at < REGISTRY_CACHE_MS
    ) {
      return registryCache;
    }
    const official = await officialProjectMetadata();
    const projects = official.value
      ? [official.value]
      : await projectList();
    if (official.error) {
      registryCache.error = official.error;
    }
    const candidates = [];
    const invalid = [];
    for (const project of projects) {
      const record = projectRegistryRecord(project);
      if (!record) continue;
      if (record.error) invalid.push(record);
      else candidates.push(record);
    }

    const bySupervisor = new Map();
    const byRepository = new Map();
    const byHeartbeat = new Map();
    const byProject = new Map();
    const byProjectGroup = new Map();
    const add = (map, key, record) => {
      if (!key) return;
      const values = map.get(key) ?? [];
      values.push(record);
      map.set(key, values);
    };
    for (const record of candidates) {
      add(byProjectGroup, record.projectGroupID, record);
      add(bySupervisor, record.supervisorThreadID, record);
      add(byRepository, record.repository, record);
      add(byHeartbeat, record.heartbeatAutomationID, record);
      if (record.githubProject.reference) {
        add(
          byProject,
          `${record.githubProject.reference.owner}` +
            `#${record.githubProject.reference.number}`,
          record
        );
      }
    }
    const valid = [];
    for (const record of candidates) {
      const conflicts = [];
      if (byProjectGroup.get(record.projectGroupID).length !== 1) {
        conflicts.push("project_group");
      }
      if (bySupervisor.get(record.supervisorThreadID).length !== 1) {
        conflicts.push("supervisor");
      }
      if (byRepository.get(record.repository).length !== 1) {
        conflicts.push("repository");
      }
      if (
        record.heartbeatAutomationID &&
        byHeartbeat.get(record.heartbeatAutomationID).length !== 1
      ) {
        conflicts.push("heartbeat");
      }
      if (
        record.githubProject.reference &&
        byProject.get(
          `${record.githubProject.reference.owner}` +
            `#${record.githubProject.reference.number}`
        ).length !== 1
      ) {
        conflicts.push("github_project");
      }
      if (conflicts.length) {
        invalid.push({
          projectGroupID: record.projectGroupID,
          error: "registry_duplicate_identity",
          conflicts,
        });
      } else if (record.roots.length === 0) {
        invalid.push({
          projectGroupID: record.projectGroupID,
          error: "registry_missing_root",
        });
      } else {
        valid.push(record);
      }
    }
    registryCache = {
      at: now,
      projects: valid,
      invalid,
      error: null,
    };
    return registryCache;
  }

  function pinnedSection() {
    const sections = [...document.querySelectorAll(
      "[data-app-action-sidebar-section]"
    )].filter(section =>
      section.getAttribute(
        "data-app-action-sidebar-section-heading"
      ) === SECTION_HEADING
    );
    if (sections.length !== 1) {
      return {
        section: null,
        reason: sections.length
          ? "pinned-section-ambiguous"
          : "pinned-section-missing",
      };
    }
    if (
      sections[0].getAttribute(
        "data-app-action-sidebar-section-collapsed"
      ) === "true"
    ) {
      return {section: null, reason: "pinned-section-collapsed"};
    }
    return {section: sections[0], reason: ""};
  }

  function pinnedObservation(threadID, threadSectionName) {
    const section = pinnedSection();
    if (!section.section) {
      return {pinned: null, evidence: section.reason};
    }
    const rows = [...document.querySelectorAll(
      "[data-app-action-sidebar-thread-row]"
    )].filter(row =>
      normalizeThreadID(
        row.getAttribute("data-app-action-sidebar-thread-id")
      ) === threadID
    );
    const inside = rows.filter(row => section.section.contains(row));
    const pinnedRows = inside.filter(row =>
      row.getAttribute("data-app-action-sidebar-thread-pinned") === "true"
    );
    if (inside.length > 1) {
      return {pinned: null, evidence: "pinned-row-ambiguous"};
    }
    if (pinnedRows.length === 1) {
      return threadSectionName === SECTION_HEADING
        ? {pinned: true, evidence: "pinned-row"}
        : {pinned: null, evidence: "pinned-row-canonical-conflict"};
    }
    if (inside.length === 1) {
      return threadSectionName === SECTION_HEADING
        ? {pinned: null, evidence: "pinned-row-state-mismatch"}
        : {pinned: false, evidence: "unpinned-row"};
    }
    if (threadSectionName !== SECTION_HEADING) {
      return {pinned: false, evidence: "canonical-unpinned"};
    }
    return {pinned: null, evidence: "pinned-row-missing"};
  }

  function threadIdentity(record, thread) {
    const threadID = normalizeThreadID(thread?.id);
    if (threadID !== record.supervisorThreadID) {
      return "thread-id-mismatch";
    }
    const cwd = normalizePath(thread?.cwd);
    if (!cwd || !record.roots.includes(cwd)) {
      return "thread-cwd-mismatch";
    }
    const repository = normalizeRepository(thread?.gitInfo?.originUrl);
    if (repository !== record.repository) {
      return "thread-repository-mismatch";
    }
    if (thread?.canAcceptDirectInput !== true) {
      return "thread-not-ready";
    }
    if (thread?.status?.type === "systemError") {
      return "thread-system-error";
    }
    return "";
  }

  function unknownProjectState(record, phase, error, evidence) {
    return {
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      repository: record.repository,
      phase,
      error,
      observation: {pinned: null, evidence},
    };
  }

  async function evaluateProject(record) {
    let thread;
    try {
      thread = await threadRead(record.supervisorThreadID);
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : String(error ?? "");
      return unknownProjectState(
        record,
        "identity-unknown",
        message,
        "thread-read-failed"
      );
    }
    const mismatch = threadIdentity(record, thread);
    if (mismatch) {
      return unknownProjectState(
        record,
        "identity-mismatch",
        mismatch,
        "identity-mismatch"
      );
    }
    const observation = pinnedObservation(
      record.supervisorThreadID,
      thread.section?.name ?? ""
    );
    return {
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      repository: record.repository,
      phase: observation.pinned === null ? "observation-unknown" : "observed",
      error: observation.pinned === null ? observation.evidence : "",
      observation,
    };
  }

  function refresh(options = {}) {
    if (refreshPromise) return refreshPromise;
    refreshPromise = runRefresh(options).finally(() => {
      refreshPromise = null;
      if (refreshPending) {
        refreshPending = false;
        schedule(0);
      }
    });
    return refreshPromise;
  }

  async function runRefresh(options = {}) {
    if (disposed) return status();
    const force = options?.force === true;
    const run = ++generation;
    try {
      const registry = await loadRegistry(force);
      if (run !== generation || disposed) return status();
      if (registry.error) {
        lastError = registry.error;
      } else if (!registry.projects.length) {
        lastError = registry.invalid.length
          ? "registry_incomplete"
          : "waiting-for-registry";
      } else {
        lastError = "";
      }
      const states = [];
      for (const record of registry.projects) {
        if (run !== generation || disposed) return status();
        states.push(await evaluateProject(record));
      }
      if (run !== generation || disposed) return status();
      projectStates.clear();
      if (!registry.projects.length) {
        lastError = registry.invalid.length
          ? "registry_incomplete"
          : "waiting-for-registry";
      }
      for (const state of states) {
        projectStates.set(state.projectGroupID, state);
      }
      registryCache.invalid = registry.invalid;
      lastRefreshAt = Date.now();
      return status();
    } catch (error) {
      if (run === generation && !disposed) {
        const message = error instanceof Error
          ? error.message
          : String(error ?? "");
        lastError = message;
        for (const record of registryCache.projects) {
          const state = unknownProjectState(
            record,
            "registry-unknown",
            message,
            "registry-unavailable"
          );
          projectStates.set(record.projectGroupID, state);
        }
      }
      return status();
    }
  }

  function schedule(delay = DEBOUNCE_MS) {
    if (disposed) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (refreshPromise) refreshPending = true;
      else void refresh();
    }, delay);
  }

  function statusPhase(projects) {
    if (lastError === "waiting-for-registry") return "waiting-for-registry";
    if (lastError === "registry_incomplete") return "registry-incomplete";
    if (lastError) return "api-error";
    if (projects.some(project => project.phase === "identity-mismatch")) {
      return "identity-mismatch";
    }
    if (projects.some(project => project.phase === "identity-unknown")) {
      return "identity-unknown";
    }
    if (projects.length && projects.every(project => project.phase === "observed")) {
      return "observed";
    }
    return projects.length
      ? "observation-unknown"
      : "waiting-for-registry";
  }

  function status() {
    const projects = [...projectStates.values()];
    return {
      installed: !disposed,
      version: VERSION,
      protocol: PROTOCOL,
      phase: statusPhase(projects),
      error: lastError,
      lastRefreshAt,
      invalid: registryCache.invalid,
      projects,
    };
  }

  function onPageHide(event) {
    if (!event.persisted) dispose();
  }

  function onPageShow(event) {
    if (event.persisted) schedule(0);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(refreshTimer);
    refreshTimer = null;
    observer?.disconnect();
    observer = null;
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    if (appServerMessageListener) {
      window.removeEventListener("message", appServerMessageListener);
      appServerMessageListener = null;
    }
    for (const pending of appServerPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Codex Plus Pin runtime 已卸载"));
    }
    appServerPending.clear();
    projectStates.clear();
    if (globalThis.__codexPlusPinProjectBoard === api) {
      delete globalThis.__codexPlusPinProjectBoard;
    }
  }

  const api = {
    version: VERSION,
    protocol: PROTOCOL,
    status,
    refresh,
    dispose,
  };
  globalThis.__codexPlusPinProjectBoard = api;
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  const sidebar = "[data-app-action-sidebar-section], [data-app-action-sidebar-thread-row]";
  function touchesSidebar(change) {
    if (change.type === "attributes") return true;
    return [...change.addedNodes, ...change.removedNodes].some(node =>
      node.matches?.(sidebar) || node.querySelector?.(sidebar)
    );
  }
  observer = new MutationObserver(changes => {
    if (changes.some(touchesSidebar)) schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [
      "data-app-action-sidebar-section",
      "data-app-action-sidebar-section-heading",
      "data-app-action-sidebar-section-collapsed",
      "data-app-action-sidebar-thread-row",
      "data-app-action-sidebar-thread-id",
      "data-app-action-sidebar-thread-pinned",
    ],
  });
  schedule(0);
  return api.status();
})()
