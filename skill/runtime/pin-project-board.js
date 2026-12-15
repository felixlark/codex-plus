;(() => {
  const VERSION = 2;
  const PROTOCOL = 1;
  const SECTION_HEADING = "Pinned";
  const STORAGE_PREFIX = "codex-plus.pin-board.v1.";
  const WINDOW_PREFIX = `${STORAGE_PREFIX}window.`;
  const LIFECYCLE_PREFIX = "codex-plus.pin-board.v2.state.";
  const LIFECYCLE_SCHEMA = "codex-plus.pin-board.v3";
  const LIFECYCLE_HISTORY_LIMIT = 20;
  const WINDOW_STORAGE_KEY = "codex-plus.pin-board.window-id.v1";
  const WINDOW_TTL_MS = 15_000;
  const TICK_MS = 5_000;
  const RETRY_MS = 15_000;
  const DEBOUNCE_MS = 250;
  const PEER_CHANNEL_NAME = "codex-plus.pin-board.v1.peers";
  const SNAPSHOT_TIMEOUT_MS = 2_000;
  const REGISTRY_CACHE_MS = 5_000;
  const BUSY_RETRY_MS = 15_000;
  const METADATA_PREFIX = "codex_plus_";
  const OFFICIAL_METADATA_PREFIXES = ["manager", "github", "heartbeat"];
  const REQUIRED_METADATA = Object.freeze([]);

  const old = globalThis.__codexPlusPinProjectBoard;
  old?.dispose?.();
  // No background RPC or delivery on the host-managed read-only page.
  if (globalThis.location?.protocol === "app:") return;

  let disposed = false;
  let queued = false;
  let refreshTimer = null;
  let tickTimer = null;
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
  let windowId = "";
  let windowStoreError = "";
  let peerChannelError = "";
  let lastError = "";
  let lastRefreshAt = 0;
  let peerChannel = null;
  let peerInstanceID = "";
  let snapshotSequence = 0;
  const peerWindows = new Map();
  const snapshotWaiters = new Map();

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
    const bindingSource = officialMetadataValue(
      metadata,
      "managerBindingSource"
    );
    const repository = normalizeRepository(
      officialMetadataValue(metadata, "repository") ||
      officialMetadataValue(metadata, "githubRepository") ||
      officialMetadataValue(metadata, "ownerRepo")
    );
    const heartbeat = metadata.heartbeat;
    const heartbeatAutomationID = typeof heartbeat === "string"
      ? heartbeat
      : officialMetadataValue(heartbeat, "automationId") ||
        officialMetadataValue(heartbeat, "id");
    const heartbeatRrule = officialMetadataValue(heartbeat, "rrule");
    const githubProject = metadata.githubProject;
    const projectReference = typeof githubProject === "string"
      ? githubProject
      : officialMetadataValue(githubProject, "reference");
    if (
      !managerThreadID ||
      !repository
    ) {
      return null;
    }
    return {
      managerThreadID,
      bindingSource,
      repository,
      projectReference: projectReference || "",
      heartbeatAutomationID,
      heartbeatRrule,
      name: officialMetadataValue(metadata, "name") || "codex-plus",
      roots: metadata.roots ?? metadata.workRoots ?? [],
      id: officialMetadataValue(metadata, "projectGroupID") ||
        officialMetadataValue(metadata, "projectKey") ||
        `${repository}:${managerThreadID}`,
      raw: metadata,
    };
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
      bindingSource: explicitBinding
        ? "explicit_request"
        : "registry_source",
      repository,
      githubProject,
      githubProjectOwner,
      heartbeatAutomationID,
      heartbeatRrule,
      projectIssue,
      manualHold,
      manualHoldReason,
      manualHoldAt,
      manualHoldActor,
      registrySource,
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
      ? [official.value.raw ?? official.value]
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

  function readWindowStore(projectGroupID) {
    try {
      const storage = globalThis.localStorage;
      if (!storage) return {windows: {}, error: "window-store-unavailable"};
      const prefix = `${WINDOW_PREFIX}${projectGroupID}:`;
      const windows = {};
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key?.startsWith(prefix)) continue;
        const raw = storage.getItem(key);
        if (!raw) continue;
        let record;
        try {
          record = JSON.parse(raw);
        } catch {
          return {windows: {}, error: "window-store-invalid"};
        }
        if (
          !record ||
          typeof record !== "object" ||
          typeof record.windowId !== "string" ||
          `${WINDOW_PREFIX}${projectGroupID}:${record.windowId}` !== key ||
          typeof record.observedAt !== "number" ||
          !Number.isFinite(record.observedAt) ||
          (record.pinned !== true &&
            record.pinned !== false &&
            record.pinned !== null) ||
          typeof record.evidence !== "string"
        ) {
          return {windows: {}, error: "window-store-invalid"};
        }
        windows[record.windowId] = record;
      }
      return {windows, error: ""};
    } catch {
      return {windows: {}, error: "window-store-unavailable"};
    }
  }

  function writeWindowRecord(projectGroupID, record) {
    const key =
      `${WINDOW_PREFIX}${projectGroupID}:${record.windowId}`;
    try {
      globalThis.localStorage?.setItem(key, JSON.stringify(record));
      return true;
    } catch {
      return false;
    }
  }

  function recordWindow(projectGroupID, observation) {
    if (disposed) return "runtime-disposed";
    if (!windowId) return "window-id-unavailable";
    return writeWindowRecord(projectGroupID, {
      windowId,
      pinned: observation.pinned,
      evidence: observation.evidence,
      observedAt: Date.now(),
      pageVisible: document.visibilityState !== "hidden",
    })
      ? ""
      : "window-store-write-failed";
  }

  function markWindowLeaving(projectGroupID) {
    if (!windowId) return;
    writeWindowRecord(projectGroupID, {
      windowId,
      pinned: null,
      evidence: "window-leaving",
      observedAt: Date.now(),
      pageVisible: document.visibilityState !== "hidden",
    });
  }

  function deriveWindowCoverage(records) {
    const now = Date.now();
    const observations = records
      .map(record => ({
        ...record,
        live: typeof record.live === "boolean"
          ? record.live
          : now - record.observedAt <= WINDOW_TTL_MS,
      }))
      .sort((left, right) => left.windowId.localeCompare(right.windowId));
    const live = observations.filter(record => record.live);
    const stale = observations.filter(record => !record.live);
    const staleUnknown = stale.filter(
      record => record.evidence !== "window-leaving"
    );
    const current = live.find(record => record.windowId === windowId);
    const anyPinned = live.some(record => record.pinned === true);
    const unknown = live.some(record => record.pinned === null);
    const allUnpinned = Boolean(current) &&
      live.length > 0 &&
      live.every(record => record.pinned === false);
    return {
      scope: "registered-runtime-windows",
      complete: Boolean(current) && staleUnknown.length === 0 && !unknown,
      anyPinned,
      allUnpinned,
      observations,
      reason: staleUnknown.length
        ? "stale-window"
        : unknown ? "unknown-window" : "",
    };
  }

  function windowCoverage(projectGroupID) {
    const store = readWindowStore(projectGroupID);
    if (store.error) {
      return {
        scope: "registered-runtime-windows",
        complete: false,
        anyPinned: false,
        allUnpinned: false,
        observations: [],
        reason: store.error,
      };
    }
    return deriveWindowCoverage(Object.values(store.windows));
  }

  function postPeer(payload) {
    if (!peerChannel) return false;
    try {
      peerChannel.postMessage({
        schema: "codex-plus.pin-board/v1",
        instanceId: peerInstanceID,
        windowId,
        sentAt: Date.now(),
        ...payload,
      });
      return true;
    } catch {
      return false;
    }
  }

  function trackPeer(data) {
    if (
      !data?.instanceId ||
      data.instanceId === peerInstanceID ||
      !data.windowId
    ) {
      return;
    }
    peerWindows.set(data.instanceId, {
      instanceId: data.instanceId,
      windowId: data.windowId,
      lastSeen: Date.now(),
    });
  }

  function finishSnapshot(requestID, timedOut) {
    const waiter = snapshotWaiters.get(requestID);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    snapshotWaiters.delete(requestID);
    waiter.resolve({
      responses: waiter.responses,
      timedOut,
    });
  }

  function waitForSnapshots(known) {
    const requestID =
      `codex-plus-pin-snapshot-${Date.now()}-${++snapshotSequence}`;
    const promise = new Promise(resolve => {
      const timer = setTimeout(() => {
        finishSnapshot(requestID, true);
      }, SNAPSHOT_TIMEOUT_MS);
      snapshotWaiters.set(requestID, {
        known,
        responses: new Map(),
        resolve,
        timer,
      });
    });
    return {requestID, promise};
  }

  function freshObservationRecords(coverage, responses, known) {
    const merged = coverage.observations.map(record => ({...record}));
    const byWindow = new Map(
      merged.map((record, index) => [record.windowId, index])
    );
    let failure = "";
    for (const [windowID, response] of responses) {
      const record = known.get(windowID);
      if (!record) continue;
      if (response.status === "not-applicable") {
        if (record?.fromRecord) {
          failure ||= "peer-project-missing";
        }
        continue;
      }
      if (response.status !== "ok") {
        failure ||= response.error || "peer-snapshot-unknown";
        continue;
      }
      const observation = response.observation;
      if (
        !observation ||
        (observation.pinned !== true &&
          observation.pinned !== false &&
          observation.pinned !== null) ||
        typeof observation.evidence !== "string" ||
        typeof response.observedAt !== "number" ||
        !Number.isFinite(response.observedAt)
      ) {
        failure ||= "peer-snapshot-invalid";
        continue;
      }
      const fresh = {
        windowId: windowID,
        pinned: observation.pinned,
        evidence: observation.evidence,
        observedAt: response.observedAt,
        pageVisible: response.pageVisible === true,
        live: true,
      };
      const index = byWindow.get(windowID);
      if (index === undefined) {
        byWindow.set(windowID, merged.length);
        merged.push(fresh);
      } else {
        merged[index] = {...merged[index], ...fresh};
      }
    }
    for (const windowID of known.keys()) {
      if (!responses.has(windowID)) {
        failure ||= "peer-snapshot-timeout";
      }
    }
    return {observations: merged, failure};
  }

  async function requestFreshCoverage(
    projectGroupID,
    supervisorThreadID,
    coverage
  ) {
    const now = Date.now();
    const known = new Map();
    for (const record of coverage.observations) {
      if (
        record.windowId === windowId ||
        !record.live ||
        record.evidence === "window-leaving"
      ) {
        continue;
      }
      known.set(record.windowId, {
        windowId: record.windowId,
        fromRecord: true,
      });
    }
    for (const peer of peerWindows.values()) {
      if (
        now - peer.lastSeen > WINDOW_TTL_MS ||
        peer.windowId === windowId ||
        known.has(peer.windowId)
      ) {
        continue;
      }
      known.set(peer.windowId, {
        windowId: peer.windowId,
        fromRecord: false,
      });
    }
    if (known.size === 0) return coverage;
    if (!peerChannel) {
      return {
        ...coverage,
        complete: false,
        allUnpinned: false,
        reason: "peer-channel-unavailable",
      };
    }
    const {requestID, promise} = waitForSnapshots(known);
    const posted = postPeer({
      type: "snapshot-request",
      requestID,
      projectGroupID,
      supervisorThreadID,
    });
    if (!posted) finishSnapshot(requestID, true);
    const result = await promise;
    if (disposed) {
      return {
        ...coverage,
        complete: false,
        allUnpinned: false,
        reason: "runtime-disposed",
      };
    }
    const {observations, failure: responseFailure} =
      freshObservationRecords(coverage, result.responses, known);
    const failure = result.timedOut
      ? responseFailure || "peer-snapshot-timeout"
      : responseFailure;
    const derived = deriveWindowCoverage(observations);
    return failure
      ? {
        ...derived,
        complete: false,
        allUnpinned: false,
        reason: failure,
      }
      : derived;
  }

  async function answerSnapshotRequest(data) {
    if (disposed) return;
    const response = {
      type: "snapshot-response",
      requestID: data.requestID,
      projectGroupID: data.projectGroupID,
      status: "unknown",
      error: "",
      observation: null,
      observedAt: Date.now(),
      pageVisible: document.visibilityState !== "hidden",
    };
    try {
      let registry = registryCache;
      let record = registry.projects.find(
        project => project.projectGroupID === data.projectGroupID
      );
      if (!record) {
        const invalid = registry.invalid.find(
          project => project.projectGroupID === data.projectGroupID
        );
        if (invalid) throw new Error(invalid.error);
        registry = await loadRegistry(true);
        record = registry.projects.find(
          project => project.projectGroupID === data.projectGroupID
        );
        const nextInvalid = registry.invalid.find(
          project => project.projectGroupID === data.projectGroupID
        );
        if (!record && nextInvalid) throw new Error(nextInvalid.error);
      }
      if (!record) {
        response.status = "not-applicable";
        return;
      }
      if (record.supervisorThreadID !== data.supervisorThreadID) {
        throw new Error("supervisor-identity-changed");
      }
      const thread = await threadRead(record.supervisorThreadID);
      if (disposed) return;
      const mismatch = threadIdentity(record, thread);
      if (mismatch) throw new Error(mismatch);
      const observation = pinnedObservation(
        record.supervisorThreadID,
        thread.section?.name ?? ""
      );
      const recordError = recordWindow(record.projectGroupID, observation);
      if (recordError) throw new Error(recordError);
      response.status = "ok";
      response.observation = observation;
      response.observedAt = Date.now();
    } catch (error) {
      response.error = error instanceof Error
        ? error.message
        : String(error ?? "peer-snapshot-failed");
    } finally {
      if (!disposed) postPeer(response);
    }
  }

  async function handlePeerMessage(data) {
    if (
      disposed ||
      !data ||
      data.schema !== "codex-plus.pin-board/v1" ||
      data.instanceId === peerInstanceID
    ) {
      return;
    }
    trackPeer(data);
    if (data.type === "hello") {
      postPeer({type: "hello-ack"});
      return;
    }
    if (data.type === "snapshot-response") {
      const waiter = snapshotWaiters.get(data.requestID);
      if (!waiter) return;
      waiter.responses.set(data.windowId, data);
      if ([...waiter.known.keys()].every(
        windowID => waiter.responses.has(windowID)
      )) {
        finishSnapshot(data.requestID, false);
      }
      return;
    }
    if (data.type === "snapshot-request") {
      await answerSnapshotRequest(data);
    }
  }

  function announcePeer() {
    if (peerChannel) postPeer({type: "hello"});
  }

  function installPeerChannel() {
    if (typeof globalThis.BroadcastChannel !== "function") {
      peerChannelError = "peer-channel-unavailable";
      return;
    }
    try {
      peerInstanceID = globalThis.crypto.randomUUID();
      peerChannel = new BroadcastChannel(PEER_CHANNEL_NAME);
      peerChannel.addEventListener("message", event => {
        void handlePeerMessage(event.data);
      });
      announcePeer();
    } catch {
      peerChannel = null;
      peerChannelError = "peer-channel-install-failed";
    }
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

  async function sha256(value) {
    const bytes = new TextEncoder().encode(value);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)]
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  function factFields(record) {
    return {
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      managerThreadID: record.supervisorThreadID,
      managerBindingSource:
        record.bindingSource === "registry_source"
          ? "explicit_request"
          : record.bindingSource,
      repository: record.repository,
      githubProject: record.githubProject.reference
        ? `${record.githubProject.reference.owner}` +
          `#${record.githubProject.reference.number}`
        : "",
      githubProjectAbsenceConfirmed:
        record.githubProject.absenceConfirmed,
      githubProjectOwner: record.githubProjectOwner,
      heartbeatAutomationID: record.heartbeatAutomationID,
      heartbeatRrule: record.heartbeatRrule,
      projectIssue: record.projectIssue?.url ?? "",
      manualHold: record.manualHold,
      manualHoldReason: record.manualHoldReason,
      manualHoldAt: record.manualHoldAt,
      manualHoldActor: record.manualHoldActor,
      registrySource: record.registrySource,
    };
  }

  async function factRevision(record) {
    return `sha256:${await sha256(JSON.stringify(factFields(record)))}`;
  }

  function taskInstructions(task, bindingSource) {
    if (task.action === "unpin") {
      return [
        "[Codex Plus｜项目组 Unpin 暂停任务]",
        "你是本项目组唯一主管。这是 heartbeat-only 任务；页面只完成投递，不代表 heartbeat 已暂停或已接受。",
        "唯一允许的副作用：把本项目组已登记的唯一 heartbeat 从 ACTIVE 改为 PAUSED。",
        "先核 heartbeat.automationID、target 和项目组归属。automationID 缺失、不唯一或归属不一致时保持 no-write，报告 unknown；不得创建新 automation。",
        "若 heartbeat 已是 PAUSED，本任务幂等 no-op；若 ACTIVE，只把状态改为 PAUSED。保留 heartbeat ID、target、rrule、prompt 和历史。",
        "禁止任何 Project、看板、Issue 或评论写入：不得创建、删除、归档、修改、移动或重建 Project；不得改 Project ID、URL、owner、可见性、关联 Issue、五列及顺序、fields、views、workflow、automation、Items/cards、卡片列位或顺序；不得改原 Issue 和评论。",
        "Unpin 是自动行为，不写、不清、不覆盖 manual_hold；人工暂停标记只由用户手工暂停动作产生和清除。",
        "用官方 automation API 读回心跳 ID、target、rrule、prompt 和 PAUSED 状态。若官方 Project 读接口可用，只做暂停前后只读快照比较；不能写。读取受阻时如实分层记录未验项。",
        "同一 idempotencyKey 的重复或延迟 Unpin 已处理时，先查当前 heartbeat；已 PAUSED 就 no-op，不重复写。登记或事实已变化时 no-write 并报告冲突。",
        "```json",
        JSON.stringify(task, null, 2),
        "```",
        "回复时请使用说人话技能，重新格式化。",
      ].join("\n");
    }
    const holdLine = task.heartbeat.manualHold === "true"
      ? "manual_hold=true：heartbeat 只能保持或核回 PAUSED，禁止清除人工暂停标记。"
      : "manual_hold=false：没有人工暂停，可按本任务期望状态处理。";
    return [
      "[Codex Plus｜项目组 Pin 任务]",
      "你是本项目组唯一主管。页面只完成投递，不代表 Project、Issue、heartbeat 或列已创建、已启用或已接受。",
      `本项目按 Cabinet Project Bootstrap v1 初始化和同步；页面元数据来自官方 project/update 或 app-server 入口，主管绑定来源为 ${bindingSource}，不从标题或显示名推断主管。`,
      "先核唯一原 Issue、项目组登记、当前 writer、暂停、unknown 和共享现场，再按结构任务办理；不得新建第二专员、automation、窗口或 release writer。",
      "任何动作都不得删除 Project、Issue、评论、列或 heartbeat 配置；只做创建、复用、补齐和暂停。",
      "Project：githubProject.reference 存在则复用；absenceConfirmed=true 时按 githubProject.owner 创建或复用唯一 Project。Pin 设置 Backlog / Todo / In progress / In review / Done 五列、Board 主视图、默认字段、Issue auto-add 与模板要求视图。Issue 关闭原因留在 state_reason，不把 Not planned、Duplicate 做成工作列；Project 已创建不等于模板已对齐。",
      "Insight：只有官方 API 创建并能读回真实图表时记 complete；API 能力不足时记 partial 和具体缺口，不得写成完成。受控浏览器补缺须另行读回。",
      "Issue：projectIssue.reference 存在则复用；否则创建或复用唯一项目 Issue，使用本任务 idempotencyKey 的稳定标记；重试不得再建第二个项目 Issue。",
      "登记回写：Project 和项目 Issue 创建或确认后，用官方项目组 metadata 入口写回 githubProject.reference（`owner#number`）与 Project Issue URL 并读回；只补这两个引用，不清 manual_hold。官方没有 metadata 写入口时报告缺口，不手改文件。",
      "登记回写：heartbeat 由本任务新建时，把 automation ID 写回 heartbeatAutomationIDKey 并读回；不得覆盖或清除 manual_hold。官方没有 metadata 写入口时报告缺口，不手改文件。",
      "执行：按项目规则直接执行或只创建一个专员；不得建第二专员。",
      "heartbeat：automationID 存在则复用；只有 createAllowed=true 时才可按 heartbeat.rrule 创建一个；其余情况（含 Unpin 或 manual_hold 非 false）不得创建，也不得改已有频率、另建第二个 automation 或删除配置。",
      holdLine,
      "每层分别用官方 GitHub／automation 接口读回：Project 编号/URL、五列、Issue 迁移、automation ID/target/rrule/status、manual_hold。部分成功就报部分完成和下一动作。",
      "若官方工具没有 Project 写入、Status 选项创建/更新权限，或登记缺字段，立即 fail closed，报告准确缺口；不要猜模板、列、频率或 owner，不要用页面代写。",
      "机器字段：requestedDesiredState 指 heartbeat，boardDesiredState 指 Project；不要混用。",
      "同 idempotencyKey 已处理过时，先查询当前 Project 和 heartbeat，再决定无事可做或补齐缺失步骤；不要重复创建。",
      "```json",
      JSON.stringify(task, null, 2),
      "```",
      "回复时请使用说人话技能，重新格式化。",
    ].join("\n");
  }

  function legacyDispatchStorageKey(projectGroupID) {
    return `${STORAGE_PREFIX}dispatch.${projectGroupID}`;
  }

  function readLegacyDispatch(projectGroupID) {
    try {
      const raw = globalThis.localStorage?.getItem(
        legacyDispatchStorageKey(projectGroupID)
      );
      if (!raw) return null;
      const value = JSON.parse(raw);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function lifecycleStorageKey(projectGroupID) {
    return `${LIFECYCLE_PREFIX}${projectGroupID}`;
  }

  function isLifecycleState(value, projectGroupID) {
    if (!value || typeof value !== "object") return false;
    const schema = value.schema ?? "codex-plus.pin-board.v2";
    if (
      (schema !== LIFECYCLE_SCHEMA &&
        schema !== "codex-plus.pin-board.v2") ||
      value.projectGroupID !== projectGroupID ||
      !Number.isInteger(value.generation) ||
      value.generation < 1 ||
      (value.action !== "pin" && value.action !== "unpin") ||
      typeof value.factRevision !== "string" ||
      typeof value.key !== "string" ||
      !value.key ||
      (typeof value.message !== "string" &&
        value.legacyUnverified !== true) ||
      typeof value.phase !== "string" ||
      !Array.isArray(value.history)
    ) {
      return false;
    }
    return true;
  }

  function readLifecycle(projectGroupID) {
    let raw;
    try {
      raw = globalThis.localStorage?.getItem(
        lifecycleStorageKey(projectGroupID)
      );
    } catch {
      return {value: null, error: "dispatch-state-unavailable"};
    }
    if (!raw) return {value: null, error: ""};
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      return {value: null, error: "dispatch-state-invalid"};
    }
    if (!isLifecycleState(value, projectGroupID)) {
      return {value: null, error: "dispatch-state-invalid"};
    }
    if (value.schema !== LIFECYCLE_SCHEMA) {
      const migrated = {
        ...value,
        schema: LIFECYCLE_SCHEMA,
        history: Array.isArray(value.history) ? [...value.history] : [],
        migratedFromV2: {
          schema: value.schema,
          generation: value.generation,
          transitionID: value.transitionID ?? `g${value.generation}`,
          action: value.action,
          factRevision: value.factRevision,
          key: value.key,
          phase: value.phase,
          at: Number.isFinite(value.at) ? value.at : null,
          receipt: value.receipt ?? null,
          error: value.error ?? "",
        },
      };
      if (!writeLifecycle(projectGroupID, migrated)) {
        return {value: null, error: "dispatch-ledger-unavailable"};
      }
      return {value: migrated, error: ""};
    }
    return {value, error: ""};
  }

  function writeLifecycle(projectGroupID, value) {
    try {
      globalThis.localStorage?.setItem(
        lifecycleStorageKey(projectGroupID),
        JSON.stringify(value)
      );
      return true;
    } catch {
      return false;
    }
  }

  function extractTask(message) {
    if (typeof message !== "string") return null;
    const match = /```json\n([\s\S]*?)\n```/u.exec(message);
    if (!match) return null;
    try {
      const value = JSON.parse(match[1]);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function compactTransition(state) {
    return {
      transitionID: state.transitionID,
      generation: state.generation,
      action: state.action,
      factRevision: state.factRevision,
      key: state.key,
      phase: state.phase,
      at: state.at,
      receipt: state.receipt ?? null,
      error: state.error ?? "",
      ...(state.migratedFromV1
        ? {migratedFromV1: state.migratedFromV1}
        : {}),
    };
  }

  function legacyAdoption(record, action, revision, legacy) {
    if (
      !legacy ||
      typeof legacy.key !== "string" ||
      !legacy.key ||
      legacy.action !== action
    ) {
      return {state: null, migration: null};
    }
    const legacyTask = extractTask(legacy.message);
    const migration = {
      key: legacy.key,
      phase: typeof legacy.phase === "string" ? legacy.phase : "",
      error: typeof legacy.error === "string" ? legacy.error : "",
      receiptKind: legacy.receipt?.kind ?? "",
      at: Number.isFinite(legacy.at) ? legacy.at : null,
    };
    if (["queue", "turn"].includes(legacy.receipt?.kind)) {
      return {
        state: {
          schema: LIFECYCLE_SCHEMA,
          projectGroupID: record.projectGroupID,
          generation: 1,
          transitionID: "g1",
          action,
          factRevision: revision,
          key: legacy.key,
          message: typeof legacy.message === "string"
            ? legacy.message
            : "",
          task: legacyTask,
          phase: "unknown",
          at: Number.isFinite(legacy.at) ? legacy.at : 0,
          receipt: legacy.receipt ?? null,
          error: "legacy_delivery_unverified",
          legacyUnverified: true,
          migratedFromV1: migration,
          history: [],
        },
        migration,
      };
    }
    if (
      legacy.phase === "failed" &&
      legacy.error === "idempotency_conflict"
    ) {
      return {
        state: null,
        migration,
        nextGeneration: 2,
        history: [{
          transitionID: "g1",
          generation: 1,
          action,
          factRevision: legacyTask?.factRevision ?? revision,
          key: legacy.key,
          phase: "failed",
          at: Number.isFinite(legacy.at) ? legacy.at : 0,
          receipt: legacy.receipt ?? null,
          error: "idempotency_conflict",
          migratedFromV1: migration,
        }],
      };
    }
    if (
      !legacyTask ||
      legacyTask.action !== action ||
      legacyTask.factRevision !== revision ||
      legacyTask.idempotencyKey !== legacy.key
    ) {
      return {state: null, migration: null};
    }
    return {
      state: {
        schema: LIFECYCLE_SCHEMA,
        projectGroupID: record.projectGroupID,
        generation: 1,
        transitionID: "g1",
        action,
        factRevision: revision,
        key: legacy.key,
        message: legacy.message,
        task: legacyTask,
        phase: typeof legacy.phase === "string" ? legacy.phase : "unknown",
        at: Number.isFinite(legacy.at) ? legacy.at : 0,
        receipt: legacy.receipt ?? null,
        error: typeof legacy.error === "string" ? legacy.error : "",
        migratedFromV1: migration,
        history: [],
      },
      migration,
    };
  }

  async function sendTask(record, task, thread, message) {
    const relay = globalThis.__codexPlusSupervisorRelay;
    if (typeof relay?.deliver !== "function") {
      return {
        phase: "blocked",
        error: "supervisor-relay-unavailable",
        receipt: null,
      };
    }
    const result = await relay.deliver({
      targetThreadID: record.supervisorThreadID,
      targetProjectGroupID: record.projectGroupID,
      expectedCWD: normalizePath(thread?.cwd),
      expectedRepository: record.repository,
      idempotencyKey: task.idempotencyKey,
      title: task.action === "unpin"
        ? `Codex Plus 项目组 Unpin 任务｜${record.repository}`
        : `Codex Plus 项目组 Pin 任务｜${record.repository}`,
      message,
      issueURL: record.projectIssue?.url || record.registrySource,
    });
    const phase = result?.status === "delivered"
      ? "sent"
      : result?.status === "unknown"
        ? "unknown"
        : "failed";
    return {
      phase,
      error: result?.error ?? "",
      receipt: result?.receipt ?? null,
      relayStatus: result?.status ?? "blocked",
    };
  }

  async function buildTask(record, action, coverage, lifecycle) {
    const revision = await factRevision(record);
    const idempotencyKey =
      `cp-pin-v2:${await sha256([
        record.projectGroupID,
        record.supervisorThreadID,
        action,
        String(lifecycle.generation),
        revision,
      ].join("\n"))}`;
    const heartbeatDesiredState = action === "unpin"
      ? "PAUSED"
      : record.manualHold === "true"
        ? "PAUSED"
        : "ACTIVE";
    const heartbeat = {
      automationID: record.heartbeatAutomationID || null,
      rrule: action === "unpin"
        ? record.heartbeatRrule
        : record.heartbeatAutomationID
          ? ""
          : record.heartbeatRrule,
      desiredState: heartbeatDesiredState,
      manualHold: record.manualHold,
      manualHoldReason: record.manualHoldReason,
      manualHoldAt: record.manualHoldAt,
      manualHoldActor: record.manualHoldActor,
      manualHoldWrite: false,
      manualHoldSource: "project-metadata:codex_plus_manual_hold",
    };
    const common = {
      schema: "codex-plus.project-pin-board/v1",
      action,
      transport: "managed-page-cdp-ui",
      bootstrapContract: "Cabinet/Project Bootstrap v1",
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      managerThreadID: record.supervisorThreadID,
      managerBindingSource:
        record.bindingSource === "registry_source"
          ? "explicit_request"
          : record.bindingSource,
      repository: record.repository,
      requestedDesiredState: heartbeatDesiredState,
      unionPinned: action === "pin",
      windowObservationSet: coverage.observations,
      coverage: coverage.complete ? "complete" : "partial",
      coverageScope: coverage.scope,
      factRevision: revision,
      metadataSource: record.metadataSource ?? "project/update-or-message-port",
      idempotencyKey,
      lifecycle: {
        generation: lifecycle.generation,
        transitionID: lifecycle.transitionID,
      },
      observedAt: new Date().toISOString(),
    };
    if (action === "unpin") {
      return {
        ...common,
        heartbeatOnly: true,
        bootstrapOutcome: {
          projectWrites: "NONE",
          issueWrites: "NONE",
          commentWrites: "NONE",
          viewWrites: "NONE",
          cardWrites: "NONE",
          automationWrites: "HEARTBEAT_PAUSE_ONLY",
        },
        heartbeat: {
          ...heartbeat,
          operation: "PAUSE",
          activeStatePolicy: "ACTIVE_TO_PAUSED",
          pausedStatePolicy: "NOOP",
          createAllowed: false,
          resumeAllowed: false,
          preserveConfig: ["id", "target", "rrule", "prompt", "history"],
        },
        preserve: {
          projectWrites: "NONE",
          issueWrites: "NONE",
          commentWrites: "NONE",
          manualHoldWrites: "NONE",
        },
      };
    }
    return {
      ...common,
      bootstrapOutcome: {
        managerBinding: "REUSE_EXACT_MANAGER_THREAD",
        project: "ENSURE_UNIQUE_FIVE_COLUMN_BOARD",
        heartbeat: "ENSURE_UNIQUE_ACTIVE_HEARTBEAT",
        insight: "PARTIAL_IF_API_UNAVAILABLE",
      },
      githubProject: {
        reference: record.githubProject.reference,
        absenceConfirmed: record.githubProject.absenceConfirmed,
        owner: record.githubProject.reference?.owner ??
          record.githubProjectOwner,
      },
      heartbeat: {
        ...heartbeat,
        operation: "ENSURE_ACTIVE",
        resumeAllowed: action === "pin" &&
          record.manualHold === "false",
        createAllowed: action === "pin" &&
          record.manualHold === "false" &&
          !record.heartbeatAutomationID,
      },
      projectIssue: {
        reference: record.projectIssue?.reference ?? null,
        mode: "create-or-reuse",
      },
      registryWriteback: {
        managerThreadIDKey: "managerThreadId",
        managerBindingSourceKey: "managerBindingSource",
        projectKey: "githubProject",
        projectIssueKey: "projectIssue",
        heartbeatAutomationIDKey: "heartbeat.automationId",
        mode: action === "pin" ? "write-after-readback" : "preserve",
      },
      execution: {
        mode: "direct-or-single-specialist",
        specialistLimit: 1,
      },
      boardDesiredState: "CREATE_OR_REUSE",
    };
  }

  async function buildTransition(record, action, coverage, generation, extra) {
    const transitionID = `g${generation}`;
    const task = await buildTask(record, action, coverage, {
      generation,
      transitionID,
    });
    return {
      schema: LIFECYCLE_SCHEMA,
      projectGroupID: record.projectGroupID,
      generation,
      transitionID,
      action,
      factRevision: task.factRevision,
      key: task.idempotencyKey,
      message: taskInstructions(task, record.bindingSource),
      task,
      phase: "draft",
      at: 0,
      receipt: null,
      error: "",
      history: [],
      ...extra,
    };
  }

  async function dispatchTaskLocked(record, action, coverage, thread, force) {
    if (disposed) {
      return {
        phase: "blocked",
        error: "runtime-disposed",
        task: null,
        receipt: null,
      };
    }
    if (action === "pin" && record.manualHold === "unknown") {
      return {
        phase: "blocked",
        error: "manual_hold_unknown",
        task: null,
        receipt: null,
      };
    }
    const revision = await factRevision(record);
    const stored = readLifecycle(record.projectGroupID);
    if (stored.error) {
      return {
        phase: "blocked",
        error: stored.error,
        task: null,
        receipt: null,
        skipped: false,
      };
    }
    let state = stored.value;
    let migration = null;
    let startGeneration = 1;
    let startHistory = [];
    if (!state) {
      const adoption = legacyAdoption(
        record,
        action,
        revision,
        readLegacyDispatch(record.projectGroupID)
      );
      state = adoption.state;
      migration = adoption.migration;
      startGeneration = adoption.nextGeneration ?? 1;
      startHistory = adoption.history ?? [];
      if (state && !writeLifecycle(record.projectGroupID, state)) {
        return {
          phase: "blocked",
          error: "dispatch-ledger-unavailable",
          task: null,
          receipt: null,
          skipped: false,
        };
      }
    }
    const reusable = Boolean(state) &&
      state.action === action &&
      state.factRevision === revision;
    let created = false;
    if (!reusable) {
      const generation = state ? state.generation + 1 : startGeneration;
      const history = state
        ? [
          ...(state.history ?? []),
          compactTransition(state),
        ].slice(-LIFECYCLE_HISTORY_LIMIT)
        : startHistory.slice(-LIFECYCLE_HISTORY_LIMIT);
      state = await buildTransition(
        record,
        action,
        coverage,
        generation,
        {
          history,
          ...(migration ? {migratedFromV1: migration} : {}),
        }
      );
      created = true;
    }
    const task = state.task ?? {
      action: state.action,
      idempotencyKey: state.key,
      factRevision: state.factRevision,
      lifecycle: {
        generation: state.generation,
        transitionID: state.transitionID,
      },
    };
    const identity = {
      task,
      key: state.key,
      generation: state.generation,
      transitionID: state.transitionID,
    };
    if (
      state.pending === "busy-target" &&
      !force &&
      Date.now() - (state.at ?? 0) < BUSY_RETRY_MS
    ) {
      return {
        phase: "waiting",
        error: "busy_target_waiting",
        receipt: state.receipt ?? null,
        skipped: true,
        ...identity,
      };
    }
    if (
      state.legacyUnverified === true ||
      ["queue", "turn"].includes(state.receipt?.kind)
    ) {
      return {
        phase: "unknown",
        error: "legacy_delivery_unverified",
        receipt: state.receipt ?? null,
        skipped: true,
        ...identity,
      };
    }
    if (
      state.phase === "sent" &&
      state.receipt?.messageReadback === true
    ) {
      return {
        phase: "sent",
        error: "",
        receipt: state.receipt,
        skipped: true,
        ...identity,
      };
    }
    const now = Date.now();
    if (
      !created &&
      !force &&
      [
        "sending",
        "failed",
        "unknown",
        "unconfirmed",
        "blocked",
        "sent",
        "queued",
        "draft",
      ].includes(state.phase) &&
      now - (state.at ?? 0) < RETRY_MS
    ) {
      return {
        phase: state.phase === "draft" ? "blocked" : state.phase,
        error: state.error ?? "",
        receipt: state.receipt ?? null,
        skipped: true,
        ...identity,
      };
    }
    const sending = {
      ...state,
      phase: "sending",
      at: now,
      receipt: null,
      error: "",
    };
    if (!writeLifecycle(record.projectGroupID, sending)) {
      return {
        phase: "blocked",
        error: "dispatch-ledger-unavailable",
        receipt: null,
        skipped: false,
        ...identity,
      };
    }
    try {
      const result = await sendTask(record, task, thread, state.message);
      if (
        result.phase === "unknown" &&
        result.error === "native_send_unavailable"
      ) {
        const wrotePending = writeLifecycle(record.projectGroupID, {
          ...state,
          phase: "waiting",
          pending: "busy-target",
          at: Date.now(),
          receipt: null,
          error: "busy_target_waiting",
        });
        return {
          phase: wrotePending ? "waiting" : "unknown",
          error: wrotePending
            ? "busy_target_waiting"
            : "dispatch-ledger-write-failed",
          receipt: null,
          skipped: false,
          ...identity,
        };
      }
      const wroteResult = writeLifecycle(record.projectGroupID, {
        ...state,
        phase: result.phase,
        at: Date.now(),
        receipt: result.receipt ?? null,
        error: result.error ?? "",
      });
      if (!wroteResult) {
        return {
          ...result,
          phase: "unknown",
          error: "dispatch-ledger-write-failed",
          skipped: false,
          ...identity,
        };
      }
      return {
        ...result,
        error: result.error,
        skipped: false,
        ...identity,
      };
    } catch (error) {
      const errorMessage = error instanceof Error
        ? error.message
        : String(error ?? "");
      writeLifecycle(record.projectGroupID, {
        ...state,
        phase: "failed",
        at: Date.now(),
        receipt: null,
        error: errorMessage,
      });
      return {
        phase: "failed",
        error: errorMessage,
        receipt: null,
        skipped: false,
        ...identity,
      };
    }
  }

  async function dispatchTask(record, action, coverage, thread, force) {
    if (disposed) {
      return {
        phase: "blocked",
        error: "runtime-disposed",
        task: null,
        receipt: null,
      };
    }
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request !== "function") {
      return {
        phase: "blocked",
        error: "dispatch-lock-unavailable",
        task: null,
        receipt: null,
      };
    }
    try {
      return await locks.request(
        `codex-plus.pin-board.dispatch.v1.${record.projectGroupID}`,
        {mode: "exclusive"},
        () => dispatchTaskLocked(record, action, coverage, thread, force)
      );
    } catch (error) {
      return {
        phase: "blocked",
        error: error instanceof Error
          ? error.message
          : "dispatch-lock-failed",
        task: null,
        receipt: null,
      };
    }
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
    const recordError = recordWindow(record.projectGroupID, {
      pinned: null,
      evidence,
    });
    const coverage = windowCoverage(record.projectGroupID);
    if (recordError) coverage.reason ||= recordError;
    coverage.complete = false;
    return {
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      repository: record.repository,
      phase,
      error,
      observation: {pinned: null, evidence},
      coverage: {
        scope: coverage.scope,
        complete: false,
        anyPinned: coverage.anyPinned,
        allUnpinned: false,
        reason: coverage.reason,
        windows: coverage.observations,
      },
      dispatch: null,
    };
  }

  async function evaluateProject(record, force) {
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
    const recordError = recordWindow(record.projectGroupID, observation);
    let coverage = windowCoverage(record.projectGroupID);
    if (recordError) {
      coverage.complete = false;
      coverage.reason ||= recordError;
    }
    if (coverage.complete && coverage.allUnpinned) {
      coverage = await requestFreshCoverage(
        record.projectGroupID,
        record.supervisorThreadID,
        coverage
      );
    }
    if (disposed) {
      return unknownProjectState(
        record,
        "runtime-disposed",
        "runtime-disposed",
        "runtime-disposed"
      );
    }
    let action = null;
    if (coverage.anyPinned) action = "pin";
    else if (coverage.complete && coverage.allUnpinned) action = "unpin";

    let dispatch = null;
    let phase = action ? "ready" : "observation-unknown";
    if (action) {
      dispatch = await dispatchTask(
        record,
        action,
        coverage,
        thread,
        force
      );
      if (dispatch.phase === "blocked") phase = "blocked";
      else if (dispatch.phase === "failed") phase = "dispatch-failed";
      else if (dispatch.phase === "unknown") phase = "dispatch-unknown";
      else if (dispatch.phase === "unconfirmed") {
        phase = "dispatch-unconfirmed";
      }
      else phase = dispatch.skipped ? "waiting" : "dispatched";
    }
    return {
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      repository: record.repository,
      phase,
      error: coverage.reason || dispatch?.error || "",
      observation,
      coverage: {
        scope: coverage.scope,
        complete: coverage.complete,
        anyPinned: coverage.anyPinned,
        allUnpinned: coverage.allUnpinned,
        reason: coverage.reason,
        windows: coverage.observations,
      },
      dispatch: dispatch
        ? {
          phase: dispatch.phase,
          error: dispatch.error,
          receipt: dispatch.receipt,
          idempotencyKey: dispatch.task?.idempotencyKey ?? null,
          action: dispatch.task?.action ?? null,
          generation: dispatch.generation ?? null,
          transitionID: dispatch.transitionID ?? null,
          skipped: dispatch.skipped === true,
        }
        : null,
    };
  }

  function refresh(options = {}) {
    if (refreshPromise) return refreshPromise;
    refreshPromise = runRefresh(options).finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  async function runRefresh(options = {}) {
    if (disposed) return status();
    announcePeer();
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
        states.push(await evaluateProject(record, force));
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
      void refresh();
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
    if (projects.some(project => project.phase === "dispatch-failed")) {
      return "dispatch-failed";
    }
    if (projects.some(project => project.phase === "dispatch-unknown")) {
      return "dispatch-unknown";
    }
    if (projects.some(project => project.phase === "dispatch-unconfirmed")) {
      return "dispatch-unconfirmed";
    }
    if (projects.some(project => project.phase === "blocked")) {
      return "blocked";
    }
    if (projects.some(project => project.phase === "waiting")) {
      return "waiting";
    }
    if (projects.some(project => project.phase === "dispatched")) {
      return "dispatched";
    }
    return projects.length
      ? "observation-unknown"
      : "waiting-for-registry";
  }

  function status() {
    const projects = [...projectStates.values()];
    return {
      installed: true,
      version: VERSION,
      protocol: PROTOCOL,
      phase: statusPhase(projects),
      error: lastError,
      windowId,
      windowStoreError,
      peerChannelError,
      peerCount: peerWindows.size,
      lastRefreshAt,
      invalid: registryCache.invalid,
      projects: projects.map(project => ({
        ...project,
        windows: project.coverage?.windows ?? [],
      })),
    };
  }

  function installWindowID() {
    try {
      const existing = globalThis.sessionStorage?.getItem(
        WINDOW_STORAGE_KEY
      );
      if (existing) {
        windowId = existing;
        return;
      }
      windowId = globalThis.crypto.randomUUID();
      globalThis.sessionStorage?.setItem(WINDOW_STORAGE_KEY, windowId);
    } catch {
      windowId = `ephemeral-${globalThis.crypto.randomUUID()}`;
      windowStoreError = "session-storage-unavailable";
    }
  }

  function teardownPeerChannel() {
    for (const waiter of snapshotWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({responses: waiter.responses, timedOut: true});
    }
    snapshotWaiters.clear();
    peerWindows.clear();
    try {
      peerChannel?.close();
    } catch {
      // The peer channel is already unusable.
    }
    peerChannel = null;
  }

  function onPageHide() {
    for (const projectGroupID of registryCache.projects.map(
      record => record.projectGroupID
    )) {
      markWindowLeaving(projectGroupID);
    }
    teardownPeerChannel();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(refreshTimer);
    clearTimeout(tickTimer);
    refreshTimer = null;
    tickTimer = null;
    observer?.disconnect();
    observer = null;
    window.removeEventListener("pagehide", onPageHide);
    if (appServerMessageListener) {
      window.removeEventListener("message", appServerMessageListener);
      appServerMessageListener = null;
    }
    for (const pending of appServerPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Codex Plus Pin runtime 已卸载"));
    }
    appServerPending.clear();
    for (const projectGroupID of registryCache.projects.map(
      record => record.projectGroupID
    )) {
      markWindowLeaving(projectGroupID);
    }
    teardownPeerChannel();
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
  installWindowID();
  installPeerChannel();
  window.addEventListener("pagehide", onPageHide);
  observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!disposed) schedule();
    });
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
  tickTimer = setInterval(() => {
    if (!disposed) void refresh();
  }, TICK_MS);
  schedule(0);
  return api.status();
})()
