;(() => {
  const VERSION = 2;
  const PROTOCOL = 1;
  const SECTION_HEADING = "Pinned";
  const STORAGE_PREFIX = "codex-plus.pin-board.v1.";
  const WINDOW_PREFIX = `${STORAGE_PREFIX}window.`;
  const WINDOW_STORAGE_KEY = "codex-plus.pin-board.window-id.v1";
  const WINDOW_TTL_MS = 15_000;
  const TICK_MS = 5_000;
  const DEBOUNCE_MS = 250;
  const PEER_CHANNEL_NAME = "codex-plus.pin-board.v1.peers";
  const SNAPSHOT_TIMEOUT_MS = 2_000;
  const REGISTRY_CACHE_MS = 5_000;
  const METADATA_PREFIX = "codex_plus_";
  const OFFICIAL_METADATA_PREFIXES = ["manager", "github", "heartbeat"];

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
    const observed = coverage.anyPinned ||
      (coverage.complete && coverage.allUnpinned);
    return {
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      repository: record.repository,
      phase: observed ? "observed" : "observation-unknown",
      error: coverage.reason || "",
      observation,
      coverage: {
        scope: coverage.scope,
        complete: coverage.complete,
        anyPinned: coverage.anyPinned,
        allUnpinned: coverage.allUnpinned,
        reason: coverage.reason,
        windows: coverage.observations,
      },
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
