;(() => {
  const VERSION = 1;
  const PROTOCOL = 1;
  const SECTION_HEADING = "Pinned";
  const STORAGE_PREFIX = "codex-plus.pin-board.v1.";
  const WINDOW_PREFIX = `${STORAGE_PREFIX}window.`;
  const WINDOW_STORAGE_KEY = "codex-plus.pin-board.window-id.v1";
  const WINDOW_TTL_MS = 15_000;
  const TICK_MS = 5_000;
  const RETRY_MS = 15_000;
  const DEBOUNCE_MS = 250;
  const REGISTRY_CACHE_MS = 5_000;
  const READBACK_ATTEMPTS = 4;
  const READBACK_DELAY_MS = 250;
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
    const now = Date.now();
    const observations = Object.values(store.windows)
      .map(record => ({
        ...record,
        live: now - record.observedAt <= WINDOW_TTL_MS,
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
    const holdLine = task.heartbeat.manualHold === "true"
      ? "manual_hold=true：heartbeat 只能保持或核回 PAUSED，禁止清除人工暂停标记。"
      : task.heartbeat.manualHold === "false"
        ? "manual_hold=false：没有人工暂停，可按本任务期望状态处理。"
        : task.action === "unpin"
          ? "manual_hold=unknown：不得恢复 heartbeat；若当前 ACTIVE，按 Unpin 置 PAUSED；若已 PAUSED，保持并核回 unknown，不写人工标记。"
          : "manual_hold=unknown：禁止恢复 heartbeat；只核回当前状态和缺失标记。";
    return [
      "[Codex Plus｜项目组 Pin 任务]",
      "你是本项目组唯一主管。页面只完成投递，不代表 Project、Issue、heartbeat 或列已创建、已启用或已接受。",
      "先核唯一原 Issue、项目组登记、当前 writer、暂停、unknown 和共享现场，再按结构任务办理；不得新建第二专员、automation、窗口或 release writer。",
      "任何动作都不得删除 Project、Issue、评论、列或 heartbeat 配置；只做创建、复用、补齐和暂停。",
      "Project：githubProject.reference 存在则复用；absenceConfirmed=true 时按 githubProject.owner 创建或复用唯一 Project。Pin 设置 Backlog / Todo / In progress / In review / Done 五列；Issue 关闭原因留在 state_reason，不把 Not planned、Duplicate 做成工作列。",
      "Issue：projectIssue.reference 存在则复用；否则创建或复用唯一项目 Issue，使用本任务 idempotencyKey 的稳定标记；重试不得再建第二个项目 Issue。",
      "登记回写：Project 和项目 Issue 创建或确认后，用官方项目组 metadata 入口写回 githubProject.reference（`owner#number`）与 Project Issue URL 并读回；只补这两个引用，不清 manual_hold。官方没有 metadata 写入口时报告缺口，不手改文件。",
      "执行：按项目规则直接执行或只创建一个专员；不得建第二专员。",
      "heartbeat：automationID 存在则复用；只有 createAllowed=true 时才可按 heartbeat.rrule 创建一个；其余情况（含 Unpin 或 manual_hold 非 false）不得创建，也不得改已有频率、另建第二个 automation 或删除配置。",
      holdLine,
      "Unpin：只把没有 manual_hold 的 heartbeat 置为 PAUSED；Project、Issue、评论、历史卡片和 heartbeat 配置全部保留，不删除用户数据。",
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

  function dispatchStorageKey(projectGroupID) {
    return `${STORAGE_PREFIX}dispatch.${projectGroupID}`;
  }

  function readDispatch(projectGroupID) {
    try {
      const raw = globalThis.localStorage?.getItem(
        dispatchStorageKey(projectGroupID)
      );
      if (!raw) return null;
      const value = JSON.parse(raw);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function writeDispatch(projectGroupID, value) {
    try {
      globalThis.localStorage?.setItem(
        dispatchStorageKey(projectGroupID),
        JSON.stringify(value)
      );
      return true;
    } catch {
      return false;
    }
  }

  async function readTurnClientID(threadID, turnID, clientUserMessageID) {
    for (let attempt = 0; attempt < READBACK_ATTEMPTS; attempt += 1) {
      try {
        const result = await appServerRequest("thread/items/list", {
          threadId: threadID,
          turnId: turnID,
          limit: 100,
        });
        const found = (result?.data ?? []).some(entry => {
          const item = entry?.item;
          return item?.type === "userMessage" &&
            item.clientId === clientUserMessageID;
        });
        if (found) return true;
      } catch {
        // A transient read failure remains an unconfirmed receipt.
      }
      if (attempt + 1 < READBACK_ATTEMPTS) {
        await new Promise(resolve => setTimeout(
          resolve,
          READBACK_DELAY_MS
        ));
      }
    }
    return false;
  }

  async function readQueuedClientID(threadID, clientUserMessageID) {
    for (let attempt = 0; attempt < READBACK_ATTEMPTS; attempt += 1) {
      try {
        let cursor = null;
        for (let page = 0; page < 100; page += 1) {
          const result = await appServerRequest("thread/queue/list", {
            threadId: threadID,
            ...(cursor ? {cursor} : {}),
          });
          const found = (result?.data ?? []).some(
            entry => entry?.clientUserMessageId === clientUserMessageID
          );
          if (found) return true;
          cursor = result?.nextCursor ?? null;
          if (!cursor) break;
        }
      } catch {
        // A transient read failure remains an unconfirmed receipt.
      }
      if (attempt + 1 < READBACK_ATTEMPTS) {
        await new Promise(resolve => setTimeout(
          resolve,
          READBACK_DELAY_MS
        ));
      }
    }
    return false;
  }

  async function sendTask(record, task, thread) {
    const input = [{
      type: "text",
      text: taskInstructions(task),
      text_elements: [],
    }];
    const active = thread?.status?.type === "active";
    if (active) {
      const result = await appServerRequest("thread/queue/add", {
        threadId: record.supervisorThreadID,
        input,
        clientUserMessageId: task.idempotencyKey,
      });
      const queuedSubmission = result?.queuedSubmission;
      if (!queuedSubmission?.id) {
        return {
          phase: "unknown",
          error: "queue_receipt_missing",
          receipt: null,
        };
      }
      const readback = await readQueuedClientID(
        record.supervisorThreadID,
        task.idempotencyKey
      );
      return {
        phase: readback ? "queued" : "unconfirmed",
        error: readback ? "" : "queue_readback_pending",
        receipt: {
          kind: "queue",
          id: queuedSubmission.id,
          clientUserMessageId: task.idempotencyKey,
          readback: readback ? "client-id" : "pending",
        },
      };
    }
    const result = await appServerRequest("turn/start", {
      threadId: record.supervisorThreadID,
      input,
      clientUserMessageId: task.idempotencyKey,
    });
    const turn = result?.turn;
    if (!turn?.id) {
      return {
        phase: "unknown",
        error: "turn_receipt_missing",
        receipt: null,
      };
    }
    const readback = await readTurnClientID(
      record.supervisorThreadID,
      turn.id,
      task.idempotencyKey
    );
    return {
      phase: readback ? "sent" : "unconfirmed",
      error: readback ? "" : "turn_readback_pending",
      receipt: {
        kind: "turn",
        id: turn.id,
        clientUserMessageId: task.idempotencyKey,
        readback: readback ? "client-id" : "pending",
      },
    };
  }

  async function buildTask(record, action, coverage) {
    const revision = await factRevision(record);
    const idempotencyKey =
      `cp-pin-v1:${await sha256([
        record.projectGroupID,
        record.supervisorThreadID,
        action,
        revision,
      ].join("\n"))}`;
    const heartbeatDesiredState = action === "unpin"
      ? "PAUSED"
      : record.manualHold === "true"
        ? "PAUSED"
        : "ACTIVE";
    return {
      schema: "codex-plus.project-pin-board/v1",
      action,
      projectGroupID: record.projectGroupID,
      supervisorThreadID: record.supervisorThreadID,
      repository: record.repository,
      githubProject: {
        reference: record.githubProject.reference,
        absenceConfirmed: record.githubProject.absenceConfirmed,
        owner: record.githubProject.reference?.owner ??
          record.githubProjectOwner,
      },
      heartbeat: {
        automationID: record.heartbeatAutomationID || null,
        rrule: record.heartbeatAutomationID
          ? ""
          : record.heartbeatRrule,
        desiredState: heartbeatDesiredState,
        manualHold: record.manualHold,
        manualHoldReason: record.manualHoldReason,
        manualHoldAt: record.manualHoldAt,
        manualHoldActor: record.manualHoldActor,
        resumeAllowed: action === "pin" &&
          record.manualHold === "false",
        createAllowed: action === "pin" &&
          record.manualHold === "false" &&
          !record.heartbeatAutomationID,
        manualHoldSource: "project-metadata:codex_plus_manual_hold",
      },
      projectIssue: {
        reference: record.projectIssue?.reference ?? null,
        mode: "create-or-reuse",
      },
      registryWriteback: {
        projectKey: "codex_plus_github_project",
        projectIssueKey: "codex_plus_project_issue",
        mode: action === "pin" ? "write-after-readback" : "preserve",
      },
      execution: {
        mode: "direct-or-single-specialist",
        specialistLimit: 1,
      },
      boardDesiredState: action === "pin"
        ? "CREATE_OR_REUSE"
        : "PRESERVE",
      requestedDesiredState: heartbeatDesiredState,
      unionPinned: action === "pin",
      windowObservationSet: coverage.observations,
      coverage: coverage.complete ? "complete" : "partial",
      factRevision: revision,
      idempotencyKey,
      observedAt: new Date().toISOString(),
    };
  }

  async function dispatchTaskLocked(record, action, coverage, thread, force) {
    if (action === "pin" && record.manualHold === "unknown") {
      return {
        phase: "blocked",
        error: "manual_hold_unknown",
        task: null,
        receipt: null,
      };
    }
    const task = await buildTask(record, action, coverage);
    const previous = readDispatch(record.projectGroupID);
    const now = Date.now();
    const same = previous?.key === task.idempotencyKey &&
      previous?.action === action;
    const confirmed =
      previous?.receipt?.readback === "client-id";
    if (
      same &&
      ["sent", "queued", "accepted"].includes(previous.phase) &&
      confirmed
    ) {
      return {
        phase: previous.phase,
        error: "",
        task,
        receipt: previous.receipt ?? null,
        skipped: true,
      };
    }
    if (
      same &&
      [
        "sending",
        "failed",
        "unknown",
        "unconfirmed",
        "sent",
        "queued",
      ].includes(previous.phase) &&
      !force &&
      now - (previous.at ?? 0) < RETRY_MS
    ) {
      return {
        phase: previous.phase,
        error: previous.error ?? "",
        task,
        receipt: previous.receipt ?? null,
        skipped: true,
      };
    }
    const wroteSending = writeDispatch(record.projectGroupID, {
      key: task.idempotencyKey,
      action,
      phase: "sending",
      at: now,
      receipt: null,
      error: "",
    });
    if (!wroteSending) {
      return {
        phase: "blocked",
        error: "dispatch-ledger-unavailable",
        task,
        receipt: null,
        skipped: false,
      };
    }
    try {
      const result = await sendTask(record, task, thread);
      const wroteResult = writeDispatch(record.projectGroupID, {
        key: task.idempotencyKey,
        action,
        phase: result.phase,
        at: Date.now(),
        receipt: result.receipt,
        error: result.error,
      });
      if (!wroteResult) {
        return {
          ...result,
          phase: "unknown",
          error: "dispatch-ledger-write-failed",
          task,
          skipped: false,
        };
      }
      return {
        ...result,
        error: result.error,
        task,
        skipped: false,
      };
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : String(error ?? "");
      writeDispatch(record.projectGroupID, {
        key: task.idempotencyKey,
        action,
        phase: "failed",
        at: Date.now(),
        receipt: null,
        error: message,
      });
      return {
        phase: "failed",
        error: message,
        task,
        receipt: null,
        skipped: false,
      };
    }
  }

  async function dispatchTask(record, action, coverage, thread, force) {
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
    const coverage = windowCoverage(record.projectGroupID);
    if (recordError) {
      coverage.complete = false;
      coverage.reason ||= recordError;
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
        lastError = error instanceof Error
          ? error.message
          : String(error ?? "");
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

  function onPageHide() {
    for (const projectGroupID of registryCache.projects.map(
      record => record.projectGroupID
    )) {
      markWindowLeaving(projectGroupID);
    }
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
