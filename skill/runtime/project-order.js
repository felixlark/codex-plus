;(() => {
  const PROTOCOL = 1;
  const STORAGE_PREFIX = "codex-plus.project-group-activity.v1.";
  const PROJECTS_SECTION = /^(projects?|项目)$/i;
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
  let labelPaths = new Map();
  let times = new Map();
  let ownTimes = new Map();
  let stateByProject = new Map();
  let appliedItems = new WeakMap();
  let managedLists = new Set();
  let lastOrder = [];
  let lastProjects = [];
  let storage = null;
  let storageKey = "";
  let navigationRoot = null;
  let navigationRef = null;
  let interactionIdentity = null;
  let interactionSource = "";
  let lastReleaseReason = "";
  let tabFocusPending = false;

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
    for (const entry of catalogRows) {
      const timestamp = Math.max(
        milliseconds(entry.sourceUpdatedAt),
        milliseconds(entry.sourceRecencyAt),
      );
      const id = threadID(entry.threadId);
      if (!id || timestamp <= 0) continue;
      catalogByThread.set(id, Math.max(catalogByThread.get(id) ?? 0, timestamp));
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
      const value = await globalThis.electronBridge
        ?.getInitialSidebarBootstrap?.();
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

  function taskPriority(header) {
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
    let priority = unread ? 1 : 3;
    for (const label of labels) {
      const value = label.toLowerCase();
      if (
        /working|running|in progress|active|正在|运行中|工作中/u.test(value)
      ) {
        priority = Math.min(priority, 2);
      } else if (/unread|未读/u.test(value)) {
        priority = Math.min(priority, 1);
      } else {
        priority = 0;
      }
    }
    if (workingWithoutLabel) priority = Math.min(priority, 2);
    return {priority, labels, unread};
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
        if (id) latest = Math.max(latest, catalogByThread.get(id) ?? 0);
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

  function projectContainerFrom(target) {
    const node =
      target?.nodeType === 1 ? target : target?.parentElement ?? null;
    return node?.closest?.("[data-sidebar-project-container-id]") ?? null;
  }

  function identityFor(container, label = "") {
    return (
      text(container?.getAttribute?.("data-sidebar-project-container-id")) ||
      `label:${label}`
    );
  }

  function isProjectsContainer(container) {
    const list = container?.closest?.('[role="list"]');
    return Boolean(list && PROJECTS_SECTION.test(sectionTitle(list)));
  }

  function currentInteractionContainer() {
    if (!interactionIdentity) return null;
    for (const list of targetLists()) {
      const container = [
        ...list.querySelectorAll("[data-sidebar-project-container-id]"),
      ].find(item => identityFor(item) === interactionIdentity);
      if (container) return container;
    }
    return null;
  }

  function releaseInteraction(releaseReason, reschedule = true) {
    if (!interactionIdentity) return false;
    interactionIdentity = null;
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
    interactionIdentity = identityFor(container);
    interactionSource = source;
    lastReleaseReason = "";
    tabFocusPending = false;
    return true;
  }

  function interactionIsOpen() {
    if (!interactionIdentity) return false;
    const container = currentInteractionContainer();
    if (!container) {
      interactionIdentity = null;
      interactionSource = "";
      lastReleaseReason = "container-left";
      tabFocusPending = false;
      return false;
    }
    const header = container.querySelector(
      "[data-app-action-sidebar-project-label][data-app-action-sidebar-project-row]",
    );
    if (header?.getAttribute("aria-expanded") === "false") {
      interactionIdentity = null;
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

  function observeProjects(rows) {
    let changed = false;
    const current = new Map();
    for (const row of rows) {
      const state = taskPriority(row.header);
      const signature = `${state.priority}|${state.unread}|${state.labels.join(",")}`;
      const previous = stateByProject.get(row.identity);
      if (
        previous &&
        previous.signature !== signature &&
        !(
          previous.unread &&
          !state.unread &&
          previous.priority === 1 &&
          state.priority === 3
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
        priority: state.priority,
        unread: state.unread,
        signature,
      });
    }
    stateByProject = current;
    if (changed) persistTimes();
  }

  function projectRows(list) {
    const rows = [];
    for (const [base, item] of [...list.children].entries()) {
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
      const state = taskPriority(header);
      const observed = times.get(identity) ?? 0;
      const catalog = latestCatalogTime(group, paths);
      const timestamp = Math.max(observed, catalog);
      const applied = appliedItems.get(item);
      rows.push({
        item,
        container,
        header,
        label,
        identity,
        base: applied?.base ?? base,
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
      });
    }
    return rows;
  }

  function applyList(list, reorder) {
    const rows = projectRows(list);
    if (rows.length < 2) {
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
    const count = ordered.length;
    const current = rows.map(row => row.label);
    if (!reorder) {
      return {count, ordered, current, moved: false};
    }
    let moved = false;
    for (const row of ordered) {
      if (!appliedItems.has(row.item)) {
        appliedItems.set(row.item, {
          order: row.item.style.getPropertyValue("order"),
          priority: row.item.style.getPropertyPriority("order"),
          base: row.base,
        });
        managedLists.add(list);
        row.item.dataset.codexPlusProjectOrder = "";
      }
    }
    const currentItems = rows.map(row => row.item);
    const orderedItems = ordered.map(row => row.item);
    const changed = currentItems.some(
      (item, index) => item !== orderedItems[index],
    );
    const canMove = list.children.length === rows.length;
    if (changed && canMove) {
      const scroll = list.closest("[data-app-action-sidebar-scroll]");
      const scrollTop = scroll?.scrollTop;
      const active = document.activeElement;
      const focused = active && list.contains(active) ? active : null;
      list.append(...orderedItems);
      moved = true;
      if (scroll && scroll.scrollTop !== scrollTop) scroll.scrollTop = scrollTop;
      if (focused?.isConnected && !focused.contains(document.activeElement)) {
        focused.focus({preventScroll: true});
      }
    } else if (!canMove) {
      for (const [index, row] of ordered.entries()) {
        const order = String(index - count);
        if (row.item.style.getPropertyValue("order") !== order) {
          row.item.style.setProperty("order", order);
          moved = true;
        }
      }
    }
    return {count, ordered, current, moved};
  }

  function apply() {
    timer = null;
    if (disposed) return;
    const deferred = interactionIsOpen();
    mergeStored();
    const lists = targetLists();
    if (lists.length === 0) {
      phase = "waiting-for-projects";
      reason = "projects-section-not-found";
      return;
    }
    let count = 0;
    let index = 0;
    let moved = false;
    for (const list of lists) {
      const applied = applyList(list, !deferred);
      if (applied.count) {
        count += applied.count;
        moved = moved || applied.moved;
        if (index === 0) {
          lastOrder = deferred ? applied.current : applied.ordered.map(row => row.label);
          lastProjects = applied.ordered.map(row => ({
            label: row.label,
            priority: row.priority,
            unread: row.unread,
            status: row.labels,
            source: row.source,
            timestamp: row.timestamp,
          }));
        }
        index += 1;
      }
    }
    if (moved) clearNativeNavigationCache();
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
      catalog: {
        ready: Boolean(bootstrap),
        entries: catalogRows.length,
        threads: catalogByThread.size,
        labels: labelPaths.size,
      },
      observed: ownTimes.size,
      interaction: interactionIdentity,
      deferred: phase === "deferred",
      releaseReason: lastReleaseReason,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    observer = null;
    clearTimeout(timer);
    timer = null;
    document.removeEventListener("click", handleProjectClick);
    document.removeEventListener("focusin", handleProjectFocusIn);
    document.removeEventListener("keydown", handleProjectKeyDown);
    document.removeEventListener("keyup", handleProjectKeyUp);
    window.removeEventListener("focus", schedule);
    document.removeEventListener("visibilitychange", schedule);
    for (const item of document.querySelectorAll(
      "[data-codex-plus-project-order]",
    )) {
      const previous = appliedItems.get(item);
      if (previous?.order) {
        item.style.setProperty("order", previous.order, previous.priority);
      } else {
        item.style.removeProperty("order");
      }
      delete item.dataset.codexPlusProjectOrder;
    }
    for (const list of managedLists) {
      const rows = [...list.children]
        .filter(item => appliedItems.has(item))
        .map(item => ({item, base: appliedItems.get(item).base}))
        .sort((left, right) => left.base - right.base);
      if (
        rows.length > 1 &&
        rows.length === list.children.length &&
        rows.some((row, index) => list.children[index] !== row.item)
      ) {
        list.append(...rows.map(row => row.item));
      }
    }
    appliedItems = new WeakMap();
    managedLists = new Set();
    interactionIdentity = null;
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
    releaseInteraction("click-outside");
  }

  function handleProjectFocusIn(event) {
    if (!interactionIdentity || !tabFocusPending) return;
    tabFocusPending = false;
    const container = currentInteractionContainer();
    if (!container || !container.contains(event.target)) {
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
    }
  }

  function handleProjectKeyUp(event) {
    if (event.key === "Tab") tabFocusPending = false;
  }

  mergeStored();
  globalThis.__codexPlusProjectOrder = api;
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
  void loadBootstrap();
  schedule();
})();
