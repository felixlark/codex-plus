(function(root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  root.__codexPlusSupervisorBootstrapFactory = api;
  api.autoInstall(root);
})(typeof globalThis === "object" ? globalThis : this, function(root) {
  const VERSION = 1;
  const SCHEMA = "codex-plus.supervisor-bootstrap/v1";
  const CONTRACT_SCHEMA = "smart-shadow.project-supervisor-bootstrap/v1";
  const STORAGE_PREFIX = "codex-plus.supervisor-bootstrap.v1.";
  const STATE_KEY = `${STORAGE_PREFIX}state`;
  const POLICY_START = "<!-- codex-plus-project-supervisor/v1:start -->";
  const POLICY_END = "<!-- codex-plus-project-supervisor/v1:end -->";
  const POLICY_PROJECT_NAME = "Cabinet";
  const POLICY_REPOSITORY = "smart-shadow/Cabinet";
  const POLICY_PATH = "TEAM.md";
  const POLICY_REF = "origin/main";
  const POLICY_URL =
    "https://github.com/smart-shadow/Cabinet/blob/main/TEAM.md";
  const TICK_MS = 5_000;
  const RETRY_MS = 15_000;
  const REQUEST_TIMEOUT_MS = 15_000;
  const POLICY_TIMEOUT_MS = 30_000;
  const CONTRACT_PLACEHOLDERS = new Set([
    "projectName",
    "projectRoot",
    "repository",
    "policyCommit",
    "policyBlob",
    "policyHash",
    "policySource",
    "supervisorThreadID",
    "heartbeatAutomationID",
  ]);

  function normalizePath(value) {
    const path = typeof value === "string"
      ? value.trim().replace(/\\/gu, "/").replace(/\/+/gu, "/")
      : "";
    return path.length > 1 ? path.replace(/\/+$/u, "") : path;
  }

  function normalizeThreadID(value) {
    if (typeof value !== "string") return "";
    const match =
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu
        .exec(value.trim());
    return match?.[1].toLowerCase() ?? "";
  }

  function normalizeRepository(value) {
    const text = typeof value === "string" ? value.trim() : "";
    const match =
      /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https?:\/\/github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u
        .exec(text);
    if (match && !["." , ".."].includes(match[2])) {
      return `${match[1]}/${match[2]}`;
    }
    const plain = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/u.exec(text);
    return plain && !["." , ".."].includes(plain[2])
      ? `${plain[1]}/${plain[2]}`
      : "";
  }

  function projectRoots(project) {
    return [...new Set((project?.roots ?? [])
      .map(item => normalizePath(
        typeof item === "string" ? item : item?.path
      ))
      .filter(Boolean))];
  }

  function projectName(project) {
    const name = typeof project?.name === "string" ? project.name.trim() : "";
    if (name) return name;
    const roots = projectRoots(project);
    return roots.length ? roots[0].split("/").pop() : "";
  }

  function projectRoot(project, name) {
    const roots = projectRoots(project);
    if (roots.length === 1) return roots[0];
    const named = roots.filter(path =>
      path.split("/").pop().toLowerCase() === name.toLowerCase()
    );
    if (named.length === 1) return named[0];
    throw new Error(
      roots.length ? "project-root-ambiguous" : "project-root-missing"
    );
  }

  function metadataValue(metadata, key) {
    const value = metadata?.[key];
    return typeof value === "string" ? value.trim() : "";
  }

  function placeholderNames(text) {
    return [...new Set(
      [...String(text).matchAll(/\{\{([A-Za-z0-9_]+)\}\}/gu)]
        .map(match => match[1])
    )];
  }

  function validateTemplateText(value, label, requiredPlaceholder) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`${label}-missing`);
    }
    if (/[\r\n]/u.test(value)) throw new Error(`${label}-multiline`);
    const placeholders = placeholderNames(value);
    if (!placeholders.includes(requiredPlaceholder)) {
      throw new Error(`${label}-project-name-placeholder-missing`);
    }
    for (const name of placeholders) {
      if (!CONTRACT_PLACEHOLDERS.has(name)) {
        throw new Error(`${label}-unknown-placeholder:${name}`);
      }
    }
  }

  function validateContract(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("contract-not-object");
    }
    if (value.schema !== CONTRACT_SCHEMA) {
      throw new Error("contract-schema-mismatch");
    }
    const existingProjects = value.scope?.existingProjects;
    if (!["baseline", "backfill"].includes(existingProjects)) {
      throw new Error("contract-existing-projects-invalid");
    }
    const thread = value.thread;
    for (const key of [
      "model",
      "modelProvider",
      "reasoningEffort",
      "serviceTier",
    ]) {
      if (typeof thread?.[key] !== "string" || !thread[key].trim()) {
        throw new Error(`contract-thread-${key}-missing`);
      }
    }
    validateTemplateText(
      thread.titleTemplate,
      "contract-thread-title",
      "projectName"
    );
    const heartbeat = value.heartbeat;
    validateTemplateText(
      heartbeat?.nameTemplate,
      "contract-heartbeat-name",
      "projectName"
    );
    if (
      typeof heartbeat?.rrule !== "string" ||
      !/^FREQ=/u.test(heartbeat.rrule.trim())
    ) {
      throw new Error("contract-heartbeat-rrule-invalid");
    }
    if (!["ACTIVE", "PAUSED"].includes(heartbeat?.status)) {
      throw new Error("contract-heartbeat-status-invalid");
    }
    if (
      !Array.isArray(value.promptLines) ||
      value.promptLines.length === 0 ||
      value.promptLines.some(line =>
        typeof line !== "string" || !line.trim()
      )
    ) {
      throw new Error("contract-prompt-lines-invalid");
    }
    const prompt = value.promptLines.join("\n");
    const placeholders = placeholderNames(prompt);
    if (!placeholders.includes("projectName")) {
      throw new Error("contract-prompt-project-name-placeholder-missing");
    }
    for (const name of placeholders) {
      if (!CONTRACT_PLACEHOLDERS.has(name)) {
        throw new Error(`contract-prompt-unknown-placeholder:${name}`);
      }
    }
    return {
      schema: CONTRACT_SCHEMA,
      scope: {existingProjects},
      thread: {
        titleTemplate: thread.titleTemplate,
        model: thread.model.trim(),
        modelProvider: thread.modelProvider.trim(),
        reasoningEffort: thread.reasoningEffort.trim(),
        serviceTier: thread.serviceTier.trim(),
      },
      heartbeat: {
        nameTemplate: heartbeat.nameTemplate,
        rrule: heartbeat.rrule.trim(),
        status: heartbeat.status,
      },
      promptLines: value.promptLines.slice(),
    };
  }

  function extractContract(markdown) {
    if (typeof markdown !== "string") throw new Error("policy-not-text");
    const starts = markdown.split(POLICY_START).length - 1;
    const ends = markdown.split(POLICY_END).length - 1;
    if (starts !== 1 || ends !== 1) {
      throw new Error("contract-marker-count-invalid");
    }
    const start = markdown.indexOf(POLICY_START) + POLICY_START.length;
    const end = markdown.indexOf(POLICY_END);
    if (end <= start) throw new Error("contract-marker-order-invalid");
    const section = markdown.slice(start, end);
    const blocks = [...section.matchAll(
      /```json\s*\n([\s\S]*?)\n```/gu
    )];
    if (blocks.length !== 1) throw new Error("contract-json-block-count-invalid");
    let parsed;
    try {
      parsed = JSON.parse(blocks[0][1]);
    } catch {
      throw new Error("contract-json-invalid");
    }
    const contract = validateContract(parsed);
    return {
      contract,
      json: JSON.stringify(contract),
      raw: blocks[0][1].trim(),
    };
  }

  function renderText(template, values) {
    return String(template).replace(
      /\{\{([A-Za-z0-9_]+)\}\}/gu,
      (_, name) => {
        if (!Object.prototype.hasOwnProperty.call(values, name)) {
          throw new Error(`template-value-missing:${name}`);
        }
        return String(values[name] ?? "");
      }
    );
  }

  function renderPrompt(policy, values) {
    return policy.promptLines
      .map(line => renderText(line, values))
      .join("\n");
  }

  function bootstrapMarker(projectID) {
    return `[[codex-plus-project-supervisor/v1:${projectID}]]`;
  }

  function decodeBase64(value) {
    const binary = root.atob(String(value ?? ""));
    const bytes = Uint8Array.from(binary, character =>
      character.charCodeAt(0)
    );
    return new TextDecoder().decode(bytes);
  }

  async function sha256(value) {
    const bytes = new TextEncoder().encode(String(value));
    const digest = await root.crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)]
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  function parseTomlString(value) {
    const text = String(value ?? "").trim();
    if (!text) return "";
    if (text.startsWith("\"")) {
      try {
        return JSON.parse(text);
      } catch {
        return text.replace(/^"|"$/gu, "");
      }
    }
    return text;
  }

  function parseAutomationToml(text) {
    const values = {};
    for (const line of String(text).split(/\r?\n/u)) {
      const match = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/u.exec(line);
      if (!match) continue;
      values[match[1]] = parseTomlString(match[2]);
    }
    return {
      id: values.id || "",
      kind: values.kind || "",
      name: values.name || "",
      prompt: values.prompt || "",
      status: values.status || "",
      rrule: values.rrule || "",
      targetThreadId: normalizeThreadID(values.target_thread_id),
    };
  }

  function extractAutomationID(value, depth = 0) {
    if (depth > 8 || value == null) return "";
    if (typeof value === "string") {
      const tags = [
        /<automation_id>\s*([^<\s]+)\s*<\/automation_id>/iu,
        /"automation_id"\s*:\s*"([^"]+)"/u,
        /"automationId"\s*:\s*"([^"]+)"/u,
      ];
      for (const pattern of tags) {
        const match = pattern.exec(value);
        if (match?.[1]) return match[1].trim();
      }
      return "";
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = extractAutomationID(item, depth + 1);
        if (found) return found;
      }
      return "";
    }
    if (typeof value !== "object") return "";
    for (const key of ["automationId", "automation_id"]) {
      if (typeof value[key] === "string" && value[key].trim()) {
        return value[key].trim();
      }
    }
    if (value.automation && typeof value.automation === "object") {
      const found = extractAutomationID(value.automation, depth + 1);
      if (found) return found;
    }
    if (
      typeof value.id === "string" &&
      value.id.trim() &&
      (value.kind === "heartbeat" || value.targetThreadId)
    ) {
      return value.id.trim();
    }
    for (const child of Object.values(value)) {
      const found = extractAutomationID(child, depth + 1);
      if (found) return found;
    }
    return "";
  }

  function mergeMetadata(metadata, patch) {
    return {
      ...(metadata && typeof metadata === "object" ? metadata : {}),
      ...patch,
    };
  }

  function safeError(error) {
    return error instanceof Error ? error.message : String(error ?? "");
  }

  function createAppServerRequest(clientRoot) {
    const pending = new Map();
    let sequence = 0;
    let listenerInstalled = false;
    const ensureListener = () => {
      if (listenerInstalled) return;
      listenerInstalled = true;
      clientRoot.addEventListener("message", event => {
        const data = event?.data;
        if (data?.type !== "mcp-response" || !data.message?.id) return;
        const entry = pending.get(data.message.id);
        if (!entry) return;
        pending.delete(data.message.id);
        clientRoot.clearTimeout(entry.timer);
        if (data.message.error) {
          entry.reject(new Error(
            data.message.error.message || "Codex 页面接口失败"
          ));
        } else {
          entry.resolve(data.message.result ?? {});
        }
      });
    };
    return function request(method, params, options = {}) {
      const bridge = clientRoot.electronBridge;
      if (typeof bridge?.sendMessageFromView !== "function") {
        return Promise.reject(new Error("Codex 页面接口不可用"));
      }
      ensureListener();
      const id =
        `codex-plus-supervisor-bootstrap-${Date.now()}-${++sequence}`;
      return new Promise((resolve, reject) => {
        const timer = clientRoot.setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Codex 页面接口超时：${method}`));
        }, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
        pending.set(id, {resolve, reject, timer});
        Promise.resolve(bridge.sendMessageFromView({
          type: "mcp-request",
          hostId: "local",
          request: {id, method, params},
        })).catch(error => {
          clientRoot.clearTimeout(timer);
          pending.delete(id);
          reject(error);
        });
      });
    };
  }

  function createSupervisorBootstrap({
    request,
    storage = root.localStorage,
    locks = root.navigator?.locks,
    policyLoader = null,
    homeDirectory = null,
    now = Date.now,
    setIntervalFn = root.setInterval?.bind(root),
    clearIntervalFn = root.clearInterval?.bind(root),
  } = {}) {
    if (typeof request !== "function") {
      throw new Error("supervisor bootstrap requires request");
    }
    let started = false;
    let disposed = false;
    let interval = null;
    let scanPromise = null;
    let state = null;
    const runtimeState = {
      version: VERSION,
      schema: SCHEMA,
      started: false,
      ready: false,
      baselineReady: false,
      observed: 0,
      pending: 0,
      provisioned: 0,
      failures: 0,
      lastError: null,
      lastResult: null,
      policy: null,
    };

    function storageError() {
      if (!storage || typeof storage.getItem !== "function" ||
          typeof storage.setItem !== "function") {
        return "storage-unavailable";
      }
      return "";
    }

    function readState() {
      if (state) return state;
      const error = storageError();
      if (error) throw new Error(error);
      const raw = storage.getItem(STATE_KEY);
      if (!raw) {
        state = {
          schema: SCHEMA,
          baselineInitialized: false,
          policyMode: null,
          baseline: [],
          projects: {},
        };
        return state;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error("bootstrap-state-invalid");
      }
      if (
        !parsed ||
        parsed.schema !== SCHEMA ||
        typeof parsed.baselineInitialized !== "boolean" ||
        !(
          parsed.policyMode === null ||
          parsed.policyMode === undefined ||
          ["baseline", "backfill"].includes(parsed.policyMode)
        ) ||
        !Array.isArray(parsed.baseline) ||
        !parsed.projects ||
        typeof parsed.projects !== "object" ||
        Array.isArray(parsed.projects)
      ) {
        throw new Error("bootstrap-state-invalid");
      }
      state = parsed;
      if (state.policyMode === undefined) state.policyMode = null;
      return state;
    }

    function writeState() {
      const error = storageError();
      if (error) throw new Error(error);
      storage.setItem(STATE_KEY, JSON.stringify(state));
    }

    function projectState(projectID) {
      return state.projects[projectID] ?? null;
    }

    function updateProjectState(projectID, patch) {
      state.projects[projectID] = {
        ...(state.projects[projectID] ?? {}),
        ...patch,
        updatedAt: now(),
      };
      writeState();
    }

    async function requestChecked(method, params, options) {
      const result = await request(method, params, options);
      if (result?.isError === true) {
        const text = Array.isArray(result.content)
          ? result.content
            .map(item => typeof item?.text === "string" ? item.text : "")
            .filter(Boolean)
            .join("\n")
          : "";
        throw new Error(text || `${method}-failed`);
      }
      return result;
    }

    async function commandExec(command, options = {}) {
      const result = await requestChecked("command/exec", {
        command,
        cwd: options.cwd ?? null,
        env: options.env ?? null,
        timeoutMs: options.timeoutMs ?? POLICY_TIMEOUT_MS,
        outputBytesCap: options.outputBytesCap ?? 64 * 1024,
      }, {timeoutMs: (options.timeoutMs ?? POLICY_TIMEOUT_MS) + 5_000});
      if (result.exitCode !== 0) {
        throw new Error(
          `command-failed:${command[0]}:${String(result.stderr ?? "").trim()}`
        );
      }
      return result.stdout ?? "";
    }

    async function listProjects() {
      const projects = [];
      let cursor = null;
      do {
        const page = await requestChecked("project/list", {
          cursor,
          limit: 100,
        });
        if (!Array.isArray(page?.data)) {
          throw new Error("project-list-format-invalid");
        }
        projects.push(...page.data);
        cursor = page.nextCursor ?? null;
      } while (cursor);
      return projects;
    }

    async function projectRead(projectID) {
      const result = await requestChecked("project/read", {projectId: projectID});
      const project = result?.project ?? result;
      if (!project?.id) {
        throw new Error("project-read-missing");
      }
      return project;
    }

    async function threadRead(threadID) {
      const result = await requestChecked("thread/read", {
        threadId: threadID,
        includeTurns: false,
      });
      if (!result?.thread?.id) throw new Error("thread-read-missing");
      return result.thread;
    }

    async function threadList(params) {
      const values = [];
      let cursor = null;
      do {
        const page = await requestChecked("thread/list", {
          ...params,
          cursor,
          limit: params.limit ?? 100,
        });
        if (!Array.isArray(page?.data)) {
          throw new Error("thread-list-format-invalid");
        }
        values.push(...page.data);
        cursor = page.nextCursor ?? null;
      } while (cursor);
      return values;
    }

    async function turnsList(threadID) {
      const result = await requestChecked("thread/turns/list", {
        threadId: threadID,
        limit: 100,
      });
      return Array.isArray(result?.data) ? result.data : [];
    }

    async function readHomeDirectory() {
      if (typeof homeDirectory === "function") {
        const value = await homeDirectory();
        if (typeof value === "string" && value.trim()) return value.trim();
        throw new Error("home-directory-missing");
      }
      const result = await requestChecked("config/read", {
        includeLayers: true,
      });
      const userLayer = result?.layers?.find(layer =>
        layer?.name?.type === "user" &&
        typeof layer.name.file === "string"
      );
      const match = /^(\/(?:Users|home)\/[^/]+)\/\.codex\/config\.toml$/u
        .exec(userLayer?.name?.file ?? "");
      if (!match) throw new Error("home-directory-missing");
      return match[1];
    }

    async function remoteRepositoryFromRoot(path) {
      try {
        const output = await commandExec(
          ["/usr/bin/git", "-C", path, "remote", "get-url", "origin"],
          {timeoutMs: 10_000}
        );
        return normalizeRepository(output.trim());
      } catch {
        return "";
      }
    }

    async function cabinetRoot(projects) {
      const candidates = new Set();
      for (const project of projects ?? []) {
        const name = projectName(project);
        const roots = projectRoots(project);
        for (const path of roots) {
          if (
            name.toLowerCase() === POLICY_PROJECT_NAME.toLowerCase() ||
            path.split("/").pop().toLowerCase() ===
              POLICY_PROJECT_NAME.toLowerCase()
          ) {
            candidates.add(path);
          }
        }
      }
      if (candidates.size === 0) {
        const home = await readHomeDirectory();
        candidates.add(`${home}/Documents/${POLICY_PROJECT_NAME}`);
      }
      const verified = [];
      for (const path of candidates) {
        if (await remoteRepositoryFromRoot(path) === POLICY_REPOSITORY) {
          verified.push(path);
        }
      }
      if (verified.length !== 1) {
        throw new Error(
          verified.length
            ? "policy-project-root-ambiguous"
            : "policy-project-root-missing"
        );
      }
      return verified[0];
    }

    async function loadPolicy(projects) {
      const path = await cabinetRoot(projects);
      await commandExec(
        ["/usr/bin/git", "-C", path, "fetch", "--quiet", "origin", "main"],
        {
          timeoutMs: 30_000,
          env: {GIT_TERMINAL_PROMPT: "0"},
        }
      );
      const [commitRaw, blobRaw] = await Promise.all([
        commandExec(
          ["/usr/bin/git", "-C", path, "rev-parse", POLICY_REF],
          {timeoutMs: 10_000, outputBytesCap: 4_096}
        ),
        commandExec(
          ["/usr/bin/git", "-C", path, "rev-parse", `${POLICY_REF}:${POLICY_PATH}`],
          {timeoutMs: 10_000, outputBytesCap: 4_096}
        ),
      ]);
      const content = await commandExec(
        ["/usr/bin/git", "-C", path, "show", `${POLICY_REF}:${POLICY_PATH}`],
        {timeoutMs: 20_000, outputBytesCap: 4_000_000}
      );
      const parsed = extractContract(content);
      const policyHash = await sha256(content);
      const templateHash = await sha256(parsed.json);
      return {
        contract: parsed.contract,
        commit: commitRaw.trim(),
        blob: blobRaw.trim(),
        contentHash: policyHash,
        templateHash,
        sourceURL: `https://github.com/smart-shadow/Cabinet/commit/${
          commitRaw.trim()
        }`,
        publicURL: POLICY_URL,
      };
    }

    async function readAutomationRegistry() {
      const home = await readHomeDirectory();
      const rootPath = `${home}/.codex/automations`;
      let listing;
      try {
        listing = await requestChecked("fs/readDirectory", {path: rootPath});
      } catch (error) {
        if (/No such file|not found|os error 2/iu.test(safeError(error))) {
          return [];
        }
        throw error;
      }
      const entries = Array.isArray(listing?.entries) ? listing.entries : [];
      const automations = [];
      for (const entry of entries) {
        if (!entry?.isDirectory || typeof entry.fileName !== "string") continue;
        const path = `${rootPath}/${entry.fileName}/automation.toml`;
        let file;
        try {
          file = await requestChecked("fs/readFile", {path});
        } catch (error) {
          if (/No such file|not found|os error 2/iu.test(safeError(error))) {
            continue;
          }
          throw error;
        }
        const parsed = parseAutomationToml(decodeBase64(file?.dataBase64 ?? ""));
        if (parsed.kind === "heartbeat" && parsed.id) {
          automations.push(parsed);
        }
      }
      return automations;
    }

    async function findAutomationForThread(threadID) {
      const automations = (await readAutomationRegistry())
        .filter(item => item.targetThreadId === threadID);
      if (automations.length > 1) {
        throw new Error("heartbeat-target-ambiguous");
      }
      return automations[0] ?? null;
    }

    async function createHeartbeat({threadID, name, prompt, contract}) {
      const result = await requestChecked("mcpServer/tool/call", {
        server: "codex_app",
        tool: "automation_update",
        threadId: threadID,
        arguments: {
          mode: "create",
          kind: "heartbeat",
          destination: "thread",
          targetThreadId: threadID,
          name,
          prompt,
          rrule: contract.heartbeat.rrule,
          status: contract.heartbeat.status,
        },
      }, {timeoutMs: 30_000});
      let automation = await findAutomationForThread(threadID);
      if (!automation) {
        const automationID = extractAutomationID(result);
        if (!automationID) throw new Error("heartbeat-create-id-missing");
        automation = {
          id: automationID,
          kind: "heartbeat",
          name,
          targetThreadId: threadID,
          rrule: contract.heartbeat.rrule,
          status: contract.heartbeat.status,
        };
      }
      if (
        !automation.id ||
        automation.targetThreadId !== threadID ||
        automation.name !== name ||
        automation.rrule !== contract.heartbeat.rrule ||
        automation.status !== contract.heartbeat.status
      ) {
        throw new Error("heartbeat-readback-mismatch");
      }
      return automation;
    }

    function exactThreads(threads, title, cwd) {
      return threads.filter(thread =>
        thread?.name === title &&
        normalizePath(thread?.cwd) === cwd
      );
    }

    async function findThread(projectID, title, cwd) {
      const projectThreads = exactThreads(
        await threadList({
          projectId: projectID,
          searchTerm: title,
          archived: false,
        }),
        title,
        cwd
      );
      if (projectThreads.length > 1) throw new Error("supervisor-thread-ambiguous");
      if (projectThreads.length === 1) return projectThreads[0];
      const globalThreads = exactThreads(
        await threadList({
          searchTerm: title,
          archived: false,
        }),
        title,
        cwd
      );
      if (globalThreads.length > 1) throw new Error("supervisor-thread-ambiguous");
      return globalThreads[0] ?? null;
    }

    function threadIdentityError(thread, expectedProjectID, expectedCWD) {
      if (!normalizeThreadID(thread?.id)) return "thread-id-missing";
      if (thread?.parentThreadId || thread?.agentPath) {
        return "thread-not-top-level";
      }
      const sourceText =
        `${thread?.threadSource ?? ""} ${thread?.source ?? ""}`.toLowerCase();
      if (/subagent|guardian_review|child_agent|thread_spawn|spawn_agent/u
        .test(sourceText)) {
        return "thread-not-top-level";
      }
      if (
        thread?.projectId &&
        String(thread.projectId) !== String(expectedProjectID)
      ) {
        return "thread-project-mismatch";
      }
      if (normalizePath(thread?.cwd) !== expectedCWD) {
        return "thread-cwd-mismatch";
      }
      return "";
    }

    async function setName(threadID, title) {
      await requestChecked("thread/name/set", {threadId: threadID, name: title});
    }

    async function associateProject(threadID, projectID) {
      await requestChecked("thread/metadata/update", {
        threadId: threadID,
        projectId: projectID,
      });
      const thread = await threadRead(threadID);
      if (String(thread?.projectId ?? "") !== String(projectID)) {
        throw new Error("thread-project-association-failed");
      }
      return thread;
    }

    async function applyThreadSettings(threadID, contract) {
      await requestChecked("thread/settings/update", {
        threadId: threadID,
        model: contract.thread.model,
        effort: contract.thread.reasoningEffort,
        serviceTier: contract.thread.serviceTier,
      });
      const thread = await threadRead(threadID);
      if (
        thread?.model !== contract.thread.model ||
        thread?.reasoningEffort !== contract.thread.reasoningEffort
      ) {
        throw new Error("thread-settings-readback-mismatch");
      }
      return thread;
    }

    async function createThread({projectID, title, root, contract}) {
      const result = await requestChecked("thread/start", {
        cwd: root,
        model: contract.thread.model,
        modelProvider: contract.thread.modelProvider,
        serviceTier: contract.thread.serviceTier,
      });
      const threadID = normalizeThreadID(result?.thread?.id);
      if (!threadID) throw new Error("thread-start-id-missing");
      await setName(threadID, title);
      const associated = await associateProject(threadID, projectID);
      const mismatch = threadIdentityError(associated, projectID, root);
      if (mismatch) throw new Error(mismatch);
      return applyThreadSettings(threadID, contract);
    }

    async function ensureThread({
      project,
      projectID,
      title,
      root,
      metadata,
      contract,
    }) {
      let threadID = normalizeThreadID(
        metadataValue(metadata, "codex_plus_supervisor_thread_id")
      );
      let thread = null;
      if (threadID) {
        thread = await threadRead(threadID);
        const mismatch = threadIdentityError(thread, projectID, root);
        if (mismatch) throw new Error(mismatch);
        if (thread.name !== title) await setName(threadID, title);
        if (!thread.projectId) {
          thread = await associateProject(threadID, projectID);
        }
        return applyThreadSettings(threadID, contract);
      }
      thread = await findThread(projectID, title, root);
      if (thread) {
        threadID = normalizeThreadID(thread.id);
        const mismatch = threadIdentityError(thread, projectID, root);
        if (mismatch) throw new Error(mismatch);
        if (thread.name !== title) await setName(threadID, title);
        if (!thread.projectId) {
          thread = await associateProject(threadID, projectID);
        }
        return applyThreadSettings(threadID, contract);
      }
      return createThread({
        projectID,
        title,
        root,
        contract,
      });
    }

    async function updateProjectMetadata(projectID, patch) {
      const current = await projectRead(projectID);
      const metadata = mergeMetadata(current.metadata, patch);
      await requestChecked("project/update", {projectId: projectID, metadata});
      const readback = await projectRead(projectID);
      for (const [key, value] of Object.entries(patch)) {
        if (String(readback?.metadata?.[key] ?? "") !== String(value)) {
          throw new Error(`project-metadata-readback-mismatch:${key}`);
        }
      }
      return readback;
    }

    async function ensureInitialTurn(threadID, prompt, projectID) {
      const marker = bootstrapMarker(projectID);
      const turns = await turnsList(threadID);
      const found = turns.some(turn =>
        (turn?.items ?? []).some(item =>
          item?.type === "userMessage" &&
          (item.content ?? []).some(part =>
            typeof part?.text === "string" &&
            part.text.includes(marker)
          )
        )
      );
      if (found) return {status: "already-started", marker};
      const result = await requestChecked("turn/start", {
        threadId: threadID,
        input: [{type: "text", text: `${prompt}\n\n${marker}`}],
        clientUserMessageId:
          `codex-plus-project-supervisor-bootstrap:${projectID}`,
        turnTrigger: "codex_plus_project_supervisor_bootstrap",
      }, {timeoutMs: 30_000});
      if (!result?.turn?.id) throw new Error("initial-turn-start-missing");
      return {status: "started", marker, turnID: result.turn.id};
    }

    async function provisionProject(project, policy) {
      const metadata = project.metadata ?? {};
      const manualHold = metadataValue(metadata, "codex_plus_manual_hold");
      if (manualHold === "true" || manualHold === "unknown") {
        return {status: "held", manualHold};
      }
      const name = projectName(project);
      if (!name) throw new Error("project-name-missing");
      const root = projectRoot(project, name);
      const values = {
        projectName: name,
        projectRoot: root,
        repository: "",
        policyCommit: policy.commit,
        policyBlob: policy.blob,
        policyHash: policy.contentHash,
        policySource: policy.sourceURL,
        supervisorThreadID: "",
        heartbeatAutomationID: "",
      };
      const title = renderText(
        policy.contract.thread.titleTemplate,
        values
      ).trim();
      const heartbeatName = renderText(
        policy.contract.heartbeat.nameTemplate,
        values
      ).trim();
      const thread = await ensureThread({
        project,
        projectID: project.id,
        title,
        root,
        metadata,
        contract: policy.contract,
      });
      const threadID = normalizeThreadID(thread.id);
      const repository =
        normalizeRepository(thread?.gitInfo?.originUrl) ||
        normalizeRepository(metadataValue(metadata, "codex_plus_repository")) ||
        await remoteRepositoryFromRoot(root);
      values.repository = repository || "unknown";
      values.supervisorThreadID = threadID;
      let automationID = metadataValue(
        metadata,
        "codex_plus_heartbeat_automation_id"
      );
      let automation = null;
      if (!automationID) {
        automation = await findAutomationForThread(threadID);
        if (!automation) {
          const promptForAutomation = renderPrompt(policy.contract, values);
          automation = await createHeartbeat({
            threadID,
            name: heartbeatName,
            prompt: promptForAutomation,
            contract: policy.contract,
          });
        }
        automationID = automation.id;
      } else if (
        !/^[A-Za-z0-9._-]+$/u.test(automationID)
      ) {
        throw new Error("heartbeat-id-invalid");
      }
      values.heartbeatAutomationID = automationID;
      const prompt = renderPrompt(policy.contract, values);
      const owner = repository.includes("/") ? repository.split("/")[0] : "";
      const patch = {
        codex_plus_supervisor_thread_id: threadID,
        codex_plus_repository: repository,
        codex_plus_heartbeat_automation_id: automationID,
        codex_plus_heartbeat_rrule: policy.contract.heartbeat.rrule,
        codex_plus_manual_hold: "false",
        codex_plus_registry_source: policy.sourceURL,
        codex_plus_policy_commit: policy.commit,
        codex_plus_policy_blob: policy.blob,
        codex_plus_policy_sha256: policy.contentHash,
        codex_plus_policy_template_sha256: policy.templateHash,
        codex_plus_bootstrap_schema: CONTRACT_SCHEMA,
        codex_plus_bootstrap_result: "initial_turn_pending",
        codex_plus_bootstrap_at: new Date(now()).toISOString(),
      };
      if (owner) patch.codex_plus_github_project_owner = owner;
      await updateProjectMetadata(project.id, patch);
      const initialTurn = await ensureInitialTurn(threadID, prompt, project.id);
      await updateProjectMetadata(project.id, {
        codex_plus_bootstrap_result: "ready",
        codex_plus_initial_turn_started_at:
          new Date(now()).toISOString(),
      });
      return {
        status: "ready",
        threadID,
        automationID,
        initialTurn: initialTurn.status,
        title,
        heartbeatName,
      };
    }

    async function withProjectLock(projectID, callback) {
      if (typeof locks?.request !== "function") {
        throw new Error("project-lock-unavailable");
      }
      return locks.request(
        `${STORAGE_PREFIX}lock.${projectID}`,
        {mode: "exclusive"},
        callback
      );
    }

    async function initializeState(projects) {
      const current = readState();
      let changed = false;
      if (!current.baselineInitialized) {
        current.baseline = projects
          .map(project => String(project.id))
          .filter(Boolean)
          .sort();
        current.baselineInitialized = true;
        changed = true;
      }
      const seen = new Set(current.baseline.map(String));
      for (const project of projects) {
        const projectID = String(project.id ?? "");
        if (!projectID || seen.has(projectID)) continue;
        seen.add(projectID);
        current.baseline.push(projectID);
        if (!current.projects[projectID]) {
          current.projects[projectID] = {
            phase: "pending",
            error: "",
            nextAttemptAt: 0,
            createdAt: now(),
            updatedAt: now(),
          };
        }
        changed = true;
      }
      current.baseline.sort();
      if (changed) writeState();
      runtimeState.baselineReady = true;
      return current;
    }

    function candidatesFor(projects, stateValue, policy) {
      if (!policy) return [];
      const baseline = new Set(stateValue.baseline.map(String));
      return projects.filter(project => {
        const projectID = String(project.id ?? "");
        if (!projectID) return false;
        const current = projectState(projectID);
        if (current?.phase === "ready" || current?.phase === "held") {
          return false;
        }
        if (Number(current?.nextAttemptAt ?? 0) > now()) return false;
        if (policy.contract.scope.existingProjects === "backfill") return true;
        return !baseline.has(projectID) || Boolean(current);
      });
    }

    async function scan() {
      if (disposed) return status();
      if (scanPromise) return scanPromise;
      scanPromise = (async () => {
        try {
          const projects = await listProjects();
          runtimeState.observed = projects.length;
          let stateValue = await initializeState(projects);
          runtimeState.ready = true;
          const baseline = new Set(stateValue.baseline.map(String));
          const potential = projects.filter(project => {
            const current = projectState(String(project.id));
            if (!current) {
              return stateValue.policyMode === "backfill" ||
                !baseline.has(String(project.id));
            }
            if (current.phase === "ready" || current.phase === "held") {
              return false;
            }
            if (stateValue.policyMode === "backfill") return true;
            return Number(current.nextAttemptAt ?? 0) <= now();
          });
          const needsPolicy = potential.length > 0 ||
            stateValue.policyMode === null;
          if (!needsPolicy) {
            runtimeState.pending = 0;
            return status();
          }
          let policy = null;
          if (needsPolicy) {
            try {
              policy = await (policyLoader || loadPolicy)(projects);
              stateValue.policyMode =
                policy.contract.scope.existingProjects;
              writeState();
              runtimeState.policy = {
                commit: policy.commit,
                blob: policy.blob,
                contentHash: policy.contentHash,
                templateHash: policy.templateHash,
                sourceURL: policy.sourceURL,
              };
            } catch (error) {
              const message = safeError(error);
              runtimeState.failures += 1;
              runtimeState.lastError = message;
              for (const project of potential) {
                updateProjectState(String(project.id), {
                  phase: "pending",
                  error: `policy:${message}`,
                  nextAttemptAt: now() + RETRY_MS,
                });
              }
              runtimeState.pending = potential.length;
              return status();
            }
          }
          const candidates = candidatesFor(projects, stateValue, policy);
          runtimeState.pending = candidates.length;
          for (const project of candidates) {
            if (disposed) break;
            const projectID = String(project.id);
            updateProjectState(projectID, {
              phase: "pending",
              error: "",
              nextAttemptAt: 0,
            });
            try {
              const result = await withProjectLock(projectID, async () => {
                const fresh = await projectRead(projectID);
                return provisionProject(fresh, policy);
              });
              if (result.status === "held") {
                updateProjectState(projectID, {
                  phase: "held",
                  manualHold: result.manualHold,
                  error: "",
                  nextAttemptAt: 0,
                });
              } else {
                runtimeState.provisioned += 1;
                updateProjectState(projectID, {
                  phase: "ready",
                  threadID: result.threadID,
                  automationID: result.automationID,
                  initialTurn: result.initialTurn,
                  policyCommit: policy.commit,
                  error: "",
                  nextAttemptAt: 0,
                });
              }
              runtimeState.lastResult = {
                projectID,
                ...result,
                at: now(),
              };
            } catch (error) {
              runtimeState.failures += 1;
              const message = safeError(error);
              runtimeState.lastError = message;
              updateProjectState(projectID, {
                phase: "pending",
                error: message,
                nextAttemptAt: now() + RETRY_MS,
              });
            }
          }
          runtimeState.pending = candidates.filter(project =>
            projectState(String(project.id))?.phase !== "ready" &&
            projectState(String(project.id))?.phase !== "held"
          ).length;
          return status();
        } catch (error) {
          runtimeState.failures += 1;
          runtimeState.lastError = safeError(error);
          return status();
        } finally {
          scanPromise = null;
        }
      })();
      return scanPromise;
    }

    function status() {
      return {
        version: VERSION,
        schema: SCHEMA,
        started,
        ready: runtimeState.ready,
        baselineReady: runtimeState.baselineReady,
        observed: runtimeState.observed,
        pending: runtimeState.pending,
        provisioned: runtimeState.provisioned,
        failures: runtimeState.failures,
        lastError: runtimeState.lastError,
        lastResult: runtimeState.lastResult,
        policy: runtimeState.policy,
        projects: state ? { ...state.projects } : {},
      };
    }

    function start() {
      if (disposed || started) return;
      started = true;
      runtimeState.started = true;
      void scan();
      if (typeof setIntervalFn === "function") {
        interval = setIntervalFn(() => {
          void scan();
        }, TICK_MS);
      }
    }

    async function retry(projectID) {
      const current = readState();
      const id = String(projectID ?? "");
      if (!id || !current.projects[id]) return status();
      current.projects[id] = {
        ...current.projects[id],
        phase: "pending",
        error: "",
        nextAttemptAt: 0,
        updatedAt: now(),
      };
      writeState();
      return scan();
    }

    function dispose() {
      disposed = true;
      started = false;
      if (interval != null && typeof clearIntervalFn === "function") {
        clearIntervalFn(interval);
      }
      interval = null;
    }

    return {
      version: VERSION,
      schema: SCHEMA,
      start,
      scan,
      retry,
      status,
      dispose,
    };
  }

  function autoInstall(clientRoot) {
    if (
      !clientRoot ||
      !clientRoot.document ||
      !clientRoot.localStorage
    ) {
      return null;
    }
    if (clientRoot.__codexPlusSupervisorBootstrap) {
      return clientRoot.__codexPlusSupervisorBootstrap;
    }
    const scheduleRetry = () => {
      if (clientRoot.__codexPlusSupervisorBootstrapRetry) return null;
      const timer = clientRoot.setInterval(() => {
        if (
          clientRoot.__codexPlusSupervisorBootstrap ||
          typeof clientRoot.electronBridge?.sendMessageFromView !== "function"
        ) {
          if (clientRoot.__codexPlusSupervisorBootstrap) {
            clientRoot.clearInterval(timer);
            clientRoot.__codexPlusSupervisorBootstrapRetry = null;
          }
          return;
        }
        clientRoot.clearInterval(timer);
        clientRoot.__codexPlusSupervisorBootstrapRetry = null;
        autoInstall(clientRoot);
      }, 1_000);
      clientRoot.__codexPlusSupervisorBootstrapRetry = timer;
      return null;
    };
    if (typeof clientRoot.electronBridge?.sendMessageFromView !== "function") {
      return scheduleRetry();
    }
    try {
      const guard = createSupervisorBootstrap({
        request: createAppServerRequest(clientRoot),
      });
      clientRoot.__codexPlusSupervisorBootstrap = guard;
      guard.start();
      return guard;
    } catch (error) {
      clientRoot.console?.warning?.(
        "Codex Plus supervisor bootstrap did not start",
        error
      );
      return null;
    }
  }

  return {
    VERSION,
    SCHEMA,
    CONTRACT_SCHEMA,
    STORAGE_KEY: STATE_KEY,
    extractContract,
    validateContract,
    renderText,
    renderPrompt,
    bootstrapMarker,
    normalizeThreadID,
    normalizeRepository,
    projectName,
    projectRoot,
    createSupervisorBootstrap,
    createAppServerRequest,
    autoInstall,
  };
});
