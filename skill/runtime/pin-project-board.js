;(() => {
  const VERSION = 1;
  const PROTOCOL = 1;
  const SECTION_HEADING = "Pinned";
  const STORAGE_PREFIX = "codex-plus.pin-board.v1.";
  const WINDOW_PREFIX = `${STORAGE_PREFIX}window.`;
  const LIFECYCLE_PREFIX = "codex-plus.pin-board.v2.state.";
  const LIFECYCLE_SCHEMA = "codex-plus.pin-board.v2";
  const LIFECYCLE_HISTORY_LIMIT = 20;
  const BATCH_SCHEMA = "codex-plus.pin-board.batch/v1";
  const BATCH_PREFIX = "codex-plus.pin-board.batch.v1.";
  const BATCH_CURRENT_KEY = `${BATCH_PREFIX}current`;
  const BATCH_TARGET_PREFIX = "cp-pin-batch-v1:";
  const BATCH_RETRY_MS = 15_000;
  const BATCH_MAX_ATTEMPTS = 5;
  const BATCH_CONSUMPTION_TIMEOUT_MS = 10 * 60_000;
  const MANAGER_TITLE = /^主管｜[^\r\n]+$/u;
  const WINDOW_STORAGE_KEY = "codex-plus.pin-board.window-id.v1";
  const WINDOW_TTL_MS = 15_000;
  const TICK_MS = 5_000;
  const RETRY_MS = 15_000;
  const DEBOUNCE_MS = 250;
  const PEER_CHANNEL_NAME = "codex-plus.pin-board.v1.peers";
  const SNAPSHOT_TIMEOUT_MS = 2_000;
  const REGISTRY_CACHE_MS = 5_000;
  const METADATA_PREFIX = "codex_plus_";
  const REQUIRED_METADATA = Object.freeze([
    "codex_plus_supervisor_thread_id",
    "codex_plus_repository",
    "codex_plus_github_project",
    "codex_plus_registry_source",
  ]);

  const old = globalThis.__codexPlusPinProjectBoard;
  old?.dispose?.();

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
  let windowId = "";
  let windowStoreError = "";
  let peerChannelError = "";
  let lastError = "";
  let lastBatchError = "";
  let lastRefreshAt = 0;
  let batchRunPromise = null;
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

  function projectNameKey(value) {
    return normalizePath(value).split("/").pop().toLowerCase();
  }

  function metadataValue(metadata, name) {
    const value = metadata?.[name];
    return typeof value === "string" ? value.trim() : "";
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
      .filter(key => key.startsWith(METADATA_PREFIX));
    if (keys.length === 0) return null;

    const missing = REQUIRED_METADATA.filter(key =>
      !Object.prototype.hasOwnProperty.call(metadata, key) ||
      (key !== "codex_plus_github_project" &&
        !metadataValue(metadata, key))
    );
    const supervisorThreadID = normalizeThreadID(
      metadataValue(metadata, "codex_plus_supervisor_thread_id")
    );
    const repository = normalizeRepository(
      metadataValue(metadata, "codex_plus_repository")
    );
    const githubProjectRaw = metadataValue(
      metadata,
      "codex_plus_github_project"
    );
    const githubProject = parseGitHubProject(githubProjectRaw);
    const githubProjectOwner = metadataValue(
      metadata,
      "codex_plus_github_project_owner"
    );
    const heartbeatAutomationID = metadataValue(
      metadata,
      "codex_plus_heartbeat_automation_id"
    );
    const heartbeatRrule = metadataValue(
      metadata,
      "codex_plus_heartbeat_rrule"
    );
    const projectIssueRaw = metadataValue(
      metadata,
      "codex_plus_project_issue"
    );
    const projectIssue = parseIssueURL(projectIssueRaw);
    const registrySource = metadataValue(
      metadata,
      "codex_plus_registry_source"
    );
    const registryIssue = parseIssueURL(registrySource);
    const manualHold = normalizeManualHold(
      metadataValue(metadata, "codex_plus_manual_hold")
    );
    const manualHoldReason = metadataValue(
      metadata,
      "codex_plus_manual_hold_reason"
    );
    const manualHoldAt = metadataValue(
      metadata,
      "codex_plus_manual_hold_at"
    );
    const manualHoldActor = metadataValue(
      metadata,
      "codex_plus_manual_hold_actor"
    );

    if (!supervisorThreadID) missing.push(
      "codex_plus_supervisor_thread_id"
    );
    if (!repository) missing.push("codex_plus_repository");
    if (githubProject.error) missing.push("codex_plus_github_project");
    if (
      !githubProject.reference &&
      !/^[A-Za-z0-9-]+$/u.test(githubProjectOwner)
    ) {
      missing.push("codex_plus_github_project_owner");
    }
    if (
      !heartbeatAutomationID &&
      !heartbeatRrule
    ) {
      missing.push("codex_plus_heartbeat_automation_id_or_rrule");
    }
    if (
      heartbeatAutomationID &&
      !/^[A-Za-z0-9._-]+$/u.test(heartbeatAutomationID)
    ) {
      missing.push("codex_plus_heartbeat_automation_id");
    }
    if (heartbeatRrule && !/^FREQ=/u.test(heartbeatRrule)) {
      missing.push("codex_plus_heartbeat_rrule");
    }
    if (projectIssue.error) missing.push("codex_plus_project_issue");
    if (
      projectIssue.reference &&
      projectIssue.reference.repositoryPath !== repository
    ) {
      missing.push("codex_plus_project_issue");
    }
    if (!registrySource) missing.push("codex_plus_registry_source");
    if (
      registrySource &&
      !projectIssue.reference &&
      registryIssue.reference?.repositoryPath !== repository
    ) {
      missing.push("codex_plus_registry_source");
    }
    if (
      manualHold === "true" &&
      (!manualHoldReason ||
        !manualHoldAt ||
        Number.isNaN(Date.parse(manualHoldAt)) ||
        !manualHoldActor)
    ) {
      missing.push("codex_plus_manual_hold_metadata");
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
      githubProjectOwner,
      heartbeatAutomationID,
      heartbeatRrule,
      projectIssue,
      manualHold,
      manualHoldReason,
      manualHoldAt,
      manualHoldActor,
      registrySource,
      registryStatus: "registered",
      registryMissing: [],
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
    const projects = await projectList();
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

  function normalizeBatchID(value) {
    const text = typeof value === "string" ? value.trim() : "";
    return /^[A-Za-z0-9._:-]{1,160}$/u.test(text) ? text : "";
  }

  function batchStorageKey(batchID) {
    return `${BATCH_PREFIX}${batchID}`;
  }

  function isBatchState(value, batchID) {
    return Boolean(
      value &&
      typeof value === "object" &&
      value.schema === BATCH_SCHEMA &&
      value.batchID === batchID &&
      ["running", "complete", "blocked"].includes(value.status) &&
      typeof value.issueURL === "string" &&
      Number.isFinite(value.startedAt) &&
      Number.isFinite(value.updatedAt) &&
      Array.isArray(value.targets) &&
      value.targets.every(target =>
        target &&
        typeof target === "object" &&
        typeof target.threadID === "string" &&
        target.threadID &&
        typeof target.phase === "string" &&
        target.phase
      )
    );
  }

  function readBatch(batchID) {
    let raw;
    try {
      raw = globalThis.localStorage?.getItem(batchStorageKey(batchID));
    } catch {
      return {value: null, error: "batch-state-unavailable"};
    }
    if (!raw) return {value: null, error: ""};
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      return {value: null, error: "batch-state-invalid"};
    }
    return isBatchState(value, batchID)
      ? {value, error: ""}
      : {value: null, error: "batch-state-invalid"};
  }

  function writeBatch(value) {
    try {
      globalThis.localStorage?.setItem(
        batchStorageKey(value.batchID),
        JSON.stringify(value)
      );
      return true;
    } catch {
      return false;
    }
  }

  function readCurrentBatchID() {
    try {
      const value = globalThis.localStorage?.getItem(BATCH_CURRENT_KEY);
      return normalizeBatchID(value);
    } catch {
      return "";
    }
  }

  function writeCurrentBatchID(batchID) {
    try {
      globalThis.localStorage?.setItem(BATCH_CURRENT_KEY, batchID);
      return true;
    } catch {
      return false;
    }
  }

  function batchCounter(value) {
    return {
      denominator: value?.targets?.length ?? 0,
      verified: value?.targets?.filter(
        target => target.identityPhase === "verified"
      ).length ?? 0,
      blocked: value?.targets?.filter(
        target => target.phase === "blocked"
      ).length ?? 0,
      delivered: value?.targets?.filter(
        target => target.phase === "delivered"
      ).length ?? 0,
      unknown: value?.targets?.filter(
        target => target.phase === "unknown"
      ).length ?? 0,
      failed: value?.targets?.filter(
        target => target.phase === "failed"
      ).length ?? 0,
      pending: value?.targets?.filter(
        target => target.phase === "pending" || target.phase === "sending"
      ).length ?? 0,
      consumed: value?.targets?.filter(
        target => target.consumption === "completed"
      ).length ?? 0,
      started: value?.targets?.filter(
        target => target.consumption === "started"
      ).length ?? 0,
    };
  }

  function batchSummary(value) {
    if (!value) return null;
    return {
      schema: value.schema,
      batchID: value.batchID,
      issueURL: value.issueURL,
      label: value.label ?? "",
      status: value.status,
      error: value.error ?? "",
      startedAt: value.startedAt,
      updatedAt: value.updatedAt,
      consumptionTimeoutMs: value.consumptionTimeoutMs,
      ...batchCounter(value),
      targets: (value.targets ?? []).map(target => ({
        threadID: target.threadID,
        title: target.title ?? "",
        projectGroupID: target.projectGroupID ?? "",
        projectName: target.projectName ?? "",
        projectResolution: target.projectResolution ?? "",
        repository: target.repository ?? "",
        cwd: target.cwd ?? "",
        role: target.role ?? "",
        identityPhase: target.identityPhase ?? "",
        error: target.error ?? "",
        phase: target.phase,
        attempts: target.attempts ?? 0,
        key: target.key ?? "",
        marker: target.receipt?.marker ?? "",
        messageReadback: target.receipt?.messageReadback === true,
        receiptKind: target.receipt?.kind ?? "",
        consumption: target.consumption ?? "unknown",
        consumptionError: target.consumptionError ?? "",
        consumedAt: target.consumedAt ?? null,
        turnID: target.consumptionEvidence?.turnID ?? "",
        turnStatus: target.consumptionEvidence?.turnStatus ?? "",
      })),
    };
  }

  function pinnedBatchRows() {
    const section = pinnedSection();
    if (!section.section) return {error: section.reason, rows: []};
    const rows = [...section.section.querySelectorAll(
      "[data-app-action-sidebar-thread-row]"
    )];
    const seen = new Set();
    const result = [];
    for (const row of rows) {
      const threadID = normalizeThreadID(
        row.getAttribute("data-app-action-sidebar-thread-id")
      );
      if (!threadID) return {error: "pinned-row-id-invalid", rows: []};
      if (seen.has(threadID)) {
        return {error: "pinned-row-duplicate", rows: []};
      }
      if (
        row.getAttribute("data-app-action-sidebar-thread-pinned") !== "true"
      ) {
        return {error: "pinned-row-not-marked", rows: []};
      }
      seen.add(threadID);
      result.push({
        threadID,
        title: row.getAttribute(
          "data-app-action-sidebar-thread-title"
        ) ?? "",
      });
    }
    if (result.length === 0) {
      return {error: "pinned-section-empty", rows: []};
    }
    return {error: "", rows: result};
  }

  function batchRecordFromProject(project, thread, cwd, exactRootMatches) {
    const metadata = project?.metadata ?? {};
    const metadataKeys = Object.keys(metadata).filter(
      key => key.startsWith(METADATA_PREFIX)
    );
    const supervisorThreadID = normalizeThreadID(
      metadataValue(metadata, "codex_plus_supervisor_thread_id")
    );
    const repository = normalizeRepository(
      metadataValue(metadata, "codex_plus_repository")
    );
    const githubProjectRaw = metadataValue(
      metadata,
      "codex_plus_github_project"
    );
    const hasGithubProject = Object.prototype.hasOwnProperty.call(
      metadata,
      "codex_plus_github_project"
    );
    const githubProject = hasGithubProject
      ? parseGitHubProject(githubProjectRaw)
      : {reference: null, absenceConfirmed: false, error: ""};
    const githubProjectOwner = metadataValue(
      metadata,
      "codex_plus_github_project_owner"
    );
    const heartbeatAutomationID = metadataValue(
      metadata,
      "codex_plus_heartbeat_automation_id"
    );
    const heartbeatRrule = metadataValue(
      metadata,
      "codex_plus_heartbeat_rrule"
    );
    const projectIssueRaw = metadataValue(
      metadata,
      "codex_plus_project_issue"
    );
    const projectIssue = parseIssueURL(projectIssueRaw);
    const registrySource = metadataValue(
      metadata,
      "codex_plus_registry_source"
    );
    const manualHold = normalizeManualHold(
      metadataValue(metadata, "codex_plus_manual_hold")
    );
    const manualHoldReason = metadataValue(
      metadata,
      "codex_plus_manual_hold_reason"
    );
    const manualHoldAt = metadataValue(
      metadata,
      "codex_plus_manual_hold_at"
    );
    const manualHoldActor = metadataValue(
      metadata,
      "codex_plus_manual_hold_actor"
    );
    const missing = [];
    if (!supervisorThreadID) {
      missing.push("codex_plus_supervisor_thread_id");
    }
    if (!repository) missing.push("codex_plus_repository");
    if (!hasGithubProject || githubProject.error) {
      missing.push("codex_plus_github_project");
    }
    if (
      !githubProject.reference &&
      !/^[A-Za-z0-9-]+$/u.test(githubProjectOwner)
    ) {
      missing.push("codex_plus_github_project_owner");
    }
    if (!heartbeatAutomationID && !heartbeatRrule) {
      missing.push("codex_plus_heartbeat_automation_id_or_rrule");
    }
    if (heartbeatAutomationID &&
      !/^[A-Za-z0-9._-]+$/u.test(heartbeatAutomationID)) {
      missing.push("codex_plus_heartbeat_automation_id");
    }
    if (heartbeatRrule && !/^FREQ=/u.test(heartbeatRrule)) {
      missing.push("codex_plus_heartbeat_rrule");
    }
    if (projectIssue.error) missing.push("codex_plus_project_issue");
    if (!registrySource) missing.push("codex_plus_registry_source");
    if (manualHold === "true" &&
      (!manualHoldReason ||
        !manualHoldAt ||
        Number.isNaN(Date.parse(manualHoldAt)) ||
        !manualHoldActor)) {
      missing.push("codex_plus_manual_hold_metadata");
    }
    const registryMissing = [...new Set(missing)];
    const registryStatus = metadataKeys.length === 0
      ? "unregistered"
      : registryMissing.length === 0
        ? "registered"
        : "partial";
    return {
      projectGroupID: project.id,
      projectName: project.name ?? "",
      supervisorThreadID: thread.id,
      repository: normalizeRepository(thread?.gitInfo?.originUrl),
      roots: [normalizePath(cwd)],
      cwd: normalizePath(cwd),
      githubProject,
      githubProjectOwner: githubProject.reference?.owner ??
        githubProjectOwner,
      heartbeatAutomationID,
      heartbeatRrule,
      projectIssue,
      manualHold,
      manualHoldReason,
      manualHoldAt,
      manualHoldActor,
      registrySource,
      registryStatus,
      registryMissing,
      registryExactRootMatches: exactRootMatches,
      title: thread.name ?? "",
      writer: {
        threadID: thread.id,
        threadSource: thread.threadSource ?? "",
        source: thread.source ?? "",
        parentThreadID: thread.parentThreadId ?? null,
        agentPath: thread.agentPath ?? null,
        status: thread.status?.type ?? "",
        canAcceptDirectInput: thread.canAcceptDirectInput === true,
      },
      batch: true,
    };
  }

  async function batchTargetKey(batchID, target) {
    return `${BATCH_TARGET_PREFIX}${await sha256([
      batchID,
      target.threadID,
      target.projectGroupID,
      target.repository,
    ].join("\n"))}`;
  }

  function batchTargetFailure(row, error, transient = false) {
    return {
      threadID: row.threadID,
      title: row.title,
      role: "",
      identityPhase: "failed",
      projectGroupID: "",
      projectName: "",
      repository: "",
      cwd: "",
      record: null,
      key: "",
      phase: transient ? "pending" : "blocked",
      error,
      attempts: transient ? 0 : 1,
      nextAttemptAt: transient ? Date.now() + BATCH_RETRY_MS : 0,
      receipt: null,
      task: null,
      message: "",
      consumption: "unknown",
      consumptionError: "",
      consumptionEvidence: null,
      consumedAt: null,
    };
  }

  async function verifyBatchTarget(row, projects) {
    let thread;
    try {
      thread = await threadRead(row.threadID);
    } catch (error) {
      return {
        error: error instanceof Error
          ? error.message
          : "thread-read-failed",
        transient: true,
      };
    }
    if (normalizeThreadID(thread?.id) !== row.threadID) {
      return {error: "thread-id-mismatch", transient: false};
    }
    if (thread?.section?.name !== SECTION_HEADING) {
      return {error: "thread-section-not-pinned", transient: false};
    }
    if (typeof thread?.name !== "string" || !MANAGER_TITLE.test(thread.name)) {
      return {error: "thread-not-manager", transient: false};
    }
    if (thread?.canAcceptDirectInput !== true) {
      return {error: "thread-not-ready", transient: false};
    }
    if (thread?.status?.type === "systemError") {
      return {error: "thread-system-error", transient: false};
    }
    const sourceText =
      `${thread?.threadSource ?? ""} ${thread?.source ?? ""}`
        .toLowerCase();
    if (
      thread?.parentThreadId ||
      thread?.agentPath ||
      /subagent|guardian_review|child_agent|thread_spawn|spawn_agent/u
        .test(sourceText)
    ) {
      return {error: "thread-not-top-level", transient: false};
    }
    const cwd = normalizePath(thread?.cwd);
    if (!cwd) return {error: "thread-cwd-missing", transient: false};
    const repository = normalizeRepository(thread?.gitInfo?.originUrl);
    if (!repository) {
      return {error: "thread-repository-missing", transient: false};
    }
    const exact = projects.filter(project =>
      projectRoots(project).includes(cwd)
    );
    if (exact.length === 0) {
      return {error: "project-group-missing", transient: false};
    }
    const threadProjectID = normalizeThreadID(thread?.projectId);
    let project = null;
    let resolution = "";
    if (threadProjectID) {
      const byID = projects.filter(candidate =>
        normalizeThreadID(candidate?.id) === threadProjectID
      );
      if (byID.length !== 1 || !projectRoots(byID[0]).includes(cwd)) {
        return {error: "thread-project-mismatch", transient: false};
      }
      project = byID[0];
      resolution = "thread-project-id";
    } else if (exact.length === 1) {
      project = exact[0];
      resolution = "exact-root";
    } else {
      const metadataMatches = exact.filter(candidate =>
        normalizeThreadID(metadataValue(
          candidate?.metadata,
          "codex_plus_supervisor_thread_id"
        )) === row.threadID
      );
      if (metadataMatches.length === 1) {
        project = metadataMatches[0];
        resolution = "metadata-supervisor";
      } else {
        const nameMatches = exact.filter(candidate =>
          projectNameKey(candidate?.name) === projectNameKey(cwd)
        );
        if (nameMatches.length !== 1) {
          return {error: "project-group-ambiguous", transient: false};
        }
        project = nameMatches[0];
        resolution = "exact-root-project-name";
      }
    }
    const registeredThreadID = normalizeThreadID(metadataValue(
      project?.metadata,
      "codex_plus_supervisor_thread_id"
    ));
    if (registeredThreadID && registeredThreadID !== row.threadID) {
      return {error: "project-registry-mismatch", transient: false};
    }
    const registeredRepository = normalizeRepository(metadataValue(
      project?.metadata,
      "codex_plus_repository"
    ));
    if (registeredRepository && registeredRepository !== repository) {
      return {error: "project-repository-mismatch", transient: false};
    }
    return {
      error: "",
      transient: false,
      target: {
        threadID: row.threadID,
        title: thread.name,
        role: "manager",
        roleEvidence: "official-manager-title",
        identityPhase: "verified",
        projectGroupID: project.id,
        projectName: project.name ?? "",
        projectResolution: resolution,
        repository,
        cwd,
        record: batchRecordFromProject(
          project,
          thread,
          cwd,
          exact.length
        ),
        key: "",
        phase: "pending",
        error: "",
        attempts: 0,
        nextAttemptAt: 0,
        receipt: null,
        task: null,
        message: "",
        consumption: "unknown",
        consumptionError: "",
        consumptionEvidence: null,
        consumedAt: null,
      },
    };
  }

  async function buildBatchTargets() {
    const pinned = pinnedBatchRows();
    if (pinned.error) {
      return {error: pinned.error, targets: []};
    }
    let projects;
    try {
      projects = await projectList();
    } catch (error) {
      return {
        error: "project-list-unavailable",
        detail: error instanceof Error ? error.message : String(error),
        targets: [],
      };
    }
    const targets = [];
    for (const row of pinned.rows) {
      const verified = await verifyBatchTarget(row, projects);
      if (verified.error) {
        targets.push(batchTargetFailure(
          row,
          verified.error,
          verified.transient
        ));
      } else {
        targets.push(verified.target);
      }
    }
    const byProject = new Map();
    for (const target of targets) {
      if (target.identityPhase !== "verified") continue;
      const values = byProject.get(target.projectGroupID) ?? [];
      values.push(target);
      byProject.set(target.projectGroupID, values);
    }
    for (const values of byProject.values()) {
      if (values.length < 2) continue;
      for (const target of values) {
        target.phase = "blocked";
        target.error = "duplicate-supervisor";
      }
    }
    return {error: "", targets};
  }

  function batchCoverage(target, batch) {
    return {
      scope: "installed-pinned-section",
      complete: true,
      anyPinned: true,
      allUnpinned: false,
      observations: [{
        windowId,
        pinned: true,
        evidence: "pinned-row",
        observedAt: batch.startedAt,
        live: true,
      }],
      snapshot: {
        threadID: target.threadID,
        projectGroupID: target.projectGroupID,
      },
    };
  }

  async function buildBatchTask(target, batch, generation) {
    const task = await buildTask(
      target.record,
      "pin",
      batchCoverage(target, batch),
      {
        generation,
        transitionID: `batch-${batch.batchID}-g${generation}`,
      }
    );
    task.idempotencyKey = target.key;
    task.observedAt = new Date(batch.startedAt).toISOString();
    task.batch = {
      schema: BATCH_SCHEMA,
      batchID: batch.batchID,
      targetKey: target.key,
      issueURL: batch.issueURL,
      label: batch.label ?? "",
      startedAt: batch.startedAt,
      index: batch.targets.findIndex(item =>
        item.threadID === target.threadID
      ) + 1,
      total: batch.targets.length,
    };
    task.writer = target.record.writer;
    task.registry = {
      status: target.record.registryStatus,
      missing: target.record.registryMissing,
      exactRootMatches: target.record.registryExactRootMatches,
    };
    return task;
  }

  function batchLifecycleState(target, task, message, generation) {
    const current = readLifecycle(target.projectGroupID);
    const previous = current.value;
    return {
      schema: LIFECYCLE_SCHEMA,
      projectGroupID: target.projectGroupID,
      generation,
      transitionID: `batch-${target.key.slice(-12)}-g${generation}`,
      action: "pin",
      factRevision: task.factRevision,
      key: target.key,
      message,
      task,
      phase: "sending",
      at: Date.now(),
      receipt: null,
      error: "",
      batchID: target.batchID ?? "",
      history: previous
        ? [...(previous.history ?? []), compactTransition(previous)]
          .slice(-LIFECYCLE_HISTORY_LIMIT)
        : [],
    };
  }

  async function dispatchBatchTarget(batch, target, projects) {
    if (target.phase !== "pending" && target.phase !== "sending") return;
    const now = Date.now();
    if (target.phase === "pending" &&
      Number(target.nextAttemptAt ?? 0) > now) {
      return;
    }
    const pinned = pinnedBatchRows();
    if (pinned.error ||
      !pinned.rows.some(row => row.threadID === target.threadID)) {
      target.phase = "blocked";
      target.error = pinned.error || "target-not-pinned";
      return;
    }
    const row = pinned.rows.find(item => item.threadID === target.threadID);
    const verified = await verifyBatchTarget(row, projects);
    if (verified.error) {
      target.attempts = Number(target.attempts ?? 0) + 1;
      const retry = verified.transient &&
        target.attempts < BATCH_MAX_ATTEMPTS;
      if (retry) {
        target.phase = "pending";
        target.nextAttemptAt = Date.now() + BATCH_RETRY_MS;
        target.error = verified.error;
      } else {
        target.phase = "blocked";
        target.error = verified.error;
      }
      return;
    }
    const hadSnapshot = Boolean(target.projectGroupID);
    if (hadSnapshot && (
      verified.target.projectGroupID !== target.projectGroupID ||
      verified.target.repository !== target.repository ||
      verified.target.cwd !== target.cwd
    )) {
      target.phase = "blocked";
      target.error = "identity-changed-after-snapshot";
      return;
    }
    if (!hadSnapshot) {
      target.projectGroupID = verified.target.projectGroupID;
      target.projectName = verified.target.projectName;
      target.projectResolution = verified.target.projectResolution;
      target.repository = verified.target.repository;
      target.cwd = verified.target.cwd;
      target.role = verified.target.role;
      target.identityPhase = "verified";
      const duplicate = batch.targets.find(item =>
        item !== target &&
        item.projectGroupID === target.projectGroupID &&
        item.identityPhase === "verified"
      );
      if (duplicate) {
        target.phase = "blocked";
        duplicate.phase = "blocked";
        target.error = "duplicate-supervisor";
        duplicate.error = "duplicate-supervisor";
        return;
      }
    }
    target.record = verified.target.record;
    target.identityPhase = "verified";
    target.title = verified.target.title;
    if (!target.key) {
      target.key = await batchTargetKey(batch.batchID, target);
    }
    if (target.phase === "pending") {
      const current = readLifecycle(target.projectGroupID);
      if (current.error) {
        target.phase = "blocked";
        target.error = current.error;
        return;
      }
      const generation = current.value
        ? current.value.generation + 1
        : 1;
      const task = await buildBatchTask(target, batch, generation);
      const message = taskInstructions(task);
      const state = batchLifecycleState(
        target,
        task,
        message,
        generation
      );
      state.batchID = batch.batchID;
      target.batchID = batch.batchID;
      if (!writeLifecycle(target.projectGroupID, state)) {
        target.phase = "blocked";
        target.error = "dispatch-ledger-unavailable";
        return;
      }
      target.task = task;
      target.message = message;
      target.phase = "sending";
      target.at = Date.now();
    }
    if (!target.task || !target.message) {
      target.phase = "blocked";
      target.error = "batch-payload-unavailable";
      return;
    }
    const relay = globalThis.__codexPlusSupervisorRelay;
    if (typeof relay?.deliver !== "function") {
      target.phase = "blocked";
      target.error = "supervisor-relay-unavailable";
      return;
    }
    let result;
    try {
      result = await relay.deliver({
        targetThreadID: target.threadID,
        expectedCWD: target.cwd,
        expectedRepository: target.repository,
        targetProjectGroupID: target.projectGroupID,
        batchID: batch.batchID,
        idempotencyKey: target.key,
        title: `Codex Plus Pinned 单轮任务｜${target.repository}`,
        message: target.message,
        issueURL: batch.issueURL,
      });
    } catch (error) {
      result = {
        status: "unknown",
        error: error instanceof Error
          ? error.message
          : "batch-relay-failed",
        receipt: null,
      };
    }
    const status = result?.status ?? "blocked";
    target.receipt = result?.receipt ?? null;
    target.error = result?.error ?? "";
    target.at = Date.now();
    if (status === "delivered") {
      target.phase = "delivered";
      target.deliveredAt = Date.now();
      target.consumption = target.receipt?.messageReadback === true
        ? "pending"
        : "unknown";
    } else if (status === "unknown") {
      target.phase = "unknown";
      target.deliveredAt = target.receipt?.messageReadback === true
        ? Date.now()
        : 0;
      target.consumption = target.receipt?.messageReadback === true
        ? "pending"
        : "unknown";
    } else if (status === "blocked") {
      target.phase = "blocked";
    } else {
      target.phase = "failed";
    }
    const current = readLifecycle(target.projectGroupID);
    if (current.value) {
      writeLifecycle(target.projectGroupID, {
        ...current.value,
        phase: target.phase === "delivered" ? "sent" : target.phase,
        at: Date.now(),
        receipt: target.receipt,
        error: target.error,
      });
    }
  }

  async function turnsList(threadID, limit = 20) {
    const result = await appServerRequest("thread/turns/list", {
      threadId: threadID,
      limit,
    });
    return Array.isArray(result?.data) ? result.data : [];
  }

  function itemContainsMarker(item, marker) {
    if (!item || !marker) return false;
    if (item.type !== "userMessage") return false;
    return (item.content ?? []).some(
      part => typeof part?.text === "string" &&
        part.text.includes(marker)
    );
  }

  function turnHasAgentMessage(turn) {
    return (turn?.items ?? []).some(item => item.type === "agentMessage");
  }

  function turnMarker(turns, marker) {
    for (const turn of turns ?? []) {
      if ((turn?.items ?? []).some(item =>
        itemContainsMarker(item, marker)
      )) {
        return turn;
      }
    }
    return null;
  }

  async function checkBatchConsumption(batch, target) {
    if (target.consumption !== "pending") return;
    const marker = target.receipt?.marker;
    const deliveredAt = Number(target.deliveredAt ?? 0);
    if (!marker || !deliveredAt) {
      target.consumption = "unknown";
      target.consumptionError = "marker-or-delivery-time-missing";
      return;
    }
    let turns;
    try {
      turns = await turnsList(target.threadID, 20);
    } catch (error) {
      target.consumptionError = error instanceof Error
        ? error.message
        : "turns-list-failed";
      return;
    }
    const turn = turnMarker(turns, marker);
    if (turn) {
      const completed = turn.status === "completed" ||
        turnHasAgentMessage(turn);
      target.consumption = completed ? "completed" : "started";
      target.consumptionError = "";
      target.consumedAt = Date.now();
      target.consumptionEvidence = {
        turnID: turn.id ?? "",
        turnStatus: turn.status ?? "",
        agentMessage: turnHasAgentMessage(turn),
      };
      return;
    }
    const timeout = Number(
      batch.consumptionTimeoutMs ?? BATCH_CONSUMPTION_TIMEOUT_MS
    );
    if (Date.now() - deliveredAt >= timeout) {
      target.consumption = "unknown";
      target.consumptionError = "consumption-timeout";
    }
  }

  async function runBatchLocked(batch) {
    if (batch.status !== "running") return batchSummary(batch);
    let projects;
    try {
      projects = await projectList();
    } catch (error) {
      batch.error = "project-list-unavailable";
      batch.updatedAt = Date.now();
      lastBatchError = error instanceof Error
        ? error.message
        : String(error);
      writeBatch(batch);
      return batchSummary(batch);
    }
    for (const target of batch.targets) {
      if (disposed) break;
      if (target.phase === "pending" || target.phase === "sending") {
        await dispatchBatchTarget(batch, target, projects);
      }
      if (
        (target.phase === "delivered" || target.phase === "unknown") &&
        target.consumption === "pending"
      ) {
        await checkBatchConsumption(batch, target);
      }
      batch.updatedAt = Date.now();
      if (!writeBatch(batch)) {
        lastBatchError = "batch-state-write-failed";
        break;
      }
    }
    const pending = batch.targets.some(target =>
      target.phase === "pending" || target.phase === "sending"
    );
    const consuming = batch.targets.some(target =>
      (target.phase === "delivered" || target.phase === "unknown") &&
      target.consumption === "pending"
    );
    if (!pending && !consuming) batch.status = "complete";
    batch.error = lastBatchError;
    batch.updatedAt = Date.now();
    writeBatch(batch);
    return batchSummary(batch);
  }

  async function withBatchLock(batchID, callback) {
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request !== "function") {
      return {error: "batch-lock-unavailable"};
    }
    try {
      return await locks.request(
        `${BATCH_PREFIX}lock.${batchID}`,
        {mode: "exclusive"},
        callback
      );
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : "batch-lock-failed",
      };
    }
  }

  async function startBatch(options = {}) {
    const batchID = normalizeBatchID(options?.batchID);
    const issue = parseIssueURL(options?.issueURL);
    if (!batchID || issue.error || !issue.reference) {
      return {
        schema: BATCH_SCHEMA,
        batchID,
        status: "blocked",
        error: "batch-invalid",
      };
    }
    if (batchRunPromise) return batchRunPromise;
    const timeout = Number(options?.consumptionTimeoutMs);
    const consumptionTimeoutMs = Number.isFinite(timeout)
      ? Math.min(Math.max(timeout, 1_000), 24 * 60 * 60_000)
      : BATCH_CONSUMPTION_TIMEOUT_MS;
    batchRunPromise = withBatchLock(batchID, async () => {
      const existing = readBatch(batchID);
      if (existing.error) {
        return {
          schema: BATCH_SCHEMA,
          batchID,
          status: "blocked",
          error: existing.error,
        };
      }
      let batch = existing.value;
      if (batch) {
        if (batch.issueURL && batch.issueURL !== issue.reference.url) {
          return {
            ...batchSummary(batch),
            status: "blocked",
            error: "batch-idempotency-conflict",
          };
        }
        if (batch.status === "running") return runBatchLocked(batch);
        if (batch.status === "complete") return batchSummary(batch);
      }
      if (!batch || (batch.status === "blocked" &&
        batch.targets.length === 0)) {
        const built = await buildBatchTargets();
        const now = Date.now();
        batch = {
          schema: BATCH_SCHEMA,
          batchID,
          issueURL: issue.reference.url,
          label: typeof options?.label === "string"
            ? options.label.trim().slice(0, 200)
            : "",
          status: built.error ? "blocked" : "running",
          error: built.error || "",
          startedAt: now,
          updatedAt: now,
          consumptionTimeoutMs,
          windowId,
          targets: built.targets,
        };
        if (!writeBatch(batch)) {
          return {
            schema: BATCH_SCHEMA,
            batchID,
            status: "blocked",
            error: "batch-state-write-failed",
          };
        }
        writeCurrentBatchID(batchID);
        if (batch.status === "blocked") return batchSummary(batch);
      }
      return runBatchLocked(batch);
    }).finally(() => {
      batchRunPromise = null;
    });
    const result = await batchRunPromise;
    return result?.error === "batch-lock-unavailable" ||
      result?.error === "batch-lock-failed"
      ? {
        schema: BATCH_SCHEMA,
        batchID,
        status: "blocked",
        error: result.error,
      }
      : result;
  }

  async function resumeCurrentBatch() {
    if (batchRunPromise) return batchRunPromise;
    const batchID = readCurrentBatchID();
    if (!batchID) return null;
    const current = readBatch(batchID);
    if (current.error || !current.value) return current.error || null;
    if (current.value.status !== "running") {
      return batchSummary(current.value);
    }
    batchRunPromise = withBatchLock(batchID, () => {
      const fresh = readBatch(batchID);
      if (fresh.error || !fresh.value) {
        return fresh.error || null;
      }
      return runBatchLocked(fresh.value);
    }).finally(() => {
      batchRunPromise = null;
    });
    return batchRunPromise;
  }

  function batchStatus() {
    const batchID = readCurrentBatchID();
    if (!batchID) return null;
    const current = readBatch(batchID);
    return batchSummary(current.value);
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

  function taskInstructions(task) {
    if (task.batch) {
      const holdLine = task.heartbeat.manualHold === "true"
        ? "manual_hold=true：heartbeat 保持或核回 PAUSED，禁止清除人工暂停标记。"
        : task.heartbeat.manualHold === "false"
          ? "manual_hold=false：可按本任务期望状态处理。"
          : "manual_hold=unknown：本批次不把它作为投递门禁，但 heartbeat 保持现状，不恢复、不创建、不暂停、不清除；先核登记并在回复中报告 unknown。";
      return [
        "[Codex Plus｜Pinned 主管批量单轮任务]",
        "你是本项目组唯一主管。这是 Codex Plus 从当前安装版 Pinned 区发起的一次性单轮任务；页面只完成投递和 marker 读回，不代表你已经消费、Project 或 heartbeat 已变化、业务已验收。",
        "先核本项目唯一原 Issue、当前 writer、暂停／unknown、共享现场和本岗位规则，再按现有规则办理一轮。部门主管按部门规则；项目组主管按 Pin 驱动规则。",
        "本批次只把 manual_hold 从投递前置门禁移除，不删除、不改写、不伪造 manual_hold 及其 reason、time、actor。",
        holdLine,
        "只复用现有 Project、Issue、专员和 heartbeat；没有完整登记时 fail closed 并报告缺口，不猜、不建第二个 Project、Issue、专员或 automation。Project 和 heartbeat 的写入仍只由你通过官方入口完成。",
        "回写本项目原 Issue／PR（没有登记时写清缺口）；batch.issueURL 只作本批次溯源，不替代你的原案，也不要只留在聊天。同一 targetKey 已处理过时先查当前状态，不重复创建或发送。",
        "机器字段：requestedDesiredState 指 heartbeat，boardDesiredState 指 Project；registry.status 不是 registered 时只报告缺口，不代写 metadata。",
        "```json",
        JSON.stringify(task, null, 2),
        "```",
        "回复时请使用说人话技能，重新格式化。",
      ].join("\n");
    }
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
      : task.heartbeat.manualHold === "false"
        ? "manual_hold=false：没有人工暂停，可按本任务期望状态处理。"
        : "manual_hold=unknown：heartbeat 保持原状，不恢复、不创建、不暂停、不清除；先核登记并报告 unknown。";
    return [
      "[Codex Plus｜项目组 Pin 任务]",
      "你是本项目组唯一主管。页面只完成投递，不代表 Project、Issue、heartbeat 或列已创建、已启用或已接受。",
      "先核唯一原 Issue、项目组登记、当前 writer、暂停、unknown 和共享现场，再按结构任务办理；不得新建第二专员、automation、窗口或 release writer。",
      "任何动作都不得删除 Project、Issue、评论、列或 heartbeat 配置；只做创建、复用、补齐和暂停。",
      "Project：githubProject.reference 存在则复用；absenceConfirmed=true 时按 githubProject.owner 创建或复用唯一 Project。Pin 设置 Backlog / Todo / In progress / In review / Done 五列；Issue 关闭原因留在 state_reason，不把 Not planned、Duplicate 做成工作列。",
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
    if (
      value.schema !== LIFECYCLE_SCHEMA ||
      value.projectGroupID !== projectGroupID ||
      !Number.isInteger(value.generation) ||
      value.generation < 1 ||
      (value.action !== "pin" && value.action !== "unpin") ||
      typeof value.factRevision !== "string" ||
      typeof value.key !== "string" ||
      !value.key ||
      typeof value.message !== "string" ||
      typeof value.phase !== "string" ||
      !Array.isArray(value.history)
    ) {
      return false;
    }
    if (
      !value.message &&
      value.legacyUnverified !== true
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
      expectedCWD: normalizePath(thread?.cwd),
      expectedRepository: record.repository,
      ...(task.batch
        ? {
          targetProjectGroupID: record.projectGroupID,
          batchID: task.batch.batchID,
        }
        : {}),
      idempotencyKey: task.idempotencyKey,
      title: task.action === "unpin"
        ? `Codex Plus 项目组 Unpin 任务｜${record.repository}`
        : task.batch
          ? `Codex Plus Pinned 单轮任务｜${record.repository}`
          : `Codex Plus 项目组 Pin 任务｜${record.repository}`,
      message,
      issueURL: task.batch?.issueURL ||
        record.projectIssue?.url ||
        record.registrySource,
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
    const registryStatus = record.registryStatus ?? "registered";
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
        : record.manualHold === "false"
          ? "ACTIVE"
          : "UNCHANGED";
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
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      repository: record.repository,
      requestedDesiredState: heartbeatDesiredState,
      unionPinned: action === "pin",
      windowObservationSet: coverage.observations,
      coverage: coverage.complete ? "complete" : "partial",
      coverageScope: coverage.scope,
      factRevision: revision,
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
      githubProject: {
        reference: record.githubProject.reference,
        absenceConfirmed: record.githubProject.absenceConfirmed,
        owner: record.githubProject.reference?.owner ??
          record.githubProjectOwner,
        creationAllowed: registryStatus === "registered" &&
          record.githubProject.absenceConfirmed === true,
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
        mode: registryStatus === "registered"
          ? "create-or-reuse"
          : "report-gap",
      },
      registryWriteback: {
        projectKey: "codex_plus_github_project",
        projectIssueKey: "codex_plus_project_issue",
        heartbeatAutomationIDKey: "codex_plus_heartbeat_automation_id",
        mode: action === "pin" &&
          registryStatus === "registered"
          ? "write-after-readback"
          : "preserve",
      },
      execution: {
        mode: "direct-or-single-specialist",
        specialistLimit: 1,
      },
      boardDesiredState: registryStatus === "registered"
        ? "CREATE_OR_REUSE"
        : "REUSE_ONLY",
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
      message: taskInstructions(task),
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
      void resumeCurrentBatch().catch(error => {
        lastBatchError = error instanceof Error
          ? error.message
          : String(error ?? "batch-resume-failed");
      });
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
      batchError: lastBatchError,
      batch: batchStatus(),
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
    startBatch,
    resumeBatch: resumeCurrentBatch,
    batchStatus,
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
