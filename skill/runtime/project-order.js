;(() => {
  const PROTOCOL = 1;
  const STORAGE_PREFIX = "codex-plus.project-group-activity.v1.";
  const PROJECTS_SECTION = /^(projects?|项目)$/i;
  const STATUS_CHUNK_SIZE = 100;
  const old = globalThis.__codexPlusProjectOrder;
  old?.dispose?.();

  let disposed = false;
  let observer = null;
  let timer = null;
  let phase = "waiting-for-projects";
  let reason = "";
  let bootstrap = null;
  let catalogRows = [];
  let catalogByThread = new Map();
  let unreadByThread = new Map();
  let threadStates = new Map();
  let threadRevisions = new Map();
  let labelPaths = new Map();
  let times = new Map();
  let ownTimes = new Map();
  let stateByProject = new Map();
  let listBases = new WeakMap();
  let managedLists = new Set();
  let lastOrder = [];
  let lastProjects = [];
  let lastLegacy = null;
  let lastTable = null;
  let storage = null;
  let storageKey = "";
  let navigationRoot = null;
  let navigationRef = null;
  let interactionKind = "";
  let interactionIdentity = "";
  let interactionSource = "";
  let lastReleaseReason = "";
  let tabFocusPending = false;
  let appServerSequence = 0;
  let appServerPending = new Map();
  let statusTimer = null;
  let statusGeneration = 0;
  let statusSignature = "";
  let statusPending = false;
  let statusReady = false;
  let statusError = "";
  let statusQueries = 0;

  try {
    storage = globalThis.localStorage;
  } catch {
    storage = null;
  }

  const randomID = () =>
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  storageKey = STORAGE_PREFIX + randomID();

  function mergeStored() {
    if (!storage) return;
    try {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key?.startsWith(STORAGE_PREFIX)) continue;
        const saved = JSON.parse(storage.getItem(key) ?? "null");
        if (saved?.version !== 1 || !saved.times) continue;
        for (const [project, timestamp] of Object.entries(saved.times)) {
          if (!Number.isFinite(timestamp)) continue;
          times.set(project, Math.max(times.get(project) ?? 0, timestamp));
        }
      }
    } catch {}
  }

  function persistTimes() {
    if (!storage || ownTimes.size === 0) return;
    try {
      storage.setItem(
        storageKey,
        JSON.stringify({
          version: 1,
          times: Object.fromEntries(ownTimes),
        }),
      );
    } catch {}
  }

  function text(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function normalizedPath(value) {
    return text(value).replace(/\\/g, "/").replace(/\/+$/u, "");
  }

  function milliseconds(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    return number < 1e12 ? number * 1000 : number;
  }

  function threadID(key) {
    const match =
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
        text(key),
      );
    return match?.[1] ?? "";
  }

  function applyBootstrap(value) {
    if (!value || typeof value !== "object") return;
    bootstrap = value;
    catalogRows = Array.isArray(value.catalogEntries)
      ? value.catalogEntries.filter(
          entry => entry && typeof entry === "object",
        )
      : [];
    catalogByThread = new Map();
    unreadByThread = new Map();
    for (const entry of catalogRows) {
      const timestamp = Math.max(
        milliseconds(entry.sourceUpdatedAt),
        milliseconds(entry.sourceRecencyAt),
      );
      const id = threadID(entry.threadId);
      if (!id) continue;
      if (timestamp > 0) {
        catalogByThread.set(
          id,
          Math.max(catalogByThread.get(id) ?? 0, timestamp),
        );
      }
      if (typeof entry.startupReadState?.hasUnreadTurn === "boolean") {
        unreadByThread.set(
          id,
          Boolean(entry.startupReadState.hasUnreadTurn),
        );
      }
    }
    labelPaths = new Map();
    const labels = value.workspaceRootOptions?.labels;
    if (labels && typeof labels === "object") {
      for (const [path, label] of Object.entries(labels)) {
        const key = text(label);
        const normalized = normalizedPath(path);
        if (!key || !normalized) continue;
        const paths = labelPaths.get(key) ?? [];
        paths.push(normalized);
        labelPaths.set(key, paths);
      }
    }
  }

  async function loadBootstrap() {
    try {
      const value = typeof managedIdentity !== "undefined" && managedIdentity
        ? await readManagedSidebar()
        : await globalThis.electronBridge?.getInitialSidebarBootstrap?.();
      if (disposed) return;
      applyBootstrap(value);
    } catch {
      if (!disposed) reason = "catalog-unavailable";
    }
    schedule();
  }

  function readGroup(header, label) {
    const key = Object.keys(header).find(name =>
      name.startsWith("__reactFiber$"),
    );
    let fiber = key ? header[key] : null;
    for (let depth = 0; fiber && depth < 40; depth += 1, fiber = fiber.return) {
      const group = fiber.memoizedProps?.group;
      if (
        group &&
        group.label === label &&
        group.projectId &&
        Array.isArray(group.threadKeys)
      ) {
        return group;
      }
    }
    return null;
  }

  function readTableRow(wrapper) {
    const rowNode =
      wrapper.querySelector?.("[data-project-row]") ?? wrapper;
    const key = Object.keys(rowNode).find(name =>
      name.startsWith("__reactFiber$"),
    );
    let fiber = key ? rowNode[key] : null;
    for (let depth = 0; fiber && depth < 50; depth += 1, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      const row = props?.row;
      if (row?.group?.projectId) return row;
      if (
        row?.projectId &&
        (Array.isArray(row.localThreadKeys) ||
          Array.isArray(row.matchingThreadKeys))
      ) {
        return row;
      }
      const group = props?.group;
      if (
        group?.projectId &&
        Array.isArray(group.threadKeys)
      ) {
        return {
          group,
          modifiedAt: props.modifiedAt,
          name: props.name ?? group.label,
          projectId: group.projectId,
        };
      }
    }
    return null;
  }

  function threadKeysForTableRow(row) {
    const values = [];
    if (Array.isArray(row?.group?.threadKeys)) {
      values.push(...row.group.threadKeys);
    }
    if (Array.isArray(row?.localThreadKeys)) {
      values.push(...row.localThreadKeys);
    }
    if (Array.isArray(row?.matchingThreadKeys)) {
      values.push(...row.matchingThreadKeys);
    }
    return [...new Set(values.filter(value => typeof value === "string"))];
  }

  function tableGroup(row) {
    if (row?.group) return row.group;
    return {
      label: text(row?.name),
      projectId: text(row?.projectId),
      threadKeys: threadKeysForTableRow(row),
    };
  }

  function hasUnread(header) {
    if (
      header.querySelector(
        'span[aria-hidden="true"].rounded-full.bg-accent',
      )
    ) {
      return true;
    }
    return [...header.querySelectorAll('span[aria-hidden="true"]')].some(
      badge => {
        const bounds = badge.getBoundingClientRect();
        if (
          bounds.width <= 0 ||
          bounds.height <= 0 ||
          bounds.width > 10 ||
          bounds.height > 10
        ) {
          return false;
        }
        const style = getComputedStyle(badge);
        const radius = Number.parseFloat(style.borderTopLeftRadius);
        const background = style.backgroundColor;
        return (
          radius >= bounds.width / 2 &&
          background !== "rgba(0, 0, 0, 0)" &&
          background !== "transparent"
        );
      },
    );
  }

  function domTaskState(header) {
    if (!header) {
      return {priority: 3, labels: [], unread: false};
    }
    const labels = [...header.querySelectorAll('[role="status"]')]
      .map(
        status =>
          text(status.getAttribute("aria-label")) ||
          text(status.getAttribute("title")) ||
          text(status.textContent),
      )
      .filter(Boolean);
    const workingWithoutLabel = [...header.querySelectorAll('[role="status"]')]
      .some(status => Boolean(status.querySelector("[data-loading-indicator]")));
    const unread = hasUnread(header);
    let priority = unread ? 2 : 3;
    for (const label of labels) {
      const value = label.toLowerCase();
      if (
        /needs input|approval|attention|error|failed|待决|需要|审批|错误|失败/u
          .test(value)
      ) {
        priority = Math.min(priority, 0);
      } else if (
        /working|running|in progress|active|正在|运行中|工作中/u.test(value)
      ) {
        priority = Math.min(priority, 1);
      } else if (/unread|未读/u.test(value)) {
        priority = Math.min(priority, 2);
      }
    }
    if (workingWithoutLabel) priority = Math.min(priority, 1);
    return {priority, labels, unread};
  }

  function nativeThreadUnread(row) {
    const key = Object.keys(row ?? {}).find(name =>
      name.startsWith("__reactFiber$"),
    );
    let fiber = key ? row[key] : null;
    for (let depth = 0; fiber && depth < 60; depth += 1, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (typeof props?.isUnread === "boolean") return props.isUnread;
      if (typeof props?.hasUnreadTurn === "boolean") {
        return props.hasUnreadTurn;
      }
      const summary =
        props?.threadSummary ??
        props?.summary ??
        props?.thread;
      if (typeof summary?.hasUnreadTurn === "boolean") {
        return summary.hasUnreadTurn;
      }
    }
    return undefined;
  }

  function nativeUnreadByThread(scope) {
    const states = new Map();
    for (const row of scope?.querySelectorAll?.(
      "[data-app-action-sidebar-thread-id]",
    ) ?? []) {
      const id = threadID(
        row.getAttribute("data-app-action-sidebar-thread-id"),
      );
      if (!id) continue;
      const unread = nativeThreadUnread(row);
      if (typeof unread !== "boolean") continue;
      states.set(id, unread || states.get(id) === true);
    }
    return states;
  }

  function reconcileNativeUnread(id, nativeUnread) {
    if (typeof nativeUnread !== "boolean") {
      return {explicit: false, value: undefined};
    }
    const record = threadStates.get(id);
    if (
      record?.readExplicit === true &&
      typeof record.unread === "boolean" &&
      record.unread === nativeUnread
    ) {
      threadStates.set(id, {...record, readExplicit: false});
      return {explicit: false, value: nativeUnread};
    }
    return {
      explicit: record?.readExplicit === true,
      value: nativeUnread,
    };
  }

  function apiThreadState(id, nativeUnread) {
    const record = threadStates.get(id);
    const status = record?.status;
    const native = reconcileNativeUnread(id, nativeUnread);
    const protocolUnread =
      typeof record?.unread === "boolean"
        ? record.unread
        : unreadByThread.has(id)
          ? Boolean(unreadByThread.get(id))
          : undefined;
    const unread =
      native.explicit && typeof record?.unread === "boolean"
        ? record.unread
        : native.value === true
          ? true
          : typeof protocolUnread === "boolean"
            ? protocolUnread
            : false;
    if (status?.type === "systemError") {
      return {
        known: true,
        kind: "attention",
        labels: ["error"],
        priority: 0,
        unread,
      };
    }
    if (status?.type === "active") {
      const flags = Array.isArray(status.activeFlags)
        ? status.activeFlags
        : [];
      if (
        flags.includes("waitingOnApproval") ||
        flags.includes("waitingOnUserInput")
      ) {
        return {
          known: true,
          kind: "attention",
          labels: flags,
          priority: 0,
          unread,
        };
      }
      return {
        known: true,
        kind: "active",
        labels: ["active"],
        priority: 1,
        unread,
      };
    }
    if (unread) {
      return {
        known: Boolean(
          status ||
          record?.readStateKnown ||
          unreadByThread.has(id) ||
          typeof nativeUnread === "boolean",
        ),
        kind: "unread",
        labels: ["unread"],
        priority: 2,
        unread: true,
      };
    }
    return {
      known: Boolean(
        status ||
        record?.readStateKnown ||
        typeof nativeUnread === "boolean",
      ),
      kind: "idle",
      labels: ["idle"],
      priority: 3,
      unread: false,
    };
  }

  function groupActivity(group, header = null, scope = null) {
    let priority = 3;
    let unread = false;
    let apiKnown = false;
    const labels = [];
    const keys = Array.isArray(group?.threadKeys) ? group.threadKeys : [];
    const nativeUnread = nativeUnreadByThread(scope);
    for (const key of keys) {
      const id = threadID(key);
      if (!id) continue;
      const state = apiThreadState(id, nativeUnread.get(id));
      if (state.known) apiKnown = true;
      priority = Math.min(priority, state.priority);
      unread = unread || state.unread;
      labels.push(...state.labels);
    }
    const dom = domTaskState(header);
    priority = Math.min(priority, dom.priority);
    unread = unread || dom.unread;
    labels.push(...dom.labels);
    const known = apiKnown || Boolean(header);
    return {
      apiKnown,
      known,
      labels: [...new Set(labels)],
      priority,
      source: known ? "app-server" : dom.labels.length || dom.unread ? "dom" : "none",
      unread,
    };
  }

  function threadTimestamp(record) {
    if (!record) return 0;
    return Math.max(
      milliseconds(record.recencyAt),
      milliseconds(record.updatedAt),
    );
  }

  function latestThreadTime(group) {
    let latest = 0;
    for (const key of group?.threadKeys ?? []) {
      const id = threadID(key);
      if (!id) continue;
      latest = Math.max(latest, threadTimestamp(threadStates.get(id)));
    }
    return latest;
  }

  function pathsForProject(label, group) {
    const values = [];
    if (Array.isArray(group?.rootPaths)) values.push(...group.rootPaths);
    if (group?.path) values.push(group.path);
    if (values.length === 0) values.push(...(labelPaths.get(label) ?? []));
    return [...new Set(values.map(normalizedPath).filter(Boolean))];
  }

  function latestCatalogTime(group, paths) {
    let latest = 0;
    if (Array.isArray(group?.threadKeys)) {
      for (const key of group.threadKeys) {
        const id = threadID(key);
        if (!id) continue;
        latest = Math.max(
          latest,
          catalogByThread.get(id) ?? 0,
          threadTimestamp(threadStates.get(id)),
        );
      }
    }
    if (latest > 0) return latest;
    for (const row of catalogRows) {
      const cwd = normalizedPath(row.cwd);
      if (
        !cwd ||
        !paths.some(path => cwd === path || cwd.startsWith(`${path}/`))
      ) {
        continue;
      }
      latest = Math.max(
        latest,
        milliseconds(row.sourceUpdatedAt),
        milliseconds(row.sourceRecencyAt),
      );
    }
    return latest;
  }

  function sectionTitle(list) {
    let node = list.parentElement;
    for (let depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
      const toggle = node.querySelector?.(
        "[data-app-action-sidebar-section-toggle]",
      );
      if (toggle && !list.contains(toggle)) {
        return text(toggle.innerText) || text(toggle.textContent);
      }
    }
    return "";
  }

  function targetLists() {
    return [...document.querySelectorAll('[role="list"]')].filter(list => {
      if (!list.querySelector("[data-sidebar-project-container-id]")) {
        return false;
      }
      return PROJECTS_SECTION.test(sectionTitle(list));
    });
  }

  function tableLists() {
    return [...document.querySelectorAll("[data-projects-rows]")].filter(
      list => Boolean(list.querySelector("[data-project-row-wrapper]")),
    );
  }

  function projectContainerFrom(target) {
    const node =
      target?.nodeType === 1 ? target : target?.parentElement ?? null;
    return node?.closest?.("[data-sidebar-project-container-id]") ?? null;
  }

  function tableWrapperFrom(target) {
    const node =
      target?.nodeType === 1 ? target : target?.parentElement ?? null;
    return node?.closest?.("[data-project-row-wrapper]") ?? null;
  }

  function identityFor(container, label = "") {
    return (
      text(container?.getAttribute?.("data-sidebar-project-container-id")) ||
      `label:${label}`
    );
  }

  function tableIdentity(wrapper) {
    const row = readTableRow(wrapper);
    if (!row) return "";
    const projectId =
      text(row.group?.projectId) || text(row.projectId);
    const label = text(row.name) || text(row.group?.label);
    return projectId ? `table:${projectId}` : `table-label:${label}`;
  }

  function isProjectsContainer(container) {
    const list = container?.closest?.('[role="list"]');
    return Boolean(list && PROJECTS_SECTION.test(sectionTitle(list)));
  }

  function isTableWrapper(wrapper) {
    return Boolean(wrapper?.closest?.("[data-projects-rows]"));
  }

  function currentInteractionContainer() {
    if (interactionKind !== "legacy" || !interactionIdentity) return null;
    for (const list of targetLists()) {
      const container = [
        ...list.querySelectorAll("[data-sidebar-project-container-id]"),
      ].find(item => identityFor(item) === interactionIdentity);
      if (container) return container;
    }
    return null;
  }

  function currentInteractionTable() {
    if (interactionKind !== "table" || !interactionIdentity) return null;
    for (const list of tableLists()) {
      for (const wrapper of list.querySelectorAll(
        "[data-project-row-wrapper]",
      )) {
        if (tableIdentity(wrapper) === interactionIdentity) return wrapper;
      }
    }
    return null;
  }

  function releaseInteraction(releaseReason, reschedule = true) {
    if (!interactionIdentity) return false;
    interactionKind = "";
    interactionIdentity = "";
    interactionSource = "";
    lastReleaseReason = releaseReason || "released";
    tabFocusPending = false;
    if (reschedule) schedule();
    return true;
  }

  function beginInteraction(container, source) {
    if (!container || !isProjectsContainer(container)) {
      releaseInteraction(`${source}-outside`);
      return false;
    }
    interactionKind = "legacy";
    interactionIdentity = identityFor(container);
    interactionSource = source;
    lastReleaseReason = "";
    tabFocusPending = false;
    return true;
  }

  function beginTableInteraction(wrapper, source) {
    const identity = tableIdentity(wrapper);
    if (!identity || !isTableWrapper(wrapper)) {
      releaseInteraction(`${source}-outside`);
      return false;
    }
    interactionKind = "table";
    interactionIdentity = identity;
    interactionSource = source;
    lastReleaseReason = "";
    tabFocusPending = false;
    return true;
  }

  function tableExpansionControl(wrapper) {
    return (
      wrapper.querySelector('[class*="project-toggle"][aria-expanded]') ||
      wrapper.querySelector("button[aria-expanded]") ||
      wrapper.querySelector("[aria-expanded]")
    );
  }

  function interactionIsOpen() {
    if (!interactionIdentity) return false;
    if (interactionKind === "table") {
      const wrapper = currentInteractionTable();
      if (!wrapper) {
        interactionKind = "";
        interactionIdentity = "";
        interactionSource = "";
        lastReleaseReason = "container-left";
        tabFocusPending = false;
        return false;
      }
      const toggle = tableExpansionControl(wrapper);
      if (toggle?.getAttribute("aria-expanded") === "false") {
        interactionKind = "";
        interactionIdentity = "";
        interactionSource = "";
        lastReleaseReason = "collapsed";
        tabFocusPending = false;
        return false;
      }
      return true;
    }
    const container = currentInteractionContainer();
    if (!container) {
      interactionKind = "";
      interactionIdentity = "";
      interactionSource = "";
      lastReleaseReason = "container-left";
      tabFocusPending = false;
      return false;
    }
    const header = container.querySelector(
      "[data-app-action-sidebar-project-label][data-app-action-sidebar-project-row]",
    );
    if (header?.getAttribute("aria-expanded") === "false") {
      interactionKind = "";
      interactionIdentity = "";
      interactionSource = "";
      lastReleaseReason = "collapsed";
      tabFocusPending = false;
      return false;
    }
    return true;
  }

  function nativeNavigationRef() {
    const root = document.querySelector("[data-sidebar-navigation-root]");
    if (!root) return null;
    if (root !== navigationRoot) {
      navigationRoot = root;
      navigationRef = null;
    }
    if (navigationRef) return navigationRef;
    const fiberKey = Object.keys(root).find(name =>
      name.startsWith("__reactFiber$"),
    );
    let fiber = fiberKey ? root[fiberKey] : null;
    while (fiber?.return) fiber = fiber.return;
    if (!fiber) return null;
    const seen = new Set();
    let visited = 0;
    let fallback = null;

    function find(node) {
      if (!node || navigationRef || seen.has(node) || visited >= 50_000) {
        return;
      }
      seen.add(node);
      visited += 1;
      if (node.memoizedProps?.sidebarRef && node.memoizedState) {
        let hook = node.memoizedState;
        for (let index = 0; hook && index < 20; index += 1, hook = hook.next) {
          const reference = hook.memoizedState;
          if (
            !reference ||
            typeof reference !== "object" ||
            !("current" in reference)
          ) {
            continue;
          }
          const cache = reference.current;
          if (
            cache &&
            typeof cache === "object" &&
            Array.isArray(cache.rows) &&
            "visited" in cache
          ) {
            navigationRef = reference;
            return;
          }
          if (index === 2) fallback = reference;
        }
      }
      find(node.child);
      find(node.sibling);
    }

    find(fiber);
    if (!navigationRef) navigationRef = fallback;
    return navigationRef;
  }

  function clearNativeNavigationCache() {
    const reference = nativeNavigationRef();
    const cache = reference?.current;
    if (
      !cache ||
      typeof cache !== "object" ||
      !Array.isArray(cache.rows) ||
      !("visited" in cache)
    ) {
      return false;
    }
    reference.current = null;
    return true;
  }

  function baseFor(list, item) {
    let bases = listBases.get(list);
    if (!bases) {
      bases = new Map();
      [...list.children].forEach((child, index) => bases.set(child, index));
      listBases.set(list, bases);
    }
    if (!bases.has(item)) bases.set(item, bases.size);
    managedLists.add(list);
    return bases.get(item);
  }

  function observeProjects(rows) {
    let changed = false;
    const current = new Map();
    for (const row of rows) {
      const signature =
        `${row.priority}|${row.unread}|${row.labels.join(",")}`;
      if (statusPending && !row.apiKnown) {
        current.set(row.identity, {
          apiKnown: row.apiKnown,
          known: row.known,
          priority: row.priority,
          unread: row.unread,
          signature,
        });
        continue;
      }
      const previous = stateByProject.get(row.identity);
      if (
        previous &&
        previous.known &&
        row.known &&
        !(row.apiKnown && !previous.apiKnown) &&
        previous.signature !== signature &&
        !(
          previous.unread &&
          !row.unread &&
          previous.priority === 2 &&
          row.priority === 3
        )
      ) {
        const timestamp = Date.now();
        times.set(row.identity, Math.max(times.get(row.identity) ?? 0, timestamp));
        ownTimes.set(
          row.identity,
          Math.max(ownTimes.get(row.identity) ?? 0, timestamp),
        );
        changed = true;
      }
      current.set(row.identity, {
        apiKnown: row.apiKnown,
        known: row.known,
        priority: row.priority,
        unread: row.unread,
        signature,
      });
    }
    stateByProject = current;
    if (changed) persistTimes();
  }

  function projectRowsLegacy(list) {
    const rows = [];
    for (const item of [...list.children]) {
      const container = item.querySelector?.(
        "[data-sidebar-project-container-id]",
      );
      const header = container?.querySelector?.(
        "[data-app-action-sidebar-project-label][data-app-action-sidebar-project-row]",
      );
      if (!container || !header) continue;
      const label =
        text(header.getAttribute("data-app-action-sidebar-project-label")) ||
        text(container.getAttribute("aria-label")) ||
        "(unnamed project)";
      const identity = identityFor(container, label);
      const group = readGroup(header, label);
      const paths = pathsForProject(label, group);
      const state = groupActivity(group, header, item);
      const observed = times.get(identity) ?? 0;
      const catalog = latestCatalogTime(group, paths);
      const timestamp = Math.max(observed, catalog);
      rows.push({
        base: baseFor(list, item),
        group,
        header,
        identity,
        apiKnown: state.apiKnown,
        known: state.known,
        item,
        label,
        priority: state.priority,
        unread: state.unread,
        labels: state.labels,
        catalog,
        timestamp,
        source:
          observed > 0 && observed >= catalog
            ? "observed"
            : catalog > 0
              ? "catalog"
              : "none",
        surface: "legacy",
        threadKeys: group?.threadKeys ?? [],
      });
    }
    return rows;
  }

  function projectRowsTable(list) {
    const rows = [];
    for (const item of [...list.children]) {
      if (!item.matches?.("[data-project-row-wrapper]")) continue;
      const row = readTableRow(item);
      if (!row) continue;
      const group = tableGroup(row);
      const label =
        text(row.name) ||
        text(group.label) ||
        text(row.projectId) ||
        "(unnamed project)";
      const projectId =
        text(group.projectId) || text(row.projectId);
      const identity = projectId
        ? `table:${projectId}`
        : `table-label:${label}`;
      const state = groupActivity(group, null, item);
      const observed = times.get(identity) ?? 0;
      const catalog = Math.max(
        milliseconds(row.modifiedAt),
        latestCatalogTime(group, pathsForProject(label, group)),
      );
      const timestamp = Math.max(observed, catalog);
      rows.push({
        base: baseFor(list, item),
        group,
        header: null,
        identity,
        apiKnown: state.apiKnown,
        known: state.known,
        item,
        label,
        priority: state.priority,
        unread: state.unread,
        labels: state.labels,
        catalog,
        projectId,
        timestamp,
        source:
          observed > 0 && observed >= catalog
            ? "observed"
            : catalog > 0
              ? "catalog"
              : "none",
        surface: "table",
        threadKeys: group.threadKeys,
      });
    }
    return rows;
  }

  function rendered(element) {
    if (!element?.isConnected) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    return element.getClientRects().length > 0;
  }

  function scrollPositions(list) {
    const positions = [];
    for (
      let node = list.parentElement;
      node && node !== document.body;
      node = node.parentElement
    ) {
      const style = getComputedStyle(node);
      if (
        node.scrollTop > 0 ||
        /(auto|scroll)/u.test(style.overflowY)
      ) {
        positions.push([node, node.scrollTop]);
      }
    }
    return {
      positions,
      windowX: globalThis.scrollX,
      windowY: globalThis.scrollY,
    };
  }

  function restoreScroll(saved) {
    for (const [node, value] of saved.positions) {
      if (node.scrollTop !== value) node.scrollTop = value;
    }
    if (
      globalThis.scrollX !== saved.windowX ||
      globalThis.scrollY !== saved.windowY
    ) {
      globalThis.scrollTo(saved.windowX, saved.windowY);
    }
  }

  function reorderNodes(list, sequence) {
    const current = [...list.children];
    if (
      current.length === sequence.length &&
      current.every((node, index) => node === sequence[index])
    ) {
      return false;
    }
    const savedScroll = scrollPositions(list);
    const active = document.activeElement;
    const focused = active && list.contains(active) ? active : null;
    if (typeof list.moveBefore === "function") {
      for (const node of sequence) list.moveBefore(node, null);
    } else {
      list.append(...sequence);
    }
    restoreScroll(savedScroll);
    if (
      focused?.isConnected &&
      document.activeElement !== focused
    ) {
      focused.focus({preventScroll: true});
    }
    return true;
  }

  function orderedSequence(list, rows, orderedItems) {
    const rowItems = new Set(rows.map(row => row.item));
    let index = 0;
    return [...list.children].map(node => {
      if (!rowItems.has(node)) return node;
      const replacement = orderedItems[index];
      index += 1;
      return replacement;
    });
  }

  function applyList(list, surface, reorder) {
    const rows =
      surface === "table"
        ? projectRowsTable(list)
        : projectRowsLegacy(list);
    if (rows.length < 1) {
      return {count: 0, ordered: [], current: [], moved: false};
    }
    observeProjects(rows);
    for (const row of rows) {
      const observed = times.get(row.identity) ?? 0;
      row.timestamp = Math.max(observed, row.catalog);
      row.source =
        observed > 0 && observed >= row.catalog
          ? "observed"
          : row.catalog > 0
            ? "catalog"
            : "none";
    }
    const ordered = [...rows].sort(
      (left, right) =>
        left.priority - right.priority ||
        (right.timestamp || 0) - (left.timestamp || 0) ||
        left.base - right.base,
    );
    const current = rows.map(row => row.label);
    if (!reorder || rows.length < 2) {
      return {count: rows.length, ordered, current, moved: false};
    }
    for (const row of ordered) {
      row.item.dataset.codexPlusProjectOrder = "";
    }
    const orderedItems = ordered.map(row => row.item);
    const sequence = orderedSequence(list, rows, orderedItems);
    const moved = reorderNodes(list, sequence);
    return {
      count: rows.length,
      ordered,
      current,
      moved,
    };
  }

  function surfaceDetails(applied, deferred) {
    return {
      order:
        deferred
          ? applied.current
          : applied.ordered.map(row => row.label),
      projects: applied.ordered.map(row => ({
        label: row.label,
        priority: row.priority,
        projectId: row.projectId ?? "",
        status: row.labels,
        source: row.source,
        timestamp: row.timestamp,
        unread: row.unread,
      })),
    };
  }

  function collectThreadIDs() {
    const ids = new Set();
    for (const list of targetLists()) {
      for (const item of list.children) {
        const header = item.querySelector?.(
          "[data-app-action-sidebar-project-label][data-app-action-sidebar-project-row]",
        );
        if (!header) continue;
        const label =
          text(header.getAttribute("data-app-action-sidebar-project-label")) ||
          text(
            item.querySelector("[data-sidebar-project-container-id]")
              ?.getAttribute("aria-label"),
          );
        const group = readGroup(header, label);
        for (const key of group?.threadKeys ?? []) {
          const id = threadID(key);
          if (id) ids.add(id);
        }
      }
    }
    for (const list of tableLists()) {
      for (const wrapper of list.querySelectorAll(
        "[data-project-row-wrapper]",
      )) {
        const row = readTableRow(wrapper);
        for (const key of threadKeysForTableRow(row)) {
          const id = threadID(key);
          if (id) ids.add(id);
        }
      }
    }
    return [...ids].sort();
  }

  function ensureThreadStatuses(ids) {
    if (globalThis.location?.protocol === "app:") return;
    const signature = ids.join("|");
    if (!signature || signature === statusSignature) return;
    statusSignature = signature;
    statusGeneration += 1;
    statusPending = true;
    statusError = "";
    clearTimeout(statusTimer);
    statusTimer = setTimeout(refreshThreadStatuses, 60);
  }

  function appServerRequest(method, params) {
    if (globalThis.location?.protocol === "app:") return Promise.reject(new Error("managed page is read-only"));
    const bridge = globalThis.electronBridge;
    if (typeof bridge?.sendMessageFromView !== "function") {
      return Promise.reject(new Error("Codex 页面接口不可用"));
    }
    const id =
      `codex-plus-project-order-${Date.now()}-${++appServerSequence}`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        appServerPending.delete(id);
        reject(new Error("Codex 页面接口超时"));
      }, 8_000);
      appServerPending.set(id, {reject, resolve, timeout});
      Promise.resolve(
        bridge.sendMessageFromView({
          type: "mcp-request",
          hostId: "local",
          request: {id, method, params},
        }),
      ).catch(error => {
        clearTimeout(timeout);
        appServerPending.delete(id);
        reject(error);
      });
    });
  }

  function threadRevision(id, kind) {
    return threadRevisions.get(id)?.[kind] ?? 0;
  }

  function bumpThreadRevision(id, kind) {
    const previous = threadRevisions.get(id) ?? {};
    threadRevisions.set(id, {
      ...previous,
      [kind]: (previous[kind] ?? 0) + 1,
    });
  }

  async function queryThreadChunk(ids) {
    const threads = new Map();
    const readStates = new Map();
    let cursor = null;
    const seen = new Set();
    do {
      const result = await appServerRequest("thread/list", {
        archived: false,
        cursor,
        includedThreadIds: ids,
        limit: ids.length,
        sortDirection: "desc",
        sortKey: "updated_at",
        useStateDbOnly: true,
      });
      for (const thread of result?.data ?? []) {
        const id = threadID(thread?.id);
        if (id) threads.set(id, thread);
      }
      for (const [id, readState] of Object.entries(
        result?.readStates ?? {},
      )) {
        if (threadID(id)) readStates.set(threadID(id), readState);
      }
      cursor = result?.nextCursor ?? null;
      if (cursor && seen.has(cursor)) break;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return {readStates, threads};
  }

  async function refreshThreadStatuses() {
    statusTimer = null;
    if (disposed || !statusSignature) return;
    const ids = statusSignature.split("|");
    const generation = ++statusGeneration;
    statusPending = true;
    const threads = new Map();
    const readStates = new Map();
    const statusRevisions = new Map(
      ids.map(id => [id, threadRevision(id, "status")]),
    );
    const readRevisions = new Map(
      ids.map(id => [id, threadRevision(id, "read")]),
    );
    try {
      for (let index = 0; index < ids.length; index += STATUS_CHUNK_SIZE) {
        const chunk = ids.slice(index, index + STATUS_CHUNK_SIZE);
        const result = await queryThreadChunk(chunk);
        for (const [id, thread] of result.threads) threads.set(id, thread);
        for (const [id, state] of result.readStates) readStates.set(id, state);
      }
      if (disposed || generation !== statusGeneration) return;
      for (const id of ids) {
        const previous = threadStates.get(id) ?? {};
        const thread = threads.get(id);
        const readState = readStates.get(id);
        const next = {...previous};
        if (
          thread &&
          threadRevision(id, "status") === statusRevisions.get(id)
        ) {
          next.status = thread.status;
          next.updatedAt = thread.updatedAt;
          next.recencyAt = thread.recencyAt;
        }
        if (
          readState &&
          threadRevision(id, "read") === readRevisions.get(id) &&
          previous.readExplicit !== true
        ) {
          next.readStateKnown = true;
          next.unread = Boolean(readState.firstUnread);
        }
        if (thread || readState) threadStates.set(id, next);
      }
      statusQueries += 1;
      statusReady = true;
      statusError = "";
    } catch (error) {
      if (disposed || generation !== statusGeneration) return;
      statusError =
        error instanceof Error ? error.message : String(error ?? "unknown");
      statusSignature = "";
      statusReady = threadStates.size > 0;
    } finally {
      if (!disposed && generation === statusGeneration) {
        statusPending = false;
        if (!statusError) schedule();
      }
    }
  }

  function handleAppServerMessage(event) {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "mcp-response") {
      const pending = appServerPending.get(data.message?.id);
      if (!pending) return;
      appServerPending.delete(data.message.id);
      clearTimeout(pending.timeout);
      if (data.message.error) {
        pending.reject(
          new Error(
            data.message.error.message || "Codex 页面接口失败",
          ),
        );
      } else {
        pending.resolve(data.message.result ?? {});
      }
      return;
    }
    if (data.type !== "mcp-notification") return;
    if (data.hostId && data.hostId !== "local") return;
    const id = threadID(data.params?.threadId ?? data.params?.thread?.id);
    const previous = id ? threadStates.get(id) ?? {} : null;
    let changed = false;
    if (id && data.method === "thread/status/changed") {
      bumpThreadRevision(id, "status");
      threadStates.set(id, {...previous, status: data.params?.status});
      changed = true;
    } else if (id && data.method === "thread/readState/changed") {
      bumpThreadRevision(id, "read");
      threadStates.set(id, {
        ...previous,
        readExplicit: true,
        readStateKnown: true,
        unread: Boolean(data.params?.readState?.firstUnread),
      });
      changed = true;
    } else if (id && data.method === "thread/started") {
      const thread = data.params?.thread;
      if (thread) {
        bumpThreadRevision(id, "status");
        threadStates.set(id, {
          ...previous,
          recencyAt: thread.recencyAt,
          status: thread.status,
          updatedAt: thread.updatedAt,
        });
        changed = true;
      }
    }
    if (changed) schedule();
  }

  function apply() {
    timer = null;
    if (disposed) return;
    const deferred = interactionIsOpen();
    mergeStored();
    const legacyLists = targetLists();
    const projectTables = tableLists();
    if (legacyLists.length === 0 && projectTables.length === 0) {
      phase = "waiting-for-projects";
      reason = "projects-section-not-found";
      return;
    }
    ensureThreadStatuses(collectThreadIDs());
    let count = 0;
    let moved = false;
    let legacySurface = null;
    let tableSurface = null;
    for (const list of legacyLists) {
      const applied = applyList(list, "legacy", !deferred);
      if (applied.count) {
        count += applied.count;
        moved = moved || applied.moved;
        if (!legacySurface) legacySurface = applied;
      }
    }
    for (const list of projectTables) {
      const applied = applyList(list, "table", !deferred);
      if (applied.count) {
        count += applied.count;
        moved = moved || applied.moved;
        if (!tableSurface) tableSurface = applied;
      }
    }
    if (moved) clearNativeNavigationCache();
    if (legacySurface) lastLegacy = surfaceDetails(legacySurface, deferred);
    if (tableSurface) lastTable = surfaceDetails(tableSurface, deferred);
    const visibleLegacy = legacyLists.find(rendered);
    const visibleTable = projectTables.find(rendered);
    const chosen =
      (visibleTable && tableSurface) ||
      (visibleLegacy && legacySurface) ||
      (tableSurface && !legacySurface ? tableSurface : legacySurface) ||
      tableSurface;
    if (chosen) {
      const details = surfaceDetails(chosen, deferred);
      lastOrder = details.order;
      lastProjects = details.projects;
    }
    phase = deferred
      ? "deferred"
      : count > 0
        ? "active"
        : "waiting-for-projects";
    reason = deferred
      ? interactionSource || "project-interaction"
      : count > 0
        ? ""
        : "no-project-rows";
  }

  function schedule() {
    if (disposed || timer) return;
    timer = setTimeout(apply, 40);
  }

  function status() {
    return {
      installed: true,
      protocol: PROTOCOL,
      phase,
      reason,
      projects: lastProjects.length,
      order: lastOrder,
      details: lastProjects,
      surfaces: {
        legacy: lastLegacy,
        table: lastTable,
      },
      catalog: {
        ready: Boolean(bootstrap),
        entries: catalogRows.length,
        threads: catalogByThread.size,
        labels: labelPaths.size,
      },
      observed: ownTimes.size,
      interaction: interactionIdentity,
      interactionKind,
      deferred: phase === "deferred",
      releaseReason: lastReleaseReason,
      threadStatus: {
        error: statusError,
        pending: statusPending,
        queries: statusQueries,
        ready: statusReady,
        tracked: threadStates.size,
      },
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    observer = null;
    clearTimeout(timer);
    timer = null;
    clearTimeout(statusTimer);
    statusTimer = null;
    statusGeneration += 1;
    for (const pending of appServerPending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Codex Plus 已卸载"));
    }
    appServerPending = new Map();
    document.removeEventListener("click", handleProjectClick);
    document.removeEventListener("focusin", handleProjectFocusIn);
    document.removeEventListener("keydown", handleProjectKeyDown);
    document.removeEventListener("keyup", handleProjectKeyUp);
    window.removeEventListener("focus", schedule);
    window.removeEventListener("message", handleAppServerMessage);
    document.removeEventListener("visibilitychange", schedule);
    for (const item of document.querySelectorAll(
      "[data-codex-plus-project-order]",
    )) {
      delete item.dataset.codexPlusProjectOrder;
    }
    for (const list of managedLists) {
      const bases = listBases.get(list);
      if (!bases) continue;
      const sequence = [...list.children].sort(
        (left, right) =>
          (bases.get(left) ?? Number.MAX_SAFE_INTEGER) -
          (bases.get(right) ?? Number.MAX_SAFE_INTEGER),
      );
      reorderNodes(list, sequence);
    }
    listBases = new WeakMap();
    managedLists = new Set();
    interactionKind = "";
    interactionIdentity = "";
    interactionSource = "";
    lastReleaseReason = "";
    tabFocusPending = false;
    if (globalThis.__codexPlusProjectOrder === api) {
      delete globalThis.__codexPlusProjectOrder;
    }
  }

  const api = Object.freeze({
    protocol: PROTOCOL,
    status,
    refresh: () => {
      apply();
      return status();
    },
    dispose,
  });

  function handleProjectClick(event) {
    const container = projectContainerFrom(event.target);
    if (container && isProjectsContainer(container)) {
      beginInteraction(container, "click");
      return;
    }
    const wrapper = tableWrapperFrom(event.target);
    if (wrapper && isTableWrapper(wrapper)) {
      beginTableInteraction(wrapper, "click");
      return;
    }
    releaseInteraction("click-outside");
  }

  function handleProjectFocusIn(event) {
    if (!interactionIdentity || !tabFocusPending) return;
    tabFocusPending = false;
    const node =
      interactionKind === "table"
        ? currentInteractionTable()
        : currentInteractionContainer();
    if (!node || !node.contains(event.target)) {
      releaseInteraction("tab-focus-left");
    }
  }

  function handleProjectKeyDown(event) {
    if (event.key === "Escape") {
      releaseInteraction("escape");
      return;
    }
    if (event.key === "Tab") {
      tabFocusPending = true;
      return;
    }
    if (!["Enter", " ", "Spacebar"].includes(event.key)) return;
    const container = projectContainerFrom(event.target);
    if (container && isProjectsContainer(container)) {
      beginInteraction(container, "keyboard");
      return;
    }
    const wrapper = tableWrapperFrom(event.target);
    if (wrapper && isTableWrapper(wrapper)) {
      beginTableInteraction(wrapper, "keyboard");
    }
  }

  function handleProjectKeyUp(event) {
    if (event.key === "Tab") tabFocusPending = false;
  }

  mergeStored();
  globalThis.__codexPlusProjectOrder = api;
  window.addEventListener("message", handleAppServerMessage);
  observer = new MutationObserver(mutations => {
    if (
      mutations.some(
        mutation =>
          mutation.type === "attributes" &&
          mutation.attributeName === "aria-current",
      )
    ) {
      clearNativeNavigationCache();
    }
    schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class", "aria-label", "aria-expanded", "aria-current"],
  });
  document.addEventListener("click", handleProjectClick);
  document.addEventListener("focusin", handleProjectFocusIn);
  document.addEventListener("keydown", handleProjectKeyDown);
  document.addEventListener("keyup", handleProjectKeyUp);
  window.addEventListener("focus", schedule);
  document.addEventListener("visibilitychange", schedule);
  loadBootstrap();
  schedule();
})();
