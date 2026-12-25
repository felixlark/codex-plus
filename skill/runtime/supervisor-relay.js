;(() => {
  const VERSION = 1;
  const PROTOCOL = 1;
  const SCHEMA = "codex-plus.supervisor-relay/v1";
  const STORAGE_PREFIX = "codex-plus.supervisor-relay.v1.";
  const LOCK_NAME = "codex-plus.supervisor-relay.delivery.v1";
  const WAIT_TIMEOUT_MS = 8_000;
  const SEARCH_TIMEOUT_MS = 8_000;
  const POLL_MS = 100;
  const APP_SERVER_TIMEOUT_MS = 8_000;
  const FIXED_REPLY_LINE = "回复时请使用说人话技能，重新格式化。";

  const old = globalThis.__codexPlusSupervisorRelay;
  old?.dispose?.();

  let disposed = false;
  let appServerRequestSequence = 0;
  let appServerMessageListener = null;
  let lastResult = null;
  const appServerPending = new Map();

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
    if (match && ![".", ".."].includes(match[2])) {
      return `${match[1]}/${match[2]}`;
    }
    const plain = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/u.exec(text);
    return plain && ![".", ".."].includes(plain[2])
      ? `${plain[1]}/${plain[2]}`
      : "";
  }

  function projectNameKey(value) {
    return normalizePath(value).split("/").pop().toLowerCase();
  }

  function projectRoots(project) {
    return (project?.roots ?? [])
      .map(root => typeof root === "string" ? root : root?.path)
      .map(normalizePath)
      .filter(Boolean);
  }

  function metadataValue(metadata, name) {
    const value = metadata?.[name];
    return typeof value === "string" ? value.trim() : "";
  }

  function parseIssueURL(value) {
    const match =
      /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)$/u
        .exec(typeof value === "string" ? value.trim() : "");
    if (!match || [".", ".."].includes(match[2])) return null;
    return {
      url: match[0],
      repository: `${match[1]}/${match[2]}`,
      number: Number(match[3]),
    };
  }

  function validatePayload(payload) {
    if (!payload || typeof payload !== "object") {
      return {error: "payload_invalid"};
    }
    const targetThreadID = normalizeThreadID(payload.targetThreadID);
    const expectedCWD = normalizePath(payload.expectedCWD);
    const expectedRepository = normalizeRepository(
      payload.expectedRepository
    );
    const targetProjectGroupID = normalizeThreadID(
      payload.targetProjectGroupID
    );
    const batchID = typeof payload.batchID === "string"
      ? payload.batchID.trim()
      : "";
    const idempotencyKey = typeof payload.idempotencyKey === "string"
      ? payload.idempotencyKey.trim()
      : "";
    const title = typeof payload.title === "string"
      ? payload.title.trim()
      : "";
    const message = typeof payload.message === "string"
      ? payload.message.trim()
      : "";
    const issue = parseIssueURL(payload.issueURL);
    if (
      !targetThreadID ||
      !expectedCWD ||
      !expectedRepository ||
      !idempotencyKey ||
      !title ||
      !message ||
      !issue
    ) {
      return {error: "payload_invalid"};
    }
    if (
      payload.targetProjectGroupID !== undefined &&
      !targetProjectGroupID
    ) {
      return {error: "target_project_group_invalid"};
    }
    if (batchID && !/^[A-Za-z0-9._:-]{1,160}$/u.test(batchID)) {
      return {error: "batch_id_invalid"};
    }
    if (!batchID && issue.repository !== expectedRepository) {
      return {error: "issue_repository_mismatch"};
    }
    return {
      error: "",
      value: {
        targetThreadID,
        targetProjectGroupID,
        expectedCWD,
        expectedRepository,
        batchID,
        idempotencyKey,
        title,
        message,
        issueURL: issue.url,
      },
    };
  }

  async function sha256(value) {
    const bytes = new TextEncoder().encode(value);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)]
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  function payloadFingerprint(payload) {
    return JSON.stringify({
      targetThreadID: payload.targetThreadID,
      targetProjectGroupID: payload.targetProjectGroupID ?? "",
      expectedCWD: payload.expectedCWD,
      expectedRepository: payload.expectedRepository,
      batchID: payload.batchID ?? "",
      idempotencyKey: payload.idempotencyKey,
      title: payload.title,
      message: payload.message,
      issueURL: payload.issueURL,
    });
  }

  function ledgerKey(digest) {
    return `${STORAGE_PREFIX}ledger.${digest}`;
  }

  function readLedger(digest) {
    try {
      const raw = globalThis.localStorage?.getItem(ledgerKey(digest));
      if (!raw) return {entry: null, error: ""};
      const entry = JSON.parse(raw);
      if (
        !entry ||
        typeof entry !== "object" ||
        entry.schema !== SCHEMA ||
        entry.digest !== digest ||
        typeof entry.idempotencyKey !== "string" ||
        typeof entry.payloadHash !== "string" ||
        typeof entry.status !== "string"
      ) {
        return {entry: null, error: "relay_ledger_invalid"};
      }
      return {entry, error: ""};
    } catch {
      return {entry: null, error: "relay_ledger_unavailable"};
    }
  }

  function writeLedger(digest, entry) {
    try {
      globalThis.localStorage?.setItem(
        ledgerKey(digest),
        JSON.stringify({
          schema: SCHEMA,
          digest,
          updatedAt: new Date().toISOString(),
          ...entry,
        })
      );
      return true;
    } catch {
      return false;
    }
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
    if (globalThis.location?.protocol === "app:") return Promise.reject(new Error("managed page is read-only"));
    if (disposed) {
      return Promise.reject(new Error("runtime_disposed"));
    }
    const adapter = globalThis.__codexPlusAppServerAdapter;
    if (typeof adapter?.request === "function") {
      return adapter.request(method, params, {
        requestID:
          `codex-plus-relay-${method.replaceAll("/", "-")}-` +
          `${Date.now()}-${++appServerRequestSequence}`,
      });
    }
    const bridge = globalThis.electronBridge;
    if (typeof bridge?.sendMessageFromView !== "function") {
      return Promise.reject(new Error("app_server_bridge_unavailable"));
    }
    ensureAppServerListener();
    const messageID =
      `codex-plus-relay-${method.replaceAll("/", "-")}-` +
      `${Date.now()}-${++appServerRequestSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        appServerPending.delete(messageID);
        reject(new Error(`Codex 页面接口超时：${method}`));
      }, APP_SERVER_TIMEOUT_MS);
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

  async function verifyTarget(payload) {
    let projects;
    try {
      projects = await projectList();
    } catch (error) {
      return {
        error: "app_server_bridge_unavailable",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    let project;
    if (payload.targetProjectGroupID) {
      const matches = projects.filter(candidate =>
        normalizeThreadID(candidate?.id) === payload.targetProjectGroupID
      );
      if (matches.length === 0) {
        return {error: "target_project_group_missing"};
      }
      if (matches.length !== 1) {
        return {error: "target_project_group_ambiguous"};
      }
      project = matches[0];
      const metadata = project?.metadata ?? {};
      const registeredThreadID = normalizeThreadID(metadataValue(
        metadata,
        "codex_plus_supervisor_thread_id"
      ));
      if (registeredThreadID &&
        registeredThreadID !== payload.targetThreadID) {
        return {error: "target_registry_mismatch"};
      }
      const registeredRepository = normalizeRepository(metadataValue(
        metadata,
        "codex_plus_repository"
      ));
      if (registeredRepository &&
        registeredRepository !== payload.expectedRepository) {
        return {error: "target_repository_mismatch"};
      }
      if (!projectRoots(project).includes(payload.expectedCWD)) {
        return {error: "target_cwd_mismatch"};
      }
      const exact = projects.filter(candidate =>
        projectRoots(candidate).includes(payload.expectedCWD)
      );
      const nameMatches = exact.filter(candidate =>
        projectNameKey(candidate?.name) ===
          projectNameKey(payload.expectedCWD)
      );
      const nameMatch = nameMatches.length === 1 &&
        normalizeThreadID(nameMatches[0]?.id) ===
          normalizeThreadID(project.id);
      if (
        exact.length !== 1 &&
        registeredThreadID !== payload.targetThreadID &&
        !nameMatch
      ) {
        return {error: "target_project_group_ambiguous"};
      }
    } else {
      const matches = projects.filter(candidate =>
        normalizeThreadID(metadataValue(
          candidate?.metadata,
          "codex_plus_supervisor_thread_id"
        )) === payload.targetThreadID
      );
      if (matches.length === 0) {
        return {error: "target_registry_missing"};
      }
      if (matches.length !== 1) {
        return {error: "target_registry_ambiguous"};
      }
      project = matches[0];
      const metadata = project?.metadata ?? {};
      const registeredRepository = normalizeRepository(metadataValue(
        metadata,
        "codex_plus_repository"
      ));
      if (registeredRepository !== payload.expectedRepository) {
        return {error: "target_repository_mismatch"};
      }
      if (!projectRoots(project).includes(payload.expectedCWD)) {
        return {error: "target_cwd_mismatch"};
      }
      if (!metadataValue(metadata, "codex_plus_registry_source")) {
        return {error: "target_registry_incomplete"};
      }
    }

    let thread;
    try {
      thread = await threadRead(payload.targetThreadID);
    } catch (error) {
      return {
        error: "app_server_bridge_unavailable",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    if (normalizeThreadID(thread?.id) !== payload.targetThreadID) {
      return {error: "target_thread_id_mismatch"};
    }
    if (normalizePath(thread?.cwd) !== payload.expectedCWD) {
      return {error: "target_thread_cwd_mismatch"};
    }
    if (
      normalizeRepository(thread?.gitInfo?.originUrl) !==
        payload.expectedRepository
    ) {
      return {error: "target_thread_repository_mismatch"};
    }
    if (thread?.canAcceptDirectInput !== true) {
      return {error: "target_thread_not_ready"};
    }
    if (thread?.status?.type === "systemError") {
      return {error: "target_thread_system_error"};
    }
    return {error: "", project, thread};
  }

  function visible(element) {
    if (!element?.isConnected) return false;
    const style = globalThis.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" &&
      style.visibility !== "hidden" &&
      rect.width > 0 &&
      rect.height > 0;
  }

  function mainFocusArea() {
    const areas = [...document.querySelectorAll(
      '[data-app-shell-focus-area="main"]'
    )].filter(area =>
      visible(area) &&
      area.querySelector("[data-above-composer-conversation-id]")
    );
    if (areas.length === 0) {
      return {area: null, error: "main_focus_area_unavailable"};
    }
    if (areas.length !== 1) {
      return {area: null, error: "main_focus_area_ambiguous"};
    }
    return {area: areas[0], error: ""};
  }

  function threadRows(threadID) {
    return [...document.querySelectorAll(
      "[data-app-action-sidebar-thread-row]"
    )].filter(row =>
      normalizeThreadID(
        row.getAttribute("data-app-action-sidebar-thread-id")
      ) === threadID
    );
  }

  function rowButton(row) {
    return row?.querySelector?.(
      "button[data-interactive-row-button]"
    ) ?? null;
  }

  function rowSectionName(row) {
    return row?.closest?.(
      "[data-app-action-sidebar-section]"
    )?.getAttribute?.("data-app-action-sidebar-section-heading") ?? "";
  }

  function chooseRow(rows, preferredSection) {
    const usable = rows.filter(row => {
      const button = rowButton(row);
      return visible(row) && visible(button) &&
        button.disabled !== true &&
        button.getAttribute("aria-disabled") !== "true";
    });
    if (!usable.length) return null;
    const preferred = usable.filter(row =>
      rowSectionName(row) === preferredSection
    );
    return preferred.length === 1 ? preferred[0] : usable[0];
  }

  function sections() {
    return [...document.querySelectorAll(
      "[data-app-action-sidebar-section]"
    )];
  }

  function sectionHeading(section) {
    return section?.getAttribute?.(
      "data-app-action-sidebar-section-heading"
    ) ?? "";
  }

  function sectionCollapsed(section) {
    return section?.getAttribute?.(
      "data-app-action-sidebar-section-collapsed"
    ) === "true";
  }

  function sectionToggle(section) {
    return [...section.querySelectorAll(
      "[data-app-action-sidebar-section-toggle]"
    )].find(visible) ?? null;
  }

  async function waitFor(probe, timeout = WAIT_TIMEOUT_MS) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (disposed) return null;
      try {
        const value = await probe();
        if (value) return value;
      } catch {
        // A transient page state remains pending until the deadline.
      }
      await new Promise(resolve => setTimeout(resolve, POLL_MS));
    }
    return null;
  }

  async function setSectionCollapsed(section, collapsed) {
    if (!section || sectionCollapsed(section) === collapsed) return true;
    const toggle = sectionToggle(section);
    if (!toggle) return false;
    toggle.click();
    return Boolean(await waitFor(
      () => sectionCollapsed(section) === collapsed
    ));
  }

  async function expandSectionsForTarget(threadID, sectionName) {
    let row = chooseRow(threadRows(threadID), sectionName);
    if (row) return row;
    for (const section of sections()) {
      if (!sectionCollapsed(section)) continue;
      if (!await setSectionCollapsed(section, false)) return null;
      row = chooseRow(threadRows(threadID), sectionName);
      if (row) return row;
    }
    return chooseRow(threadRows(threadID), sectionName);
  }

  function currentConversationID() {
    const main = mainFocusArea();
    if (main.error) return {threadID: "", error: main.error};
    const ids = [...new Set([...main.area.querySelectorAll(
      "[data-above-composer-conversation-id]"
    )]
      .filter(marker => visible(
        marker.closest("[data-codex-composer-root]")
      ))
      .map(marker => normalizeThreadID(
        marker.getAttribute("data-above-composer-conversation-id")
      ))
      .filter(Boolean))];
    if (ids.length === 1) return {threadID: ids[0], error: ""};
    return {
      threadID: "",
      error: ids.length ? "composer_conversation_ambiguous" :
        "composer_conversation_missing",
    };
  }

  function composerRoot(threadID) {
    const main = mainFocusArea();
    if (main.error) return {root: null, marker: null};
    const markers = [...main.area.querySelectorAll(
      "[data-above-composer-conversation-id]"
    )].filter(marker =>
      visible(marker.closest("[data-codex-composer-root]")) &&
      normalizeThreadID(
        marker.getAttribute("data-above-composer-conversation-id")
      ) === threadID
    );
    if (markers.length !== 1) return {root: null, marker: null};
    const marker = markers[0];
    const root = marker.closest("[data-codex-composer-root]");
    return {root, marker};
  }

  function searchDialog() {
    const dialogs = [...document.querySelectorAll(
      '[role="dialog"].unified-search-dialog, [role="dialog"][aria-describedby]'
    )].filter(dialog =>
      dialog.querySelector('input[aria-label="Search"], [cmdk-input]')
    );
    if (dialogs.length !== 1) return null;
    return dialogs[0];
  }

  function searchResultCandidates(dialog, threadID) {
    const items = [...dialog.querySelectorAll(
      '[data-search-result-key], [cmdk-item][role="option"]'
    )].filter(item => {
      const rect = item.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 &&
        item.getAttribute("aria-disabled") !== "true";
    });
    const exact = items.filter(item =>
      normalizeThreadID(
        item.getAttribute("data-search-result-key") ?? ""
      ) === threadID
    );
    if (exact.length) return exact;
    const dataValues = items.filter(item =>
      normalizeThreadID(item.getAttribute("data-value") ?? "") === threadID
    );
    if (dataValues.length) return dataValues;
    return [];
  }

  function setControlledSearchValue(input, value) {
    const prototype = input instanceof HTMLInputElement
      ? HTMLInputElement.prototype
      : Object.getPrototypeOf(input);
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (typeof setter !== "function") return false;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", {bubbles: true}));
    return input.value === value;
  }

  function openSearchResult(item) {
    const button = item.querySelector("button, [role='button']");
    (button ?? item).click();
  }

  function closeSearchDialog(dialog) {
    const input = dialog.querySelector('input[aria-label="Search"], [cmdk-input]');
    if (input) {
      input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
      }));
    }
  }

  function editorFor(threadID) {
    const {root} = composerRoot(threadID);
    if (!root) return {editor: null, root: null};
    const editors = [...root.querySelectorAll(
      '[data-codex-composer][role="textbox"]'
    )].filter(visible);
    return {
      editor: editors.length === 1 ? editors[0] : null,
      root,
      count: editors.length,
    };
  }

  function editorText(editor) {
    return typeof editor?.innerText === "string"
      ? editor.innerText
      : String(editor?.textContent ?? "");
  }

  function composerBridge(editor) {
    const parent = editor?.parentElement;
    if (!parent) return null;
    const key = Object.getOwnPropertyNames(parent).find(name =>
      name.startsWith("__reactFiber$") ||
      name.startsWith("__reactInternalInstance$")
    );
    if (!key) return null;
    let fiber = parent[key];
    for (let depth = 0; fiber && depth < 24; fiber = fiber.return, depth += 1) {
      const props = fiber.memoizedProps;
      const controller = props?.composerController;
      if (
        controller?.view?.dom === editor ||
        controller?.view?.dom?.contains?.(editor)
      ) {
        return {controller, props};
      }
    }
    return null;
  }

  function normalizedEditorText(value) {
    return String(value ?? "").replace(/\r\n?/gu, "\n").replace(/\n+$/u, "");
  }

  function comparableEditorText(value) {
    return normalizedEditorText(value)
      .split("\n")
      .filter(line => !/^\s*```[\w+.-]*\s*$/u.test(line))
      .join("\n")
      .replace(/\s+/gu, "");
  }

  function sameEditorText(left, right) {
    return left === right ||
      comparableEditorText(left) === comparableEditorText(right);
  }

  function textMismatch(left, right) {
    const normalizedLeft = comparableEditorText(left);
    const normalizedRight = comparableEditorText(right);
    const limit = Math.min(normalizedLeft.length, normalizedRight.length);
    let index = 0;
    while (index < limit &&
      normalizedLeft[index] === normalizedRight[index]) {
      index += 1;
    }
    return {
      index,
      leftLength: normalizedLeft.length,
      rightLength: normalizedRight.length,
      leftCode: normalizedLeft.charCodeAt(index),
      rightCode: normalizedRight.charCodeAt(index),
    };
  }

  const ATTACHMENT_SELECTOR =
    "img:not(.ProseMirror-separator), " +
    "[data-file-attachment], [data-attachment-id], " +
    "[data-composer-attachment-pill]";
  const ATTACHMENT_IDENTITY_ATTRIBUTES = [
    "alt",
    "aria-label",
    "data-attachment-id",
    "data-testid",
    "title",
  ];

  function attachmentText(node) {
    return String(node.innerText ?? node.textContent ?? "")
      .replace(/\s+/gu, " ")
      .trim();
  }

  function hasDraft(editor, root = editor) {
    const text = editorText(editor);
    const bridge = composerBridge(editor);
    const controllerText = bridge?.controller?.getPlainText?.() ??
      bridge?.controller?.getText?.() ??
      "";
    const nonEmptyParagraph = [...editor.querySelectorAll("p")].some(
      paragraph =>
        !paragraph.hasAttribute("data-empty-paragraph") &&
        String(paragraph.innerText ?? paragraph.textContent ?? "").trim()
    );
    const attachments = root.querySelectorAll(ATTACHMENT_SELECTOR).length;
    return {
      draft: Boolean(
        text.trim() ||
        String(controllerText).trim() ||
        nonEmptyParagraph ||
        attachments
      ),
      text,
    };
  }

  function attachmentSnapshot(root) {
    return [...root.querySelectorAll(ATTACHMENT_SELECTOR)].map(
      node => {
        const attributes = [...node.attributes]
          .filter(attribute =>
            ATTACHMENT_IDENTITY_ATTRIBUTES.includes(attribute.name)
          )
          .sort((left, right) =>
            left.name.localeCompare(right.name)
          )
          .map(attribute => `${attribute.name}=${attribute.value}`);
        return [node.tagName, ...attributes, attachmentText(node)].join("|");
      }
    );
  }

  async function navigateToThread(threadID, sectionName, searchTitle = "") {
    const current = currentConversationID();
    if (!current.error && current.threadID === threadID) {
      return {error: ""};
    }
    const row = await expandSectionsForTarget(threadID, sectionName);
    if (row) {
      const button = rowButton(row);
      if (!button) return {error: "target_sidebar_button_missing"};
      button.click();
    } else {
      const searchButton = [...document.querySelectorAll("button")].find(
        button => button.getAttribute("aria-label") === "Search" &&
          visible(button) && button.disabled !== true
      );
      if (!searchButton) return {error: "target_sidebar_row_missing"};
      searchButton.click();
      const dialog = await waitFor(searchDialog, SEARCH_TIMEOUT_MS);
      if (!dialog) return {error: "search_dialog_unavailable"};
      let results = searchResultCandidates(dialog, threadID);
      if (!results.length) {
        const input = dialog.querySelector(
          'input[aria-label="Search"], [cmdk-input]'
        );
        if (!input) {
          closeSearchDialog(dialog);
          return {error: "search_input_unavailable"};
        }
        input.focus({preventScroll: true});
        if (!setControlledSearchValue(input, searchTitle)) {
          closeSearchDialog(dialog);
          return {error: "search_input_unavailable"};
        }
        results = await waitFor(
          () => searchResultCandidates(dialog, threadID).length
            ? searchResultCandidates(dialog, threadID)
            : null,
          SEARCH_TIMEOUT_MS,
        );
        if (!results) {
          closeSearchDialog(dialog);
          return {error: "search_result_missing"};
        }
      }
      if (results.length !== 1) {
        closeSearchDialog(dialog);
        return {error: "search_result_ambiguous"};
      }
      openSearchResult(results[0]);
    }
    const ready = await waitFor(() => {
      const next = currentConversationID();
      if (next.error || next.threadID !== threadID) return false;
      const {editor} = editorFor(threadID);
      return Boolean(editor);
    });
    return ready ? {error: ""} : {error: "target_page_not_ready"};
  }

  function sidebarScrollSnapshot() {
    const root = document.querySelector(".app-shell-left-panel");
    if (!root) return null;
    const candidates = [...root.querySelectorAll("*")]
      .filter(element =>
        element.clientWidth > 8 &&
        element.scrollHeight > element.clientHeight + 1
      )
      .sort((left, right) =>
        right.scrollHeight - left.scrollHeight
      );
    return {
      panelScrollTop: root.scrollTop,
      inner: candidates[0]
        ? {
          index: 0,
          scrollTop: candidates[0].scrollTop,
        }
        : null,
    };
  }

  function restoreSidebarScroll(snapshot) {
    if (!snapshot) return true;
    const root = document.querySelector(".app-shell-left-panel");
    if (!root) return false;
    const candidates = [...root.querySelectorAll("*")]
      .filter(element =>
        element.clientWidth > 8 &&
        element.scrollHeight > element.clientHeight + 1
      )
      .sort((left, right) =>
        right.scrollHeight - left.scrollHeight
      );
    root.scrollTop = snapshot.panelScrollTop;
    let restored = root.scrollTop === snapshot.panelScrollTop;
    if (snapshot.inner) {
      const inner = candidates[snapshot.inner.index];
      if (!inner) return false;
      inner.scrollTop = snapshot.inner.scrollTop;
      restored = restored &&
        inner.scrollTop === snapshot.inner.scrollTop;
    }
    return restored;
  }

  async function captureUIState() {
    const current = currentConversationID();
    if (current.error) return {error: current.error};
    const {editor, root} = editorFor(current.threadID);
    if (!editor || !root) return {error: "original_composer_missing"};
    return {
      error: "",
      originalThreadID: current.threadID,
      originalText: editorText(editor),
      originalAttachments: attachmentSnapshot(root),
      sections: sections().map(section => ({
        heading: sectionHeading(section),
        collapsed: sectionCollapsed(section),
      })),
      scroll: sidebarScrollSnapshot(),
    };
  }

  async function restoreUIState(snapshot) {
    let originalNavigation = {error: ""};
    if (snapshot?.originalThreadID) {
      originalNavigation = await navigateToThread(
        snapshot.originalThreadID,
        ""
      );
    }
    let draftRestored = false;
    let attachmentsRestored = false;
    if (!originalNavigation.error) {
      const {editor, root} = editorFor(snapshot.originalThreadID);
      if (editor && root) {
        attachmentsRestored = JSON.stringify(attachmentSnapshot(root)) ===
          JSON.stringify(snapshot.originalAttachments ?? []);
        let currentText = editorText(editor);
        if (sameEditorText(currentText, snapshot.originalText)) {
          draftRestored = true;
        } else if (
          snapshot.originalText.trim() &&
          normalizedEditorText(currentText).trim() === ""
        ) {
          editor.focus({preventScroll: true});
          if (selectEditorContents(editor)) {
            document.execCommand("insertText", false, snapshot.originalText);
          }
          await waitFor(() =>
            sameEditorText(editorText(editor), snapshot.originalText)
          );
          currentText = editorText(editor);
          draftRestored = sameEditorText(
            currentText,
            snapshot.originalText
          );
        }
      }
    }
    let sectionsRestored = true;
    for (const saved of snapshot?.sections ?? []) {
      const section = sections().find(candidate =>
        sectionHeading(candidate) === saved.heading
      );
      if (!section) {
        sectionsRestored = false;
        continue;
      }
      if (!await setSectionCollapsed(section, saved.collapsed)) {
        sectionsRestored = false;
      }
    }
    const scrollRestored = restoreSidebarScroll(snapshot?.scroll ?? null);
    const ok = !originalNavigation.error &&
      draftRestored &&
      attachmentsRestored &&
      sectionsRestored &&
      scrollRestored;
    return {
      ok,
      draftRestored,
      attachmentsRestored,
      sectionsRestored,
      scrollRestored,
      originalThreadID: snapshot?.originalThreadID ?? "",
      error: originalNavigation.error ||
        (!draftRestored ? "original_draft_restore_failed" :
          !attachmentsRestored ? "original_attachments_restore_failed" :
            !sectionsRestored ? "sidebar_state_restore_failed" :
              !scrollRestored ? "sidebar_scroll_restore_failed" : ""),
    };
  }

  function markerFor(digest) {
    return `[[codex-plus-supervisor-relay/v1:${digest}]]`;
  }

  function taskText(payload, marker) {
    const parts = [
      payload.title,
      marker,
      payload.message,
      `Issue: ${payload.issueURL}`,
    ];
    if (!payload.message.includes(FIXED_REPLY_LINE)) {
      parts.push(FIXED_REPLY_LINE);
    }
    return parts.join("\n\n");
  }

  function messageReadback(marker) {
    const main = mainFocusArea();
    if (main.error) {
      return {state: "unconfirmed", count: 0, error: main.error};
    }
    const count = [...main.area.querySelectorAll(
      '[data-user-message-bubble], ' +
      '[role="group"][aria-label^="Preview queued message"]'
    )].filter(bubble =>
      String(bubble.innerText ?? bubble.textContent ?? "")
        .includes(marker)
    ).length;
    if (count === 1) return {state: "delivered", count, error: ""};
    if (count === 0) return {state: "unconfirmed", count, error: ""};
    return {state: "duplicate", count, error: "marker_duplicate"};
  }

  function findSendButton(root) {
    const buttons = [...root.querySelectorAll("button, [role='button']")]
      .filter(button =>
        visible(button) &&
        button.disabled !== true &&
        button.getAttribute("aria-disabled") !== "true" &&
        (
          button.hasAttribute("data-composer-send") ||
          button.getAttribute("aria-label") === "Send" ||
          button.getAttribute("aria-label") === "发送"
        )
      );
    return buttons.length === 1 ? buttons[0] : null;
  }

  function selectEditorContents(editor) {
    const selection = globalThis.getSelection?.();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  function moveCaretToEnd(editor) {
    const selection = globalThis.getSelection?.();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  function injectText(editor, text, canWrite) {
    const bridge = composerBridge(editor);
    if (typeof bridge?.controller?.setText === "function") {
      bridge.controller.setInputActive?.(true);
      if (canWrite && !canWrite()) return false;
      bridge.controller.setText(text);
      return true;
    }
    editor.focus({preventScroll: true});
    if (!moveCaretToEnd(editor) || (canWrite && !canWrite())) return false;
    document.execCommand("insertText", false, text);
    return true;
  }

  function clearInjectedText(editor, text) {
    if (!sameEditorText(editorText(editor), text)) {
      return false;
    }
    const bridge = composerBridge(editor);
    if (typeof bridge?.controller?.setText === "function") {
      bridge.controller.setText("");
      return sameEditorText(editorText(editor), "");
    }
    editor.focus({preventScroll: true});
    if (!selectEditorContents(editor)) return false;
    document.execCommand("delete", false);
    return normalizedEditorText(editorText(editor)).trim() === "";
  }

  function clearInjectedCopies(threadID, expectedEditor, text) {
    const current = editorFor(threadID).editor;
    for (const candidate of [expectedEditor, current]) {
      if (
        candidate &&
        sameEditorText(editorText(candidate), text)
      ) {
        clearInjectedText(candidate, text);
      }
    }
  }

  function composerIsCurrent(threadID, root, editor) {
    const current = editorFor(threadID);
    return Boolean(
      editor?.isConnected &&
      root?.isConnected &&
      current.root === root &&
      current.editor === editor
    );
  }

  async function submitComposer(threadID, expectedRoot, expectedEditor) {
    if (!composerIsCurrent(threadID, expectedRoot, expectedEditor)) {
      return {error: "target_composer_replaced", kind: ""};
    }
    const {editor, root} = editorFor(threadID);
    const button = findSendButton(root);
    if (button) {
      button.click();
      return {error: "", kind: "button"};
    }
    const bridge = composerBridge(editor);
    if (!bridge) return {error: "native_send_unavailable", kind: ""};
    if (bridge.props?.submitReady === false) {
      return {error: "composer_not_submit_ready", kind: ""};
    }
    if (typeof bridge.props?.onSubmit !== "function") {
      return {error: "native_send_unavailable", kind: ""};
    }
    bridge.props.onSubmit();
    return {error: "", kind: "composer-onSubmit"};
  }

  function makeResult(status, payload, digest, extra = {}) {
    return {
      schema: SCHEMA,
      status,
      idempotencyKey: payload?.idempotencyKey ?? "",
      targetThreadID: payload?.targetThreadID ?? "",
      marker: digest ? markerFor(digest) : "",
      error: "",
      receipt: null,
      replayed: false,
      ...extra,
    };
  }

  function replayResult(entry, payload) {
    const status = entry.status === "sending" ? "unknown" : entry.status;
    const error = entry.status === "sending"
      ? "interrupted_delivery"
      : entry.error ?? "";
    return makeResult(status, payload, entry.digest, {
      error,
      receipt: entry.receipt ?? null,
      replayed: true,
    });
  }

  function sidebarAllowsTarget(id, projectId, policy) {
    if (globalThis.location?.protocol !== "app:") return true;
    return typeof managedTargetCheck === "function" && managedTargetCheck(id, projectId, policy) === true;
  }

  async function deliverLocked(payload, digest, payloadHash) {
    let ledgerWritten = false;
    let messageDelivered = false;
    const currentLedger = readLedger(digest);
    if (currentLedger.error) {
      return makeResult("blocked", payload, digest, {
        error: currentLedger.error,
      });
    }
    if (currentLedger.entry) {
      if (currentLedger.entry.payloadHash !== payloadHash) {
        return makeResult("blocked", payload, digest, {
          error: "idempotency_conflict",
        });
      }
      if (currentLedger.entry.status === "sending") {
        ledgerWritten = writeLedger(digest, {
          idempotencyKey: payload.idempotencyKey,
          targetThreadID: payload.targetThreadID,
          payloadHash,
          status: "unknown",
          error: "interrupted_delivery",
          receipt: currentLedger.entry.receipt ?? null,
        });
      }
      return replayResult(currentLedger.entry, payload);
    }

    const identity = await verifyTarget(payload);
    if (identity.error) {
      return makeResult("blocked", payload, digest, {
        error: identity.error,
        detail: identity.detail ?? "",
      });
    }

    const stillLocal = () => sidebarAllowsTarget(payload.targetThreadID, identity.project?.id);
    if (!stillLocal()) return makeResult("blocked", payload, digest, {error: "sidebar_target_unverified"});
    const ui = await captureUIState();
    if (ui.error) {
      return makeResult("blocked", payload, digest, {error: ui.error});
    }
    const marker = markerFor(digest);

    async function attempt() {
      const navigation = await navigateToThread(
        payload.targetThreadID,
        identity.thread?.section?.name ?? "",
        identity.thread?.name ?? ""
      );
      if (navigation.error) {
        return makeResult("blocked", payload, digest, {
          error: navigation.error,
        });
      }
      const {root, editor} = editorFor(payload.targetThreadID);
      if (!root || !editor) {
        return makeResult("blocked", payload, digest, {
          error: "target_composer_unavailable",
        });
      }
      if (!editor.isContentEditable) {
        return makeResult("blocked", payload, digest, {
          error: "target_composer_not_editable",
        });
      }
      const existing = messageReadback(marker);
      if (existing.state === "duplicate") {
        return makeResult("blocked", payload, digest, {
          error: existing.error,
          detail: {markerMatches: existing.count},
        });
      }
      if (existing.state === "delivered") {
        const recovered = makeResult("delivered", payload, digest, {
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: true,
            recoveredFromMessage: true,
          },
        });
        ledgerWritten = writeLedger(digest, {
          idempotencyKey: payload.idempotencyKey,
          targetThreadID: payload.targetThreadID,
          payloadHash,
          status: "delivered",
          error: "",
          receipt: recovered.receipt,
        });
        messageDelivered = true;
        if (!ledgerWritten) {
          return makeResult("unknown", payload, digest, {
            error: "relay_ledger_write_failed",
            receipt: {
              ...recovered.receipt,
              messageReadback: true,
            },
          });
        }
        return recovered;
      }
      const draft = hasDraft(editor, root);
      if (draft.draft) {
        return makeResult("blocked", payload, digest, {
          error: "target_composer_draft",
        });
      }

      ledgerWritten = writeLedger(digest, {
        idempotencyKey: payload.idempotencyKey,
        targetThreadID: payload.targetThreadID,
        payloadHash,
        status: "sending",
        error: "",
        receipt: {
          kind: "managed-page-cdp-ui",
          targetThreadID: payload.targetThreadID,
          marker,
          messageReadback: false,
        },
      });
      if (!ledgerWritten) {
        return makeResult("blocked", payload, digest, {
          error: "relay_ledger_unavailable",
        });
      }

      const text = taskText(payload, marker);
      if (!stillLocal() || !injectText(editor, text, stillLocal)) {
        return makeResult("unknown", payload, digest, {
          error: "composer_injection_unconfirmed",
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: false,
          },
        });
      }
      const injected = await waitFor(() =>
        sameEditorText(editorText(editor), text)
      );
      if (!injected) {
        const mismatch = textMismatch(editorText(editor), text);
        clearInjectedText(editor, text);
        return makeResult("unknown", payload, digest, {
          error: "composer_injection_unconfirmed",
          detail: mismatch,
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: false,
          },
        });
      }
      const send = await waitFor(() => {
        if (!composerIsCurrent(payload.targetThreadID, root, editor)) {
          return {replaced: true};
        }
        const button = findSendButton(root);
        if (button) return {button, kind: "button"};
        const bridge = composerBridge(editor);
        return typeof bridge?.props?.onSubmit === "function" &&
          bridge.props?.submitReady !== false
          ? {button: null, kind: "composer-onSubmit"}
          : null;
      });
      if (!send) {
        clearInjectedText(editor, text);
        return makeResult("unknown", payload, digest, {
          error: "native_send_unavailable",
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: false,
          },
        });
      }
      if (send.replaced) {
        clearInjectedCopies(
          payload.targetThreadID,
          editor,
          text
        );
        return makeResult("unknown", payload, digest, {
          error: "target_composer_replaced",
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: false,
          },
        });
      }
      if (
        !stillLocal() || !composerIsCurrent(payload.targetThreadID, root, editor) ||
        !sameEditorText(editorText(editor), text)
      ) {
        const replaced = !composerIsCurrent(
          payload.targetThreadID,
          root,
          editor
        );
        clearInjectedCopies(
          payload.targetThreadID,
          editor,
          text
        );
        return makeResult("unknown", payload, digest, {
          error: replaced
            ? "target_composer_replaced"
            : "page_changed_before_send",
          detail: replaced
            ? null
            : textMismatch(editorText(editor), text),
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: false,
          },
        });
      }

      const submit = await submitComposer(
        payload.targetThreadID,
        root,
        editor
      );
      if (submit.error) {
        clearInjectedCopies(
          payload.targetThreadID,
          editor,
          text
        );
        return makeResult("unknown", payload, digest, {
          error: submit.error,
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: false,
          },
        });
      }
      const readback = await waitFor(() => {
        const current = messageReadback(marker);
        return current.state === "delivered" ? current : null;
      });
      const finalReadback = readback ?? messageReadback(marker);
      messageDelivered = finalReadback.state === "delivered";
      return readback
        ? makeResult("delivered", payload, digest, {
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: true,
            submit: submit.kind,
          },
        })
        : makeResult("unknown", payload, digest, {
          error: finalReadback.state === "duplicate"
            ? "marker_duplicate"
            : "message_readback_unconfirmed",
          detail: {markerMatches: finalReadback.count},
          receipt: {
            kind: "managed-page-cdp-ui",
            targetThreadID: payload.targetThreadID,
            marker,
            messageReadback: false,
          },
        });
    }

    let outcome;
    try {
      outcome = await attempt();
    } catch (error) {
      outcome = makeResult(
        ledgerWritten ? "unknown" : "blocked",
        payload,
        digest,
        {
          error: error instanceof Error
            ? error.message
            : String(error ?? "relay_failed"),
        }
      );
    }
    let restored;
    try {
      restored = await restoreUIState(ui);
    } catch (error) {
      restored = {
        ok: false,
        draftRestored: false,
        attachmentsRestored: false,
        sectionsRestored: false,
        scrollRestored: false,
        originalThreadID: ui.originalThreadID,
        error: error instanceof Error
          ? error.message
          : "original_context_restore_failed",
      };
    }
    if (!restored.ok) {
      outcome = makeResult("unknown", payload, digest, {
        error: restored.error || "original_context_restore_failed",
        receipt: {
          kind: "managed-page-cdp-ui",
          targetThreadID: payload.targetThreadID,
          marker,
          messageReadback: messageDelivered,
        },
        restore: restored,
      });
    } else {
      outcome.restore = restored;
      outcome.receipt = {
        ...(outcome.receipt ?? {}),
        originalThreadID: restored.originalThreadID,
        originalRestored: true,
      };
    }
    if (disposed && outcome.status === "delivered") {
      outcome.status = "unknown";
      outcome.error = "runtime_disposed_after_send";
    }
    if (ledgerWritten) {
      const wroteFinal = writeLedger(digest, {
        idempotencyKey: payload.idempotencyKey,
        targetThreadID: payload.targetThreadID,
        payloadHash,
        status: outcome.status,
        error: outcome.error,
        receipt: outcome.receipt,
      });
      if (!wroteFinal && outcome.status === "delivered") {
        outcome.status = "unknown";
        outcome.error = "relay_ledger_write_failed";
      }
    }
    lastResult = outcome;
    return outcome;
  }

  async function deliver(payload) {
    if (disposed) {
      return makeResult("blocked", payload, "", {
        error: "runtime_disposed",
      });
    }
    const validated = validatePayload(payload);
    if (validated.error) {
      return makeResult("blocked", payload, "", {
        error: validated.error,
      });
    }
    const normalized = validated.value;
    const digest = await sha256([
      SCHEMA,
      normalized.targetThreadID,
      normalized.expectedRepository,
      normalized.idempotencyKey,
    ].join("\n"));
    const payloadHash = await sha256(payloadFingerprint(normalized));
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request !== "function") {
      return makeResult("blocked", normalized, digest, {
        error: "delivery_lock_unavailable",
      });
    }
    try {
      return await locks.request(
        LOCK_NAME,
        {mode: "exclusive"},
        () => deliverLocked(normalized, digest, payloadHash)
      );
    } catch (error) {
      return makeResult("blocked", normalized, digest, {
        error: error instanceof Error
          ? error.message
          : "delivery_lock_failed",
      });
    }
  }

  // Only the local host supplies this context. Never derive grants from wire arguments.
  const MODULE = "codex-use";
  const receipts = createReceiptStore();
  const token = {type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$"};
  const threadId = {type: "string", pattern: "^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$"};
  const message = {type: "string", minLength: 1, maxLength: 8000};
  const inputs = new Map([
    ["thread.list", {}],
    ["thread.read", {threadId}],
    ["message.enqueue", {threadId, message}],
    ["message.result", {threadId, enqueueId: token}],
  ]);

  function exactFields(value, fields) {
    return value && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === fields.length &&
      fields.every(field => Object.hasOwn(value, field));
  }

  function validString(value, schema) {
    return typeof value === "string" && value.trim().length > 0 &&
      (!schema.pattern || new RegExp(schema.pattern, "u").test(value)) &&
      (!schema.maxLength || value.length <= schema.maxLength);
  }

  // The local host installs this fixed, synchronous reader before loading the bundle.
  // Never accept a policy reader or turn binding from the incoming request.
  const authority = globalThis.__smartShadowCodexUseAuthority;
  const readAuthority = authority?.current;
  const claimEnqueue = authority?.claimEnqueue;
  const managedGateway = globalThis.location?.protocol === "app:";
  const attachedDocument = globalThis.document;
  let detached = false;
  function detachGateway() { detached = true; }
  globalThis.addEventListener?.("pagehide", detachGateway, {once: true});

  function currentPolicy() {
    if (disposed || detached || globalThis.document !== attachedDocument) return null;
    if (typeof managedIdentity !== "undefined" && managedIdentity && !managedIdentityCurrent()) return null;
    try {
      if (authority && authority === globalThis.__smartShadowCodexUseAuthority) {
        return authority.current === readAuthority ? readAuthority.call(authority) : null;
      }
    } catch {
      // Missing or disconnected host.
    }
    return null;
  }

  function allowed(context, tool, policy = currentPolicy()) {
    if (!policy || !context || !validString(policy.documentEpoch, token) ||
        (typeof managedIdentity !== "undefined" && managedIdentity &&
          policy.documentEpoch !== managedIdentity.documentEpoch) ||
        context.documentEpoch !== policy.documentEpoch || context.generation !== policy.generation ||
        context.projectId !== policy.projectId ||
        policy.paused !== false || policy.roleId !== "supervisor-specialist" ||
        !validString(policy.projectId, token) || !validString(policy.generation, token) ||
        context?.subject !== policy.subject || context.windowBindingId !== policy.windowBindingId ||
        !Array.isArray(policy.grants) || !policy.grants.includes(MODULE + "/" + tool) ||
        !Array.isArray(policy.threadIds) || !Array.isArray(context.threadIds) ||
        !context.threadIds.every(id => policy.threadIds.includes(id))) return false;
    if (disposed || context?.paused !== false || !validString(context.subject, token) ||
        !validString(context.windowBindingId, token) ||
        !Array.isArray(context.grants) || !context.grants.includes(MODULE + "/" + tool) ||
        !Array.isArray(context.threadIds) || !context.threadIds.length ||
        !context.threadIds.every(id => validString(id, threadId))) return false;
    // The page role is shared by managers and specialists. Only the host can
    // attest to the current manager for this project. Never infer it from a row.
    if (tool.startsWith("message.") && (
        (managedGateway && (!Array.isArray(policy.bindings) ||
          (tool === "message.enqueue" && (typeof claimEnqueue !== "function" ||
            authority.claimEnqueue !== claimEnqueue)))) ||
        policy.messagesEnabled !== true || policy.targetRole !== "manager" ||
        !validString(policy.managerThreadId, threadId) ||
        policy.threadIds.length !== 1 || policy.threadIds[0] !== policy.managerThreadId ||
        context.threadIds.length !== 1 || context.threadIds[0] !== policy.managerThreadId ||
        !sidebarAllowsTarget(policy.managerThreadId, policy.projectId, policy)
    )) return false;
    const role = globalThis.__smartShadowCodexWindowRole;
    return role?.schemaVersion === 1 && role.roleId === "supervisor-specialist" &&
      role.windowBindingId === context.windowBindingId &&
      document.documentElement.dataset.codexPlusWindowRole === role.roleId;
  }

  function discover(context) {
    const result = [];
    for (const [tool, properties] of inputs) {
      if (!allowed(context, tool)) continue;
      result.push({
        module: MODULE, tool, write: tool === "message.enqueue",
        inputSchema: {type: "object", properties, required: Object.keys(properties),
          additionalProperties: false},
        outputSchema: {type: "object", required: ["state"], additionalProperties: false,
          properties: {state: {type: "string"}, threadId,
            threadIds: {type: "array", items: threadId}, turnCount: {type: "integer"},
            result: {type: "string"}, truncated: {type: "boolean"}}},
      });
    }
    const live = currentPolicy();
    return live && result.every(item => allowed(context, item.tool, live))
      ? structuredClone(result) : [];
  }

  function targetArea(id) {
    const current = currentConversationID();
    if (current.error || current.threadID !== id) return null;
    const {area} = mainFocusArea();
    const {root, marker} = composerRoot(id);
    const raw = marker?.getAttribute("data-above-composer-conversation-id");
    if (raw !== id && raw !== "local:" + id) return null;
    return area && root && area.contains(root) ? area : null;
  }

  function receiptNode(area, marker) {
    const nodes = [...area.querySelectorAll(
      '[role="group"][aria-label^="Preview queued message"],[data-user-message-bubble]'
    )].filter(node => node.textContent.includes(marker));
    return nodes.length === 1 ? nodes[0] : null;
  }

  async function receiptState(area, record, enqueueId, includeResult, current, key, raw) {
    const unknown = {state: "unknown"};
    const marker = "[[cu:" + record.markerId + "]]";
    const node = receiptNode(area, marker);
    const text = node?.textContent;
    if (!text?.startsWith(marker + "\n")) return unknown;
    const body = text.slice(marker.length + 1);
    const digest = await sha256(JSON.stringify([record.threadId, body]));
    // Re-evaluate the same evidence after releasing the Web Lock. Never carry
    // assistant text across an async boundary.
    async function inspect(expectedRaw, disclose = false) {
      if (await receipts.get(key) !== expectedRaw) return unknown;
      const policy = current();
      if (!policy || targetArea(record.threadId) !== area ||
          digest !== record.digest || receiptNode(area, marker) !== node || node.textContent !== text) {
        return unknown;
      }
      if (!node.matches("[data-user-message-bubble]")) {
        if (managedGateway) {
          const matches = policy.bindings.filter(item => item.enqueueId === enqueueId ||
            item.markerId === record.markerId);
          const queued = matches[0];
          if (matches.length !== 1 || queued.state !== "queued" || queued.turnId ||
              queued.enqueueId !== enqueueId || queued.markerId !== record.markerId ||
              queued.threadId !== record.threadId || queued.digest !== digest ||
              !validString(queued.queueId, token) ||
              policy.bindings.some(item => item !== queued && item.queueId === queued.queueId)) return unknown;
        }
        return record.turnId ? unknown : {state: "queued"};
      }
      const turn = node.closest("[data-content-search-turn-key]");
      const turnId = turn?.getAttribute("data-content-search-turn-key");
      if (!validString(turnId, token) || !area.contains(turn) ||
          [...area.querySelectorAll("[data-content-search-turn-key]")]
            .filter(item => item.getAttribute("data-content-search-turn-key") === turnId).length !== 1 ||
          turn.querySelectorAll("[data-user-message-bubble]").length !== 1 ||
          (record.turnId && turnId !== record.turnId) || !Array.isArray(policy.bindings)) return unknown;
      // A marker alone can be copied. Require a one-to-one mapping in the host ledger.
      const bindings = policy.bindings.filter(item => item.enqueueId === enqueueId ||
        item.markerId === record.markerId || item.turnId === turnId);
      const binding = bindings[0];
      if (bindings.length !== 1 || binding.enqueueId !== enqueueId ||
          binding.markerId !== record.markerId || binding.digest !== digest ||
          binding.threadId !== record.threadId || binding.turnId !== turnId) return unknown;
      if (!record.turnId) {
        record.turnId = turnId;
        const updated = JSON.stringify(record);
        await receipts.save(key, updated, expectedRaw);
        return inspect(updated, disclose);
      }
      const status = managedGateway ? binding.state : turn.getAttribute("data-turn-status");
      if (managedGateway && !["consumed","executing","completed","failed","interrupted"].includes(status)) {
        return unknown;
      }
      if (status === "failed" || status === "interrupted") return {state: status};
      const output = turn.querySelectorAll("[data-response-update-item]");
      if (status !== "completed") return {state: managedGateway ? status : (output.length ? "executing" : "consumed")};
      if (!includeResult) return {state: "completed"};
      const answers = [...output].filter(item => item.matches('[data-conversation-role="assistant"]'));
      const answer = answers[0];
      if (answers.length !== 1 || answer.closest("[data-content-search-turn-key]") !== turn ||
          answer.closest("[data-user-message-bubble]") || !answer.innerText.trim() ||
          !validString(binding.responseId, token) ||
          answer.getAttribute("data-response-update-item") !== binding.responseId) return unknown;
      if (!disclose) return {state: "completed"};
      const result = answer.innerText;
      return {state: "completed", result: result.slice(0, 8000), truncated: result.length > 8000};
    }
    const first = await inspect(raw);
    if (!includeResult || first.state === "unknown") return first;
    const expectedRaw = JSON.parse(raw).turnId ? raw : JSON.stringify(record);
    const initialState = first.state;
    return async () => {
      const final = await inspect(expectedRaw, true);
      return final.state === initialState ? final : unknown;
    };
  }

  function queueControls(root) {
    return [...root.querySelectorAll(
      'button[aria-label="Queue"],button[aria-label="Queue message"],button[aria-label="加入队列"]'
    )].filter(visible);
  }

  function canStageQueue(root) {
    const queues = queueControls(root);
    if (queues.length) return queues.length === 1;
    // A running turn may only render its Queue action once text exists.
    // Stop is solely a pre-input signal. Never retain or invoke it.
    if (!managedGateway) return false;
    const actions = [...root.querySelectorAll(
      'button[aria-label="Stop"],button[aria-label="停止"],button[aria-label="Send message"],' +
      'button[aria-label="Send"],button[aria-label="Steer"],button[aria-label="发送"],button[aria-label="引导"]'
    )].filter(visible);
    return actions.length === 1 && ["Stop", "停止"].includes(actions[0].getAttribute("aria-label"));
  }

  function queueButton(root) {
    const buttons = queueControls(root);
    const button = buttons[0];
    return buttons.length === 1 && !button.matches(":disabled") &&
      button.getAttribute("aria-busy") !== "true" &&
      button.getAttribute("aria-disabled") !== "true" ? button : null;
  }

  async function gatewayMessage(context, tool, args, requestId, current) {
    const policy = current();
    if (!policy) return {state: "denied"};
    const id = args.threadId;
    const writing = tool === "message.enqueue";
    const operation = await sha256(JSON.stringify([
      MODULE, context.subject, writing ? requestId : args.enqueueId,
    ]));
    // Keep the key stable across navigation so a new document cannot resend.
    const key = "codex-use.receipt.v1." + operation;
    const scopeDigest = await sha256(JSON.stringify([
      policy.projectId, policy.windowBindingId, policy.generation, policy.documentEpoch,
      ...(managedGateway ? [policy.targetProof.senderThreadId] : []),
    ]));

    const digest = writing ? await sha256(JSON.stringify([id, args.message])) : null;
    if (!current()) return {state: "denied"};
    const area = targetArea(id);
    if (!area) return {state: "target_mismatch"};
    const raw = await receipts.get(key);
    if (raw !== null) {
      const record = JSON.parse(raw);
      if (record.threadId !== id || (writing && record.digest !== digest)) {
        return {state: "conflict"};
      }
      if (!/^[a-f0-9]{64}$/u.test(record.markerId) ||
          record.projectId !== policy.projectId || record.scopeDigest !== scopeDigest) return {state: "unknown"};
      return receiptState(area, record, writing ? requestId : args.enqueueId, !writing, current, key, raw);
    }
    if (!writing) return {state: "unknown"};
    const {editor, root} = editorFor(id);
    if (!editor?.isContentEditable || !canStageQueue(root)) return {state: "queue_unavailable"};
    if (hasDraft(editor, root).draft || normalizedEditorText(editorText(editor))) {
      return {state: "draft"};
    }
    const markerId = crypto.randomUUID().replaceAll("-", "") +
      crypto.randomUUID().replaceAll("-", "");
    const marker = "[[cu:" + markerId + "]]";
    const text = marker + "\n" + args.message;
    const entry = {threadId: id, digest, markerId, scopeDigest, projectId: policy.projectId};
    if (managedGateway) {
      // The host atomically consumes a single-use permit, even if page storage
      // was cleared. Ambiguous claims must never open a second submission.
      const live = current();
      if (!live || live.bindings.some(item => item.enqueueId === requestId)) return {state: "unknown"};
      const claim = await claimEnqueue.call(authority, Object.freeze({
        ...entry, enqueueId: requestId, senderThreadId: live.targetProof.senderThreadId,
        subject: live.subject, generation: live.generation, documentEpoch: live.documentEpoch,
        windowBindingId: live.windowBindingId,
      }));
      const refreshed = current();
      if (!refreshed || claim?.state !== "claimed" || claim.markerId !== markerId ||
          claim.enqueueId !== requestId || claim.digest !== digest ||
          refreshed.bindings.some(item => item.enqueueId === requestId) ||
          await receipts.get(key) !== null) return {state: "unknown"};
    }
    const record = JSON.stringify(entry);
    // Persist before touching the composer. An interrupted attempt is reconciled only.
    await receipts.save(key, record);
    let submitted = false;
    try {
      if (!current() || targetArea(id) !== area || !composerIsCurrent(id, root, editor) ||
          hasDraft(editor, root).draft) return {state: "denied"};
      const canWrite = () => current() && targetArea(id) === area &&
        composerIsCurrent(id, root, editor) && canStageQueue(root) &&
        !hasDraft(editor, root).draft && !normalizedEditorText(editorText(editor));
      if (!injectText(editor, text, canWrite)) return {state: "unknown"};
      const button = await waitFor(() => {
        if (!current() || targetArea(id) !== area || !composerIsCurrent(id, root, editor) ||
            root.querySelector(ATTACHMENT_SELECTOR) || queueControls(root).length > 1) return "abort";
        return queueButton(root);
      }, 1000);
      if (!current()) return {state: "denied"};
      if (!button || await receipts.get(key) !== record ||
          targetArea(id) !== area || queueButton(root) !== button ||
          !composerIsCurrent(id, root, editor) || root.querySelector(ATTACHMENT_SELECTOR) ||
          editorText(editor) !== text) return {state: "unknown"};
      if (!current()) return {state: "denied"};
      if (queueButton(root) !== button || !composerIsCurrent(id, root, editor) || root.querySelector(ATTACHMENT_SELECTOR) ||
          editorText(editor) !== text) return {state: "unknown"};
      submitted = true;
      button.click();
      const receipt = await waitFor(() => {
        if (!current() || targetArea(id) !== area) return {state: "unknown"};
        if (!receiptNode(area, marker)) return null;
        return receiptState(area, entry, requestId, false, current, key, record);
      }, 1000);
      return receipt ?? {state: "unknown"};
    } finally {
      if (!submitted && composerIsCurrent(id, root, editor) && editorText(editor) === text && !root.querySelector(ATTACHMENT_SELECTOR)) {
        clearInjectedText(editor, text);
      }
    }
  }

  async function gatewayCall(context, request) {
    if (!exactFields(request, ["module", "tool", "arguments", "requestId"]) ||
        request.module !== MODULE || !inputs.has(request.tool) ||
        !validString(request.requestId, token)) return {state: "invalid"};
    const {tool, arguments: args, requestId} = request;
    const fields = inputs.get(tool);
    if (!exactFields(args, Object.keys(fields)) ||
        !Object.entries(fields).every(([field, schema]) => validString(args[field], schema))) {
      return {state: "invalid"};
    }
    const policy = currentPolicy();
    if (!allowed(context, tool, policy)) return {state: "denied"};
    const {generation, documentEpoch, projectId, subject, windowBindingId} = policy;
    const target = args.threadId;
    const sender = policy.targetProof?.senderThreadId;
    const current = () => {
      const live = currentPolicy();
      return allowed(context, tool, live) && (!target || context.threadIds.includes(target)) &&
        live.targetProof?.senderThreadId === sender && live.generation === generation && live.documentEpoch === documentEpoch &&
        live.projectId === projectId && live.subject === subject &&
        live.windowBindingId === windowBindingId ? live : null;
    };
    if (tool === "thread.list") {
      const threadIds = [...new Set(context.threadIds)].filter(id => {
        const rows = threadRows(id);
        if (rows.length !== 1 || !visible(rows[0])) return false;
        const raw = rows[0].getAttribute("data-app-action-sidebar-thread-id");
        return raw === id || raw === "local:" + id;
      });
      const live = current();
      return live && threadIds.every(id => live.threadIds.includes(id) && context.threadIds.includes(id))
        ? {state: "ok", threadIds} : {state: "denied"};
    }
    if (!context.threadIds.includes(args.threadId)) return {state: "denied"};
    if (tool === "thread.read") {
      const area = targetArea(args.threadId);
      if (!area) return {state: "target_mismatch"};
      const turnCount = area.querySelectorAll("[data-content-search-turn-key]").length;
      return current() && targetArea(target) === area
        ? {state: "ok", threadId: target, turnCount} : {state: "denied"};
    }
    if (!globalThis.navigator?.locks?.request) return {state: "lock_unavailable"};
    try {
      const snapshot = structuredClone(args);
      const result = await navigator.locks.request(LOCK_NAME, {mode: "exclusive"},
        () => gatewayMessage(context, tool, snapshot, requestId, current));
      if (!current()) return {state: "denied"};
      return typeof result === "function" ? await result() : result;
    } catch {
      return {state: "unknown"};
    }
  }

  const codexUse = Object.freeze({discover, call: gatewayCall});

  function status() {
    return {
      installed: true,
      schema: SCHEMA,
      version: VERSION,
      protocol: PROTOCOL,
      phase: disposed ? "disposed" : "ready",
      lastResult,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    globalThis.removeEventListener?.("pagehide", detachGateway);
    if (globalThis.__codexUse === codexUse) delete globalThis.__codexUse;
    if (appServerMessageListener) {
      window.removeEventListener("message", appServerMessageListener);
      appServerMessageListener = null;
    }
    for (const pending of appServerPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("runtime_disposed"));
    }
    appServerPending.clear();
    if (globalThis.__codexPlusSupervisorRelay === api) {
      delete globalThis.__codexPlusSupervisorRelay;
    }
  }

  const api = {
    version: VERSION,
    protocol: PROTOCOL,
    schema: SCHEMA,
    deliver,
    status,
    dispose,
  };
  globalThis.__codexPlusSupervisorRelay = api;
  globalThis.__codexUse = codexUse;
  return api.status();
})()
