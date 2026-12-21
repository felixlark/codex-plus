(() => {
  const VERSION = "__CODEX_PLUS_VERSION__";
  const WINDOW_ROLE_SCHEMA = 1;
  const WINDOW_ROLE_IDS = Object.freeze({
    "secretary-office": {label: "秘书办公室", glyph: "秘"},
    "supervisor-specialist": {label: "主管与专员", glyph: "管"},
  });
  const WINDOW_ROLE_STORAGE_KEY = "codex-plus.window-role.v1";
  const ROLE_SECTION_STORAGE_KEY = "codex-plus.window-role-sections.v1";
  const old = globalThis.__codexPlusSkill;
  old?.dispose?.();
  try {
    globalThis.__codexPlusFeatures?.dispose?.();
  } catch {}

  function removeDeprecatedHeartbeatLifecycle() {
    const retry = globalThis.__codexPlusSupervisorBootstrapRetry;
    if (retry != null) {
      try {
        globalThis.clearInterval?.(retry);
      } catch {}
      try {
        globalThis.clearTimeout?.(retry);
      } catch {}
    }
    for (const name of [
      "__codexPlusPinProjectBoard",
      "__codexPlusSupervisorBootstrap",
    ]) {
      try {
        globalThis[name]?.dispose?.();
      } catch {}
    }
    for (const name of [
      "__codexPlusSupervisorBootstrapRetry",
      "__codexPlusSupervisorBootstrap",
      "__codexPlusPinProjectBoard",
      "__codexPlusSupervisorBootstrapFactory",
    ]) {
      try {
        delete globalThis[name];
      } catch {}
    }
  }

  removeDeprecatedHeartbeatLifecycle();

  let disposed = false;
  let queued = false;
  let observer = null;
  let mainThreadObserver = null;
  let footer = null;
  let toolGroup = null;
  let settingsButton = null;
  let ownsSettingsButton = false;
  let windowRoleBadge = null;
  let notice = null;
  let noticeTimer = null;
  let newTaskClickListener = null;
  let activityTaskClickListener = null;
  let newTaskSplit = null;
  let newTaskSplitTimer = null;
  let lastNewTaskSplit = null;
  let issueNavigationTask = null;
  let issueNavigationState = null;
  let issueNavigationKey = null;
  let issueNavigationGeneration = 0;
  let windowRole = null;
  let windowRoleSequence = 0;
  let windowRoleInitialization = null;
  let windowRoleSectionListener = null;
  let sectionGuardObserver = null;
  let sectionGuardTimer = null;
  let sectionGuardGeneration = 0;
  let sectionRestoreDepth = 0;
  let supervisorRetryPending = false;
  let secretaryInitializationPending = false;
  const roleSectionSnapshots = new Map();
  const delegatedClicks = new WeakSet();
  let localHomeDirectoryPromise = null;
  let appServerRequestSequence = 0;
  let appServerMessageListener = null;
  const appServerPending = new Map();
  const issueTargetByTabID = new Map();
  const rejectedIssueTabIDs = new Set();
  let lastRoute = new URL(location.href).searchParams.get("initialRoute") ?? "/";

  const departmentIssueRepositories = new Map([
    ["办公室", "smart-shadow/Cabinet"],
    ["人事部", "smart-shadow/Networking"],
    ["财务部", "smart-shadow/Finance"],
    ["行政部", "smart-shadow/Executive"],
    ["业务部", "smart-shadow/Business"],
    ["科研部", "smart-shadow/Research"],
    ["工程部", "smart-shadow/Development"],
    ["宣传部", "smart-shadow/Publication"],
    ["审计部", "smart-shadow/Censorate"],
    ["信息部", "smart-shadow/Transmission"],
  ]);
  const departmentProjectIssueRepositories = new Map([
    ["Cabinet", "smart-shadow/Cabinet"],
    ["Networking", "smart-shadow/Networking"],
    ["Finance", "smart-shadow/Finance"],
    ["Executive", "smart-shadow/Executive"],
    ["Business", "smart-shadow/Business"],
    ["Research", "smart-shadow/Research"],
    ["Development", "smart-shadow/Development"],
    ["Publication", "smart-shadow/Publication"],
    ["Censorate", "smart-shadow/Censorate"],
    ["Transmission", "smart-shadow/Transmission"],
  ]);

  const style = document.createElement("style");
  style.dataset.codexPlusSkill = "";
  style.textContent = `
    [data-codex-plus-entry] svg { pointer-events: none; }
    [data-codex-plus-window-role-badge="true"] {
      width: 28px;
      height: 28px;
      flex: 0 0 28px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      font: 600 13px/1 system-ui, sans-serif;
      color: var(--color-text-primary, CanvasText);
      background: var(--color-surface, Canvas);
      border: 1px solid var(--color-border-default, currentColor);
      user-select: none;
    }
    #codex-plus-skill-notice {
      position: fixed; bottom: 20px; left: 68px; max-width: 340px;
      padding: 11px 14px; border-radius: 12px;
      color: var(--color-text-primary, CanvasText);
      background: var(--color-surface, Canvas);
      border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
      box-shadow: 0 6px 28px #0002; z-index: 2147483647;
      font: 13px system-ui;
    }
  `;

  function notify(message) {
    notice?.remove();
    clearTimeout(noticeTimer);
    notice = document.createElement("div");
    notice.id = "codex-plus-skill-notice";
    notice.setAttribute("role", "status");
    notice.textContent = message;
    document.body.append(notice);
    noticeTimer = setTimeout(() => {
      notice?.remove();
      notice = null;
    }, 5000);
  }

  function readWindowRoleProfile() {
    try {
      const raw = globalThis.localStorage?.getItem(WINDOW_ROLE_STORAGE_KEY);
      const value = raw ? JSON.parse(raw) : null;
      return value && typeof value === "object" && !Array.isArray(value)
        ? value
        : {};
    } catch {
      return {};
    }
  }

  function writeWindowRoleProfile(profile) {
    try {
      globalThis.localStorage?.setItem(
        WINDOW_ROLE_STORAGE_KEY,
        JSON.stringify(profile)
      );
    } catch {}
  }

  function normalizeWindowRole(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const {schemaVersion, roleId, windowBindingId} = value;
    if (typeof managedIdentity !== "undefined" && managedIdentity &&
        (!managedIdentityCurrent() || roleId !== "supervisor-specialist" ||
         windowBindingId !== managedIdentity.windowBindingId)) return null;
    if (schemaVersion !== WINDOW_ROLE_SCHEMA) return null;
    if (!Object.hasOwn(WINDOW_ROLE_IDS, roleId)) return null;
    if (typeof windowBindingId !== "string" || !windowBindingId.trim()) {
      return null;
    }
    return {
      schemaVersion: WINDOW_ROLE_SCHEMA,
      roleId,
      windowBindingId: windowBindingId.trim(),
      label: WINDOW_ROLE_IDS[roleId].label,
    };
  }

  function injectedWindowRole() {
    for (const name of [
      "__smartShadowCodexWindowRole",
      "__smartShadowWindowRole",
    ]) {
      if (Object.hasOwn(globalThis, name)) {
        return globalThis[name];
      }
    }
    return null;
  }

  function roleSections(roleId) {
    try {
      const raw = globalThis.localStorage?.getItem(ROLE_SECTION_STORAGE_KEY);
      const value = raw ? JSON.parse(raw) : null;
      return value && typeof value === "object" && !Array.isArray(value)
        ? (value[roleId] ?? {})
        : {};
    } catch {
      return {};
    }
  }

  function saveRoleSections(roleId, values) {
    if (!roleId || !values || typeof values !== "object") return;
    let all = {};
    try {
      const raw = globalThis.localStorage?.getItem(ROLE_SECTION_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        all = parsed;
      }
    } catch {}
    all[roleId] = {...values};
    try {
      globalThis.localStorage?.setItem(
        ROLE_SECTION_STORAGE_KEY,
        JSON.stringify(all)
      );
    } catch {}
    roleSectionSnapshots.set(roleId, {...values});
  }

  function profileForWindowRole() {
    return roleSections(windowRole?.roleId);
  }

  function roleMarker() {
    return document.documentElement?.dataset?.codexPlusWindowRole ?? null;
  }

  function windowRoleStatus() {
    return windowRole
      ? {
        status: "bound",
        schemaVersion: windowRole.schemaVersion,
        roleId: windowRole.roleId,
        windowBindingId: windowRole.windowBindingId,
        label: windowRole.label,
        marker: roleMarker(),
        sections: roleSections(windowRole.roleId),
        initialization: windowRoleInitialization
          ? {...windowRoleInitialization}
          : null,
      }
      : {status: "invalid", schemaVersion: null, roleId: null,
        windowBindingId: null, label: null, marker: roleMarker(),
        sections: {}, initialization: null};
  }

  function mountWindowRoleBadge() {
    document.documentElement.dataset.codexPlusWindowRole = windowRole.roleId;
    if (!windowRoleBadge?.isConnected) {
      windowRoleBadge?.remove?.();
      windowRoleBadge = document.createElement("span");
      windowRoleBadge.dataset.codexPlusWindowRoleBadge = "true";
      windowRoleBadge.dataset.codexPlusWindowRoleId = windowRole.roleId;
      windowRoleBadge.setAttribute("role", "img");
    }
    windowRoleBadge.dataset.codexPlusWindowRoleId = windowRole.roleId;
    windowRoleBadge.textContent = WINDOW_ROLE_IDS[windowRole.roleId].glyph;
    windowRoleBadge.title = windowRole.label;
    windowRoleBadge.setAttribute("aria-label", windowRole.label);
  }

  function ancestorHidden(element, stop) {
    let node = element?.parentElement ?? null;
    while (node && node !== stop) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          node.getAttribute?.("aria-hidden") === "true" ||
          node.getAttribute?.("data-app-action-sidebar-section-collapsed") === "true") {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function ownedSectionLists(section) {
    return [...section?.querySelectorAll?.('[role="list"]') ?? []]
      .filter(list =>
        !list?.closest?.("[data-sidebar-project-container-id]")
      );
  }

  function nativeSectionContentWrapper(section, list) {
    if (!section?.querySelectorAll || !list?.parentElement) return null;
    let node = list.parentElement;
    let wrapper = null;
    let inner = null;
    while (node && node !== section) {
      if (node.getAttribute?.("aria-hidden") === "true" &&
          node.classList?.contains?.("contents")) {
        wrapper = node;
      }
      if (node.style?.display === "none") {
        inner = node;
      }
      node = node.parentElement;
    }
    return wrapper || inner ? {wrapper, inner} : null;
  }

  function sectionSnapshot() {
    const sections = [...document.querySelectorAll?.(
      "[data-app-action-sidebar-section]"
    ) ?? []];
    const builtin = {};
    const sectionHeadingToKey = {
      Pinned: "pinned",
      Departments: "departments",
      Projects: "projects",
      Recents: "recents",
    };
    for (const section of sections) {
      if (!section?.getAttribute) continue;
      const heading = section.getAttribute(
        "data-app-action-sidebar-section-heading"
      )?.trim();
      const key = sectionHeadingToKey[heading];
      if (!key) continue;
      const toggle = section.querySelector?.(
        "[data-app-action-sidebar-section-toggle]"
      );
      const collapsed = section.getAttribute(
        "data-app-action-sidebar-section-collapsed"
      );
      const expanded = toggle?.getAttribute?.("aria-expanded");
      const lists = ownedSectionLists(section);
      const mounted = lists.length > 0;
      const nativeTrees = lists.map(list =>
        nativeSectionContentWrapper(section, list)
      );
      const layoutHidden = ancestorHidden(section, null) ||
        section.style?.display === "none" ||
        section.getAttribute("aria-hidden") === "true" ||
        nativeTrees.some(tree =>
          tree?.wrapper?.getAttribute?.("aria-hidden") === "true"
        );
      const visible = layoutHidden
        ? false
        : lists.some(list => visibleHeight(list) > 0);
      const saved = roleSections(windowRole?.roleId).builtin?.[key];
      if (layoutHidden && typeof saved === "boolean") {
        builtin[key] = saved;
      } else if (mounted) {
        const emptyList = lists.every(list => {
          const children = list.children?.length ?? 0;
          const text = (list.textContent ?? "").trim();
          const visibleChildren = [...(list.querySelectorAll?.('*') ?? [])]
            .some(child => visibleHeight(child) > 0);
          const explicitEmpty = children === 0 && !text && !visibleChildren;
          const empty = explicitEmpty &&
            list.getAttribute("aria-hidden") !== "true" &&
            list.style?.display !== "none";
          if (list.dataset?.codexPlusRoleEmptyList !== String(empty)) {
            list.dataset.codexPlusRoleEmptyList = String(empty);
          }
          return empty;
        });
        if (!visible && emptyList && typeof saved === "boolean") {
          builtin[key] = saved;
        } else {
          builtin[key] = !visible;
        }
      }
      else if (typeof saved === "boolean") {
        builtin[key] = saved;
      }
      else if (expanded === "false" || collapsed === "true") {
        builtin[key] = true;
      }
      else if (expanded === "true" || collapsed === "false") {
        builtin[key] = false;
      }
    }
    const project = {};
    const saved = roleSections(windowRole?.roleId);
    for (const container of document.querySelectorAll?.(
      "[data-app-action-sidebar-project-row][data-app-action-sidebar-project-id]"
    ) ?? []) {
      const id = container.getAttribute("data-app-action-sidebar-project-id");
      if (!id) continue;
      const list = document.querySelector?.(
        `[data-app-action-sidebar-project-list-id="${id}"]`
      );
      if (!list || ancestorHidden(list, container)) {
        if (typeof saved.project?.[id] === "boolean") project[id] = saved.project[id];
        else if (container.getAttribute("aria-expanded") === "false") project[id] = false;
        else if (container.getAttribute("aria-expanded") === "true") project[id] = true;
        continue;
      }
      const hiddenBySelf = list.style?.display === "none" ||
        list.getAttribute("aria-hidden") === "true";
      if (hiddenBySelf) {
        project[id] = false;
      } else if (visibleHeight(list) > 0) {
        project[id] = true;
      } else {
        project[id] = false;
      }
    }
    return {builtin, project};
  }

  function contentVisibleForSection(section) {
    if (!section) return null;
    const lists = [...section.querySelectorAll?.('[role="list"]') ?? []];
    if (lists.length === 0) return null;
    const collapsed = section.getAttribute(
      "data-app-action-sidebar-section-collapsed"
    ) === "true";
    if (collapsed) return false;
    for (const list of lists) {
      if (visibleHeight(list) > 0) return true;
    }
    return false;
  }

  function contentVisibleForProject(row) {
    if (!row) return null;
    const id = row.getAttribute("data-app-action-sidebar-project-id");
    if (!id) return null;
    const list = document.querySelector?.(
      `[data-app-action-sidebar-project-list-id="${id}"]`
    );
    if (!list) return null;
    return visibleHeight(list) > 0;
  }

  function sectionListForHeading(heading, key) {
    const sections = [...document.querySelectorAll?.(
      "[data-app-action-sidebar-section]"
    ) ?? []].filter(section =>
      section.getAttribute(
        "data-app-action-sidebar-section-heading"
      )?.trim() === heading
    );
    if (sections.length !== 1) return {section: null, reason: `ambiguous-${key}`};
    return {section: sections[0], reason: ""};
  }

  function visibleHeight(element) {
    if (!element?.isConnected && element !== document.body) return 0;
    const rect = element?.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) return 0;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        Number.parseFloat(style.opacity) === 0) return 0;
    return rect.height;
  }

  function sectionContentVisible(section) {
    const heading = section?.getAttribute?.(
      "data-app-action-sidebar-section-heading"
    )?.trim();
    if (!section || !heading) return null;
    const keyByHeading = {
      Pinned: "pinned",
      Departments: "departments",
      Projects: "projects",
      Recents: "recents",
    };
    const key = keyByHeading[heading];
    if (!key) return null;
    const target = sectionSnapshot().builtin[key];
    if (typeof target !== "boolean") return null;
    return target ? 0 : visibleHeight(section);
  }

  function applyRoleSectionSnapshot() {
    if (!windowRole) return;
    const saved = roleSections(windowRole.roleId);
    const actual = sectionSnapshot();
    saved.builtin ??= {};
    saved.project ??= {};
    let merged = false;
    for (const [key, value] of Object.entries(actual.builtin ?? {})) {
      if (typeof saved.builtin[key] !== "boolean" &&
          typeof value === "boolean") {
        saved.builtin[key] = value;
        merged = true;
      }
    }
    for (const [id, value] of Object.entries(actual.project ?? {})) {
      if (typeof saved.project[id] !== "boolean" &&
          typeof value === "boolean") {
        saved.project[id] = value;
        merged = true;
      }
    }
    if (merged) saveRoleSections(windowRole.roleId, saved);
    sectionRestoreDepth += 1;
    try {
      restoreMountedSections(saved);
    } finally {
      sectionRestoreDepth -= 1;
    }
  }

  function restoreMountedSections(saved) {
    const headingToKey = {
      Pinned: "pinned",
      Departments: "departments",
      Projects: "projects",
      Recents: "recents",
    };
    for (const section of document.querySelectorAll?.(
      "[data-app-action-sidebar-section]"
    ) ?? []) {
      if (!section?.getAttribute) continue;
      const heading = section.getAttribute(
        "data-app-action-sidebar-section-heading"
      )?.trim();
      const key = headingToKey[heading];
      const collapsed = saved.builtin?.[key];
      if (!key || typeof collapsed !== "boolean") continue;
      const listed = sectionListForHeading(heading, key);
      if (!listed.section) continue;
      const mountedLists = ownedSectionLists(listed.section);
      if (mountedLists.length === 0) continue;
      applySectionState(listed.section, key, collapsed);
    }
    for (const {row,id,expanded} of mountedProjectRows(saved)) {
      const list = document.querySelector?.(
        `[data-app-action-sidebar-project-list-id="${id}"]`
      );
      applyProjectState(row, list, expanded);
    }
  }

  function* mountedProjectRows(saved) {
    for (const container of document.querySelectorAll?.(
      "[data-sidebar-project-container-id]"
    ) ?? []) {
      const key = container.getAttribute("data-sidebar-project-container-id");
      const id = String(key ?? "").replace(/^project:/u, "");
      const expanded = saved.project?.[id] ?? saved.project?.[key];
      if (typeof expanded !== "boolean") continue;
      const row = container.querySelector?.(
        "[data-app-action-sidebar-project-row][data-app-action-sidebar-project-id]"
      );
      // Virtualized lists can precede their header. Keep the saved intent
      // until the matching row appears and the observer can apply it.
      if (!row || row.getAttribute("data-app-action-sidebar-project-id") !== id) continue;
      yield {row,id,expanded};
    }
  }

  function savedSectionsMatchActual(saved, actual) {
    // A virtualized header can be replaced while its list stays hidden.
    for (const {row,expanded} of mountedProjectRows(saved)) {
      if (row.getAttribute("aria-expanded") !== String(expanded) ||
          row.getAttribute("data-app-action-sidebar-project-collapsed") !== String(!expanded)) return false;
    }
    for (const [key, value] of Object.entries(actual.builtin ?? {})) {
      if (typeof value === "boolean" && saved.builtin?.[key] !== value) {
        return false;
      }
    }
    for (const [id, value] of Object.entries(actual.project ?? {})) {
      if (typeof value === "boolean" && saved.project?.[id] !== value) {
        return false;
      }
    }
    return true;
  }

  function applySectionState(section, key, collapsed) {
    if (!section?.dataset) return;
    const desiredCollapsed = String(collapsed);
    if (section.getAttribute(
      "data-app-action-sidebar-section-collapsed"
    ) !== desiredCollapsed) {
      section.setAttribute(
        "data-app-action-sidebar-section-collapsed",
        desiredCollapsed
      );
    }
    const toggle = section.querySelector?.(
      "[data-app-action-sidebar-section-toggle]"
    );
    const desiredExpanded = String(!collapsed);
    if (toggle?.getAttribute?.("aria-expanded") !== desiredExpanded) {
      toggle?.setAttribute?.("aria-expanded", desiredExpanded);
    }
    for (const list of ownedSectionLists(section)) {
      const nativeTree = nativeSectionContentWrapper(section, list);
      const wrapper = nativeTree?.wrapper;
      const inner = nativeTree?.inner;
      if (wrapper && wrapper.getAttribute("aria-hidden") !== String(collapsed)) {
        wrapper.setAttribute("aria-hidden", String(collapsed));
      }
      if (collapsed && inner && inner.style.display !== "none") {
        inner?.style?.setProperty?.("display", "none", "important");
      } else if (!collapsed && inner && inner.style.display === "none") {
        inner?.style?.removeProperty?.("display");
      }
      if (!list?.dataset || !list?.style?.setProperty) continue;
      if (list.dataset.codexPlusRoleCollapsed !== String(collapsed)) {
        list.dataset.codexPlusRoleCollapsed = String(collapsed);
      }
      const desiredHidden = String(collapsed);
      if (list.getAttribute("aria-hidden") !== desiredHidden) {
        list.setAttribute("aria-hidden", desiredHidden);
      }
      const desiredDisplay = collapsed ? "none" : "";
      if (list.style.display !== desiredDisplay) {
        list.style.setProperty("display", desiredDisplay, "important");
      }
    }
    if (section.dataset.codexPlusRoleSection !== key) {
      section.dataset.codexPlusRoleSection = key;
    }
  }

  function applyProjectState(row, list, expanded) {
    const desiredExpanded = String(expanded);
    if (row.getAttribute("aria-expanded") !== desiredExpanded) {
      row.setAttribute("aria-expanded", desiredExpanded);
    }
    const desiredCollapsed = String(!expanded);
    if (row.getAttribute(
      "data-app-action-sidebar-project-collapsed"
    ) !== desiredCollapsed) {
      row.setAttribute(
        "data-app-action-sidebar-project-collapsed",
        desiredCollapsed
      );
    }
    if (!list) return;
    const desiredHidden = String(!expanded);
    if (list.getAttribute("aria-hidden") !== desiredHidden) {
      list.setAttribute("aria-hidden", desiredHidden);
    }
    const desiredDisplay = expanded ? "" : "none";
    if (list.style.display !== desiredDisplay) {
      list.style.setProperty("display", desiredDisplay, "important");
    }
  }

  function delegateNativeClick(target) {
    if (!target || delegatedClicks.has(target)) return;
    delegatedClicks.add(target);
    try {
      const nativeClick = Object.getPrototypeOf?.(target)?.click;
      if (typeof nativeClick === "function" && nativeClick !== target.click) {
        nativeClick.call(target);
      } else {
        target.click?.();
      }
    } finally {
      delegatedClicks.delete(target);
    }
  }

  function handleSidebarClick(event) {
    if (!windowRole) return;
    const toggle = event.target?.closest?.(
      "[data-app-action-sidebar-section-toggle]"
    );
    if (toggle) {
      const section = toggle.closest("[data-app-action-sidebar-section]");
      const heading = section?.getAttribute?.(
        "data-app-action-sidebar-section-heading"
      )?.trim();
      const key = {
        Pinned: "pinned",
        Departments: "departments",
        Projects: "projects",
        Recents: "recents",
      }[heading];
      if (key && section) {
        const contentVisible = contentVisibleForSection(section);
        if (contentVisible === null) {
          if (delegatedClicks.has(toggle)) return;
          const next = toggle.getAttribute("aria-expanded") !== "true";
          const values = sectionSnapshot();
          values.builtin = {
            ...values.builtin,
            ...roleSections(windowRole.roleId).builtin,
            [key]: !next,
          };
          values.project = {
            ...values.project,
            ...roleSections(windowRole.roleId).project,
          };
          saveRoleSections(windowRole.roleId, values);
          const desiredExpanded = String(next);
          if (toggle.getAttribute("aria-expanded") !== desiredExpanded) {
            toggle.setAttribute("aria-expanded", desiredExpanded);
          }
          section.setAttribute(
            "data-app-action-sidebar-section-collapsed",
            String(!next)
          );
          delegatedClicks.add(toggle);
          setTimeout(() => delegatedClicks.delete(toggle), 0);
          return;
        }
        const values = sectionSnapshot();
        values.builtin = {
          ...values.builtin,
          ...roleSections(windowRole.roleId).builtin,
          [key]: contentVisible,
        };
        values.project = {
          ...values.project,
          ...roleSections(windowRole.roleId).project,
        };
        saveRoleSections(windowRole.roleId, values);
        applySectionState(section, key, contentVisible);
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
      }
      return;
    }
    const actionControl = event.target?.closest?.(
      'button, a, input, select, textarea, [role="menuitem"]'
    );
    const row = actionControl
      ? null
      : event.target?.closest?.(
        "[data-app-action-sidebar-project-row]" +
        "[data-app-action-sidebar-project-id]"
      );
    if (row) {
      const id = row.getAttribute("data-app-action-sidebar-project-id");
      if (!id) return;
      const list = document.querySelector?.(
        `[data-app-action-sidebar-project-list-id="${id}"]`
      );
      const saved = roleSections(windowRole.roleId).project?.[id];
      const visible = contentVisibleForProject(row);
      const current = typeof visible === "boolean"
        ? visible
        : typeof saved === "boolean" ? saved : false;
      if (!list) {
        if (delegatedClicks.has(row)) return;
        const next = row.getAttribute("aria-expanded") !== "true";
        const values = sectionSnapshot();
        values.builtin = {
          ...values.builtin,
          ...roleSections(windowRole.roleId).builtin,
        };
        values.project = {
          ...values.project,
          ...roleSections(windowRole.roleId).project,
          [id]: next,
        };
        saveRoleSections(windowRole.roleId, values);
        row.setAttribute("aria-expanded", String(next));
        row.setAttribute(
          "data-app-action-sidebar-project-collapsed",
          String(!next)
        );
        delegatedClicks.add(row);
        setTimeout(() => delegatedClicks.delete(row), 0);
        return;
      }
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      const expanded = !current;
      const values = sectionSnapshot();
      values.builtin = {
        ...values.builtin,
        ...roleSections(windowRole.roleId).builtin,
      };
      values.project = {
        ...values.project,
        ...roleSections(windowRole.roleId).project,
        [id]: expanded,
      };
      saveRoleSections(windowRole.roleId, values);
      if (list) applyProjectState(row, list, expanded);
      else {
        row.setAttribute("aria-expanded", String(expanded));
        row.setAttribute(
          "data-app-action-sidebar-project-collapsed",
          String(!expanded)
        );
      }
      return;
    }
  }

  function installRoleSectionIsolation() {
    if (windowRoleSectionListener) return;
    windowRoleSectionListener = handleSidebarClick;
    document.addEventListener(
      "click",
      windowRoleSectionListener,
      true
    );
    if (typeof MutationObserver === "function" && sectionGuardObserver === null) {
      sectionGuardObserver = new MutationObserver(() => {
        if (!windowRole || sectionRestoreDepth > 0) return;
        clearTimeout(sectionGuardTimer);
        sectionGuardTimer = setTimeout(() => {
          sectionGuardTimer = null;
          if (!windowRole || sectionRestoreDepth > 0) return;
          const expected = roleSections(windowRole.roleId);
          const actual = sectionSnapshot();
          if (savedSectionsMatchActual(expected, actual)) return;
          sectionGuardGeneration += 1;
          applyRoleSectionSnapshot();
        }, 0);
      });
      sectionGuardObserver.observe(document.documentElement, {
        subtree: true,
        attributes: true,
        attributeFilter: [
          "data-app-action-sidebar-section-collapsed",
          "aria-expanded",
          "aria-hidden",
          "data-app-action-sidebar-project-collapsed",
          "data-codex-plus-role-collapsed",
          "data-codex-plus-role-expanded",
        ],
        childList: true,
      });
    }
  }

  function roleLayoutState() {
    const profile = readWindowRoleProfile();
    return profile.roles?.[windowRole.roleId]?.layout ?? {};
  }

  function rememberRoleLayout(patch) {
    const profile = readWindowRoleProfile();
    const roles = profile.roles && typeof profile.roles === "object"
      ? profile.roles
      : {};
    const role = roles[windowRole.roleId] ?? {};
    roles[windowRole.roleId] = {
      ...role,
      layout: {...(role.layout ?? {}), ...patch},
    };
    writeWindowRoleProfile({...profile, roles});
  }

  function clearOwnedWindowRoleBadges() {
    for (const badge of document.querySelectorAll?.(
      '[data-codex-plus-window-role-badge="true"]'
    ) ?? []) {
      badge.remove();
    }
    windowRoleBadge = null;
  }

  function sideChatCount() {
    return sideChatTabs().length;
  }

  function currentTaskIdentityForRole() {
    const title = document.title.trim();
    const ids = visibleMainThreadIDs();
    if (ids.length > 1) return null;
    const threadId = ids[0] ?? currentActivityThreadID(title);
    if (!threadId) return null;
    return {title, threadId};
  }

  async function resolveRoleIssueTarget(identity) {
    const binding = await issueBindingForThread(
      identity.threadId,
      identity.title,
      true
    );
    if (!binding.target) return binding;
    const target = binding.target;
    return {
      target: {
        role: "specialist",
        kind: "issue",
        source: "window-role-title-binding",
        subject: `Issue #${target.issueNumber}`,
        repositoryPath: target.repositoryPath,
        issueNumber: target.issueNumber,
        targetURL: target.url,
        url: target.url,
        tabLabel: null,
      },
      reason: null,
    };
  }

  async function initializeSecretaryLayout() {
    if (secretaryInitializationPending) return;
    secretaryInitializationPending = true;
    try {
      const state = roleLayoutState();
      if (state.initialized) {
        windowRoleInitialization = {
          status: "restored",
          sidePane: state.sidePane ?? null,
        };
        return;
      }
      let marker = null;
      try {
        marker = globalThis.localStorage?.getItem(
          "smart-shadow.initial-layout.secretary-office"
        );
      } catch {}
      if (marker && marker !== "no-side-pane") {
        windowRoleInitialization = {
          status: "blocked",
          reason: "secretary-layout-conflict",
        };
        return;
      }
      windowRoleInitialization = {
        status: "initializing",
        sidePane: sideChatCount(),
      };
      for (let attempt = 0; attempt < 8 && sideChatCount() > 0; attempt += 1) {
        const tab = sideChatTabs()[0];
        const close = tab?.parentElement?.querySelector?.(
          '[data-app-shell-tab-close-button="true"]' +
          '[aria-label^="Close Side chat"]'
        );
        if (!close) {
          windowRoleInitialization = {
            status: "blocked",
            reason: "side-chat-close-unavailable",
          };
          return;
        }
        close.click();
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (disposed || !windowRole ||
          windowRole.roleId !== "secretary-office") return;
      if (sideChatCount() > 0) {
        windowRoleInitialization = {
          status: "blocked",
          reason: "side-chat-close-unconfirmed",
        };
        return;
      }
      rememberRoleLayout({initialized: true, sidePane: 0});
      windowRoleInitialization = {
        status: "initialized",
        sidePane: 0,
      };
    } finally {
      secretaryInitializationPending = false;
    }
  }

  async function initializeSupervisorLayout() {
    const state = roleLayoutState();
    if (state.initialized) {
      windowRoleInitialization = {
        status: "restored",
        sidePane: state.sidePane ?? null,
        issue: state.issueURL ?? null,
      };
      return;
    }
    if (sideChatCount() > 0) {
      rememberRoleLayout({initialized: true, sidePane: "existing"});
      windowRoleInitialization = {status: "preserved", sidePane: "existing", issue: null};
      return;
    }
    const identity = currentTaskIdentityForRole();
    if (!identity) {
      windowRoleInitialization = {status: "waiting", reason: "thread-binding-ambiguous"};
      return;
    }
    const resolution = await resolveRoleIssueTarget(identity);
    if (!resolution.target) {
      windowRoleInitialization = {
        status: "blocked",
        reason: resolution.reason,
        threadId: identity.threadId,
      };
      return;
    }
    const currentIDs = visibleMainThreadIDs();
    if (currentIDs.length !== 1 ||
        currentIDs[0] !== identity.threadId) {
      windowRoleInitialization = {
        status: "waiting",
        reason: "thread-binding-ambiguous",
      };
      return;
    }
    const opened = await ensureIssueTabForRole(resolution.target, identity);
    if (!opened) {
      windowRoleInitialization = {
        status: "blocked",
        reason: "layout-readback-failed",
        threadId: identity.threadId,
      };
      return;
    }
    rememberRoleLayout({
      initialized: true,
      sidePane: "issue-tab-only",
      issueURL: resolution.target.targetURL,
      windowBindingId: windowRole.windowBindingId,
    });
    windowRoleInitialization = {
      status: "initialized",
      sidePane: "issue-tab-only",
      issue: resolution.target.targetURL,
    };
    return;
  }

  async function ensureIssueTabForRole(target, identity) {
    const task = {
      ...target,
      taskTitle: identity.title,
      threadId: identity.threadId,
      phase: "pending",
      lastResult: null,
    };
    issueNavigationKey = `${identity.threadId}\n${identity.title}`;
    issueNavigationTask = task;
    issueNavigationState = task;
    await ensureIssueTab(task);
    if (disposed || issueNavigationTask !== task) return false;
    return task.phase === "opened" || task.phase === "switched" ||
      task.phase === "selected";
  }

  function retryPendingSupervisorLayout() {
    if (!windowRole || windowRole.roleId !== "supervisor-specialist") return;
    if (roleLayoutState().initialized) return;
    if (!["waiting", "blocked"].includes(
      windowRoleInitialization?.status
    )) return;
    const identity = currentTaskIdentityForRole();
    if (!identity || !visibleMainThreadIDs().includes(identity.threadId)) return;
    if (supervisorRetryPending) return;
    supervisorRetryPending = true;
    setTimeout(() => {
      supervisorRetryPending = false;
      if (!windowRole || roleLayoutState().initialized) return;
      const current = currentTaskIdentityForRole();
      if (!current || current.threadId !== identity.threadId) return;
      void initializeSupervisorLayout();
    }, 50);
  }

  function applyWindowRole(announce = true) {
    const next = normalizeWindowRole(injectedWindowRole());
    const previous = windowRole;
    if (!next) {
      windowRole = null;
      delete document.documentElement?.dataset?.codexPlusWindowRole;
      clearOwnedWindowRoleBadges();
      if (announce) notify("窗口角色无效：需要 Smart Shadow 注入严格角色对象");
      return;
    }
    const changed = !previous ||
      previous.roleId !== next.roleId ||
      previous.windowBindingId !== next.windowBindingId;
    const sequenceChanged = windowRoleSequence === 0 ||
      roleLayoutState().initialized === true;
    windowRole = next;
    mountWindowRoleBadge();
    installRoleSectionIsolation();
    if (Object.keys(roleSections(next.roleId)).length === 0) {
      saveRoleSections(next.roleId, sectionSnapshot());
    }
    applyRoleSectionSnapshot();
    windowRoleSequence += 1;
    const sequence = windowRoleSequence;
    if (next.roleId === "secretary-office") {
      void initializeSecretaryLayout().then(() => {
        if (disposed || sequence !== windowRoleSequence) return;
        schedule();
      });
      return;
    }
    if (!changed && !sequenceChanged) return;
    void initializeSupervisorLayout().then(() => {
      if (disposed || sequence !== windowRoleSequence) return;
      schedule();
    });
  }

  function openSettings() {
    try {
      globalThis.__smartShadowManagedWindow?.open?.();
      return true;
    } catch (error) {
      notify(`设置入口不可用：${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  function visible(element) {
    if (!element?.isConnected) return false;
    const rect = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    return rect.width > 0 &&
      rect.height > 0 &&
      computed.display !== "none" &&
      computed.visibility !== "hidden";
  }

  function normalizedBrowserURL(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return "";
      }
      return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
    } catch {
      return "";
    }
  }

  function normalizedPath(value) {
    return typeof value === "string"
      ? value.trim().replace(/\\/g, "/").replace(/\/+$/u, "")
      : "";
  }

  function threadID(value) {
    const match =
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu
        .exec(typeof value === "string" ? value.trim() : "");
    return match?.[1].toLowerCase() ?? "";
  }

  function visibleMainThreadIDs() {
    if (typeof globalThis.__codexPlusVisibleMainThreadIDs === "function") {
      return globalThis.__codexPlusVisibleMainThreadIDs();
    }
    const mainIDs = [];
    const unclassifiedIDs = [];
    for (const host of [...document.querySelectorAll(
      '[data-pip-anchor-host="codex-main-thread"]'
    )].filter(visible)) {
      const focusArea = host.closest("[data-app-shell-focus-area]")
        ?.getAttribute("data-app-shell-focus-area");
      if (focusArea === "right-panel") continue;
      const ids = focusArea === "main" ? mainIDs : unclassifiedIDs;
      for (const node of host.querySelectorAll(
        "[data-above-composer-conversation-id]"
      )) {
        const id = threadID(
          node.getAttribute("data-above-composer-conversation-id")
        );
        if (id) ids.push(id);
      }
    }
    const directIDs = [...new Set(
      mainIDs.length ? mainIDs : unclassifiedIDs
    )];
    if (directIDs.length) return directIDs;

    const messageIDs = [];
    for (const area of [...document.querySelectorAll(
      '[data-app-shell-focus-area="main"]'
    )].filter(rightPanelSurfaceVisible)) {
      for (const node of area.querySelectorAll(
        "[data-response-update-thread]"
      )) {
        if (!rightPanelSurfaceVisible(node)) continue;
        const id = threadID(
          node.getAttribute("data-response-update-thread")
        );
        if (id) messageIDs.push(id);
      }
    }
    return [...new Set(messageIDs)];
  }

  function activityThreadID(button) {
    const key = Object.keys(button).find(
      name => name.startsWith("__reactFiber$")
    );
    let fiber = key ? button[key] : null;
    for (let depth = 0; fiber && depth < 8; depth += 1, fiber = fiber.return) {
      const task = fiber.memoizedProps?.task;
      if (task?.kind === "codex" && task?.target === "local") {
        return threadID(task.id);
      }
    }
    return "";
  }

  function activityThreadIDs(title) {
    return [...new Set(
      [...document.querySelectorAll(
        '[data-slot="thread-summary-panel-item-button"]'
      )].filter(button =>
        (
          button.querySelector(
            '[data-slot="thread-summary-panel-item-label"]'
          )?.textContent ?? ""
        ).trim() === title
      ).map(activityThreadID).filter(Boolean)
    )];
  }

  function currentTaskRows(title) {
    const rows = [...document.querySelectorAll(
      "[data-app-action-sidebar-thread-row]"
    )].filter(row => {
      const rowTitle =
        row.getAttribute("data-app-action-sidebar-thread-title") ??
        row.getAttribute("aria-label") ??
        "";
      return rowTitle.trim() === title;
    });
    const selected = rows.filter(row =>
      row.getAttribute("data-app-action-sidebar-thread-selected") === "true" ||
      row.getAttribute("data-app-action-sidebar-thread-active") === "true"
    );
    return selected.length ? selected : rows;
  }

  function threadIDFromRow(row) {
    return threadID(row.getAttribute("data-app-action-sidebar-thread-id"));
  }

  function uniqueThreadIDs(rows) {
    return [...new Set(rows.map(threadIDFromRow).filter(Boolean))];
  }

  function reactGroup(element, requiredThreadKey = "") {
    const wantedThreadKey = requiredThreadKey.trim().toLowerCase();
    if (!wantedThreadKey) return null;
    const key = element && Object.keys(element).find(
      name => name.startsWith("__reactFiber$")
    );
    let fiber = key ? element[key] : null;
    for (let depth = 0; fiber && depth < 80; depth += 1, fiber = fiber.return) {
      const groups = [
        fiber.memoizedProps?.group,
        fiber.memoizedProps?.project?.group,
      ];
      for (const group of groups) {
        if (!group || !Array.isArray(group.threadKeys)) continue;
        const containsThread = group.threadKeys.some(threadKey =>
          String(threadKey ?? "").trim().toLowerCase() === wantedThreadKey
        );
        if (containsThread) return group;
      }
    }
    return null;
  }

  function sidebarProjectGroups(rows = []) {
    const groups = new Map();
    const add = group => {
      if (group?.projectId) groups.set(group.projectId, group);
    };
    for (const row of rows) {
      const container = row.closest?.(
        "[data-sidebar-project-container-id]"
      );
      const threadKey =
        row.getAttribute?.("data-app-action-sidebar-thread-id") ?? "";
      add(reactGroup(container?.querySelector?.(
        "[data-app-action-sidebar-project-label]" +
        "[data-app-action-sidebar-project-row]"
      ), threadKey) ?? reactGroup(row, threadKey));
    }
    return [...groups.values()];
  }

  function projectRepositories(group) {
    const repositories = [];
    for (const candidate of group?.gitRepos ?? []) {
      const owner = candidate?.ownerRepo?.owner?.trim?.() ?? "";
      const name = candidate?.ownerRepo?.repoName?.trim?.() ?? "";
      const root = normalizedPath(candidate?.root);
      const nested = normalizedPath(candidate?.repoPath);
      if (
        !/^[A-Za-z0-9-]+$/u.test(owner) ||
        !/^[A-Za-z0-9_.-]+$/u.test(name) ||
        [".", ".."].includes(name) ||
        !root
      ) {
        continue;
      }
      repositories.push({
        repositoryPath: `${owner}/${name}`,
        root: nested ? `${root}/${nested}`.replace(/\/+/gu, "/") : root,
      });
    }
    return repositories;
  }

  function repositoryForPath(repositories, cwd) {
    const path = normalizedPath(cwd);
    if (!path) return null;
    const matches = repositories
      .filter(repository =>
        path === repository.root ||
        path.startsWith(`${repository.root}/`)
      )
      .sort((left, right) => right.root.length - left.root.length);
    if (matches.length === 0) return null;
    const longest = matches[0].root.length;
    const closest = matches.filter(repository => repository.root.length === longest);
    const paths = new Set(closest.map(repository => repository.repositoryPath));
    return paths.size === 1 ? closest[0] : null;
  }

  async function sidebarBootstrap() {
    return Promise.resolve()
      .then(() => typeof managedIdentity !== "undefined" && managedIdentity
        ? readManagedSidebar()
        : globalThis.electronBridge?.getInitialSidebarBootstrap?.())
      .catch(() => null);
  }

  function bootstrapStateValue(bootstrap, key) {
    return bootstrap?.globalStateEntries?.find(entry => entry?.key === key)
      ?.value ?? null;
  }

  async function currentTaskIdentity(title, mainThreadId = "") {
    const rows = currentTaskRows(title);
    if (mainThreadId) {
      const bootstrap = await sidebarBootstrap();
      const entry = bootstrap?.catalogEntries?.find(
        candidate => threadID(candidate.threadId) === mainThreadId
      );
      return {
        threadId: mainThreadId,
        cwd: typeof entry?.cwd === "string" ? entry.cwd : "",
        rows: rows.filter(
          row => threadIDFromRow(row) === mainThreadId
        ),
        bootstrap,
      };
    }
    const selectedIDs = uniqueThreadIDs(rows);
    if (selectedIDs.length > 1) {
      return {
        threadId: null,
        reason: "thread-binding-ambiguous",
        rows,
      };
    }
    if (selectedIDs.length === 1) {
      const bootstrap = await sidebarBootstrap();
      const entry = bootstrap?.catalogEntries?.find(
        candidate => threadID(candidate.threadId) === selectedIDs[0]
      );
      return {
        threadId: selectedIDs[0],
        cwd: typeof entry?.cwd === "string" ? entry.cwd : "",
        rows,
        bootstrap,
      };
    }
    const activityIDs = activityThreadIDs(title);
    if (activityIDs.length > 1) {
      return {
        threadId: null,
        reason: "thread-binding-ambiguous",
        rows,
      };
    }
    if (activityIDs.length === 1) {
      const bootstrap = await sidebarBootstrap();
      const entry = bootstrap?.catalogEntries?.find(
        candidate => threadID(candidate.threadId) === activityIDs[0]
      );
      return {
        threadId: activityIDs[0],
        cwd: typeof entry?.cwd === "string" ? entry.cwd : "",
        rows,
        bootstrap,
      };
    }

    const bootstrap = await sidebarBootstrap();
    const entries = (bootstrap?.catalogEntries ?? []).filter(
      entry => typeof entry?.displayTitle === "string" &&
        entry.displayTitle.trim() === title &&
        threadID(entry.threadId)
    );
    const ids = [...new Set(entries.map(entry => threadID(entry.threadId)))];
    if (ids.length !== 1) {
      return {
        threadId: null,
        reason: ids.length
          ? "thread-binding-ambiguous"
          : "thread-binding-unavailable",
        rows,
      };
    }
    return {
      threadId: ids[0],
      cwd: typeof entries[0]?.cwd === "string" ? entries[0].cwd : "",
      rows,
      bootstrap,
    };
  }

  function linkedDepartmentProjectRepository(identity) {
    if (!threadID(identity.threadId)) return null;
    const localProjects = bootstrapStateValue(
      identity.bootstrap,
      "local-projects"
    );
    const threadOrders = bootstrapStateValue(
      identity.bootstrap,
      "sidebar-project-thread-orders"
    );
    if (!localProjects || !threadOrders) return null;

    const repositoryPaths = [];
    for (const row of identity.rows) {
      if (threadIDFromRow(row) !== identity.threadId) continue;
      const container = row.closest?.(
        "[data-sidebar-project-container-id]"
      );
      const header = container?.querySelector?.(
        "[data-app-action-sidebar-project-label]" +
        "[data-app-action-sidebar-project-row]"
      );
      if (
        header?.getAttribute("data-sidebar-project-mode") !== "chatgpt"
      ) {
        continue;
      }
      const linkedProjectId =
        header.getAttribute("data-sidebar-linked-project-id")?.trim() ?? "";
      const providerProjectId =
        header.getAttribute("data-app-action-sidebar-project-id")?.trim() ?? "";
      const label =
        header.getAttribute("data-app-action-sidebar-project-label")?.trim() ??
        "";
      const canonicalRepository =
        departmentProjectIssueRepositories.get(label);
      const localProject = localProjects[linkedProjectId];
      const orderedThreadIDs = threadOrders[linkedProjectId]?.threadIds;
      if (
        !linkedProjectId ||
        !providerProjectId ||
        !canonicalRepository ||
        !localProject ||
        localProject.id !== linkedProjectId ||
        localProject.name !== label ||
        localProject.chatGptBacking?.projectId !== providerProjectId ||
        !Array.isArray(localProject.rootPaths) ||
        !localProject.rootPaths.some(rootPath => normalizedPath(rootPath)) ||
        !Array.isArray(orderedThreadIDs) ||
        !orderedThreadIDs.some(
          threadId => threadID(threadId) === identity.threadId
        ) ||
        container.getAttribute("data-sidebar-project-container-id") !==
          `project:${linkedProjectId}`
      ) {
        return null;
      }
      repositoryPaths.push(canonicalRepository);
    }
    const unique = new Set(repositoryPaths);
    return unique.size === 1 ? [...unique][0] : null;
  }

  function projectIssueRepository(
    identity,
    {useDepartmentMapping = false} = {}
  ) {
    const groups = sidebarProjectGroups(identity.rows);
    if (useDepartmentMapping) {
      const departmentRepositories = [];
      for (const group of groups) {
        const canonicalRepository =
          departmentProjectIssueRepositories.get(group.label);
        if (!canonicalRepository) continue;
        if (!projectRepositories(group).some(
          repository =>
            repository.repositoryPath === canonicalRepository
        )) {
          return null;
        }
        departmentRepositories.push(canonicalRepository);
      }
      const uniqueDepartmentRepositories =
        new Set(departmentRepositories);
      if (uniqueDepartmentRepositories.size === 1) {
        return {
          repositoryPath: [...uniqueDepartmentRepositories][0],
          source: "department-project",
        };
      }
      if (uniqueDepartmentRepositories.size > 1) return null;

      const linkedRepository =
        linkedDepartmentProjectRepository(identity);
      if (linkedRepository) {
        return {
          repositoryPath: linkedRepository,
          source: "linked-department-project",
        };
      }
    }

    const repositories = groups.flatMap(projectRepositories);
    const byPath = repositoryForPath(repositories, identity.cwd);
    if (byPath) {
      return {
        repositoryPath: byPath.repositoryPath,
        source: "project-cwd",
      };
    }
    const paths = new Set(
      repositories.map(repository => repository.repositoryPath)
    );
    if (paths.size === 1) {
      return {
        repositoryPath: repositories[0].repositoryPath,
        source: "project",
      };
    }
    return null;
  }

  function githubRepositoryPath(remoteURL) {
    if (typeof remoteURL !== "string") return null;
    const value = remoteURL.trim();
    const match =
      /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u
        .exec(value);
    if (!match || [".", ".."].includes(match[2])) return null;
    return `${match[1]}/${match[2]}`;
  }

  async function repositoryForThread(threadId, title) {
    if (!threadID(threadId)) return null;
    try {
      const result = await appServerRequest("thread/read", {
        threadId,
        includeTurns: false,
      });
      const thread = result?.thread;
      if (
        threadID(thread?.id) !== threadId ||
        (thread?.name ?? "").trim() !== title
      ) {
        return null;
      }
      const repositoryPath = githubRepositoryPath(
        thread?.gitInfo?.originUrl
      );
      return repositoryPath
        ? {repositoryPath, source: "thread-git"}
        : null;
    } catch {
      return null;
    }
  }

  function issueURL(value) {
    if (typeof value !== "string") return null;
    const match =
      /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)$/u
        .exec(value.trim());
    if (!match || [".", ".."].includes(match[2])) return null;
    return {
      url: match[0],
      repositoryPath: `${match[1]}/${match[2]}`,
      issueNumber: Number(match[3]),
    };
  }

  function isMissingFile(error) {
    const message = error instanceof Error
      ? error.message
      : String(error ?? "");
    return /No such file or directory|os error 2|\bENOENT\b/iu.test(message);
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
    const bridge = globalThis.electronBridge;
    if (typeof bridge?.sendMessageFromView !== "function") {
      return Promise.reject(new Error("Codex 页面接口不可用"));
    }
    ensureAppServerListener();
    const id =
      `codex-plus-issue-binding-${Date.now()}-${++appServerRequestSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        appServerPending.delete(id);
        reject(new Error("Codex 页面接口超时"));
      }, 8_000);
      appServerPending.set(id, {resolve, reject, timer});
      Promise.resolve(bridge.sendMessageFromView({
        type: "mcp-request",
        hostId: "local",
        request: {id, method, params},
      })).catch(error => {
        clearTimeout(timer);
        appServerPending.delete(id);
        reject(error);
      });
    });
  }

  function localHomeDirectory() {
    if (localHomeDirectoryPromise) return localHomeDirectoryPromise;
    localHomeDirectoryPromise = appServerRequest("config/read", {
      includeLayers: true,
    }).then(result => {
      const userLayer = result?.layers?.find(layer =>
        layer?.name?.type === "user" &&
        typeof layer.name.file === "string"
      );
      const match =
        /^(\/(?:Users|home)\/[^/]+)\/\.codex\/config\.toml$/u
          .exec(userLayer?.name?.file ?? "");
      return match ? match[1] : null;
    }).catch(error => {
      localHomeDirectoryPromise = null;
      throw error;
    });
    return localHomeDirectoryPromise;
  }

  async function issueBindingForThread(threadId, title, useAdapter = false) {
    if (!threadID(threadId)) {
      return {target: null, reason: "thread-binding-invalid"};
    }
    let home;
    try {
      home = useAdapter
        ? await roleLocalHomeDirectory()
        : await localHomeDirectory();
    } catch {
      return {target: null, reason: "local-home-unavailable"};
    }
    if (!home) {
      return {target: null, reason: "local-home-unavailable"};
    }
    let result;
    try {
      result = await (useAdapter
        ? appServerAdapterRequest("fs/readFile", {
          path:
            `${home}/Library/Application Support/codex-turn-close-hook/` +
            `title-bindings/${threadId}.json`,
        })
        : appServerRequest("fs/readFile", {
        path:
          `${home}/Library/Application Support/codex-turn-close-hook/` +
          `title-bindings/${threadId}.json`,
      }));
    } catch (error) {
      return {
        target: null,
        reason: isMissingFile(error)
          ? "issue-binding-absent"
          : "issue-binding-read-failed",
      };
    }
    if (typeof result?.dataBase64 !== "string") {
      return {target: null, reason: "issue-binding-invalid"};
    }
    let binding;
    try {
      const bytes = Uint8Array.from(
        atob(result.dataBase64),
        character => character.charCodeAt(0)
      );
      binding = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return {target: null, reason: "issue-binding-invalid"};
    }
    if (
      !binding ||
      typeof binding !== "object" ||
      binding.thread_id !== threadId
    ) {
      return {target: null, reason: "issue-binding-invalid"};
    }
    if (binding.title !== title) {
      return {target: null, reason: "issue-binding-title-mismatch"};
    }
    const target = issueURL(binding.issue);
    return target
      ? {target, reason: null}
      : {target: null, reason: "issue-binding-invalid"};
  }

  async function roleLocalHomeDirectory() {
    const result = await appServerAdapterRequest("config/read", {
      includeLayers: true,
    });
    const userLayer = result?.layers?.find(layer =>
      layer?.name?.type === "user" &&
      typeof layer.name.file === "string"
    );
    const match =
      /^(\/(?:Users|home)\/[^/]+)\/\.codex\/config\.toml$/u
        .exec(userLayer?.name?.file ?? "");
    return match?.[1] ?? null;
  }

  function appServerAdapterRequest(method, params = {}) {
    const adapter = globalThis.__codexPlusAppServerAdapter;
    if (typeof adapter?.request !== "function") {
      return Promise.reject(new Error("app_server_adapter_unavailable"));
    }
    return adapter.request(method, params, {hostId: "local"});
  }

  function listIssueTarget(role, source, subject, repositoryPath) {
    const url = `https://github.com/${repositoryPath}/issues`;
    return {
      role,
      kind: "issues",
      source,
      subject,
      repositoryPath,
      issueNumber: null,
      targetURL: url,
      url,
      tabLabel: `Issues · ${repositoryPath}`,
    };
  }

  async function resolveIssueNavigation(title, mainThreadId = "") {
    const specialist = title.match(/^专员 #([1-9][0-9]*)｜(.+)$/u);
    if (specialist) {
      const identity = await currentTaskIdentity(title, mainThreadId);
      if (!identity.threadId) {
        return {target: null, reason: identity.reason};
      }
      const binding = await issueBindingForThread(identity.threadId, title);
      if (!binding.target) {
        if (binding.reason !== "issue-binding-absent") return binding;
        const repository = projectIssueRepository(
          identity,
          {useDepartmentMapping: true}
        );
        if (!repository) return binding;
        const issueNumber = Number(specialist[1]);
        const targetURL =
          `https://github.com/${repository.repositoryPath}` +
          `/issues/${issueNumber}`;
        return {
          target: {
            role: "specialist",
            kind: "issue",
            source: "project-specialist-fallback",
            subject: `#${issueNumber}`,
            repositoryPath: repository.repositoryPath,
            issueNumber,
            targetURL,
            url: targetURL,
            tabLabel: null,
          },
          reason: null,
        };
      }
      if (binding.target.issueNumber !== Number(specialist[1])) {
        return {target: null, reason: "issue-binding-number-mismatch"};
      }
      return {
        target: {
          role: "specialist",
          kind: "issue",
          source: "title-binding",
          subject: `#${specialist[1]}`,
          repositoryPath: binding.target.repositoryPath,
          issueNumber: binding.target.issueNumber,
          targetURL: binding.target.url,
          url: binding.target.url,
          tabLabel: null,
        },
        reason: null,
      };
    }

    const manager = title.match(/^主管｜(.+)$/u);
    if (!manager) return {target: null, reason: "ordinary-task"};
    const departmentRepository = departmentIssueRepositories.get(
      manager[1].trim()
    );
    if (departmentRepository) {
      return {
        target: listIssueTarget(
          "manager",
          "department",
          manager[1].trim(),
          departmentRepository
        ),
        reason: null,
      };
    }

    const identity = await currentTaskIdentity(title, mainThreadId);
    if (!identity.threadId) {
      return {target: null, reason: identity.reason};
    }
    const repository = projectIssueRepository(identity) ??
      await repositoryForThread(identity.threadId, title);
    if (!repository) {
      return {target: null, reason: "project-repository-unavailable"};
    }
    return {
      target: listIssueTarget(
        "manager",
        repository.source,
        manager[1].trim(),
        repository.repositoryPath
      ),
      reason: null,
    };
  }

  function showBrowserTabs() {
    [...document.querySelectorAll('button[aria-label="Show tabs"]')]
      .find(rightPanelSurfaceVisible)
      ?.click();
  }

  function rightPanelSurfaceVisible(element) {
    if (!visible(element)) return false;
    if (
      element.checkVisibility &&
      !element.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
      })
    ) {
      return false;
    }
    const viewportWidth =
      document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight =
      document.documentElement.clientHeight || window.innerHeight;
    const rect = element.getBoundingClientRect();
    if (
      rect.right <= 0 ||
      rect.bottom <= 0 ||
      rect.left >= viewportWidth ||
      rect.top >= viewportHeight
    ) {
      return false;
    }

    let ancestor = element;
    const clips = new Set(["auto", "clip", "hidden", "scroll"]);
    while (ancestor && ancestor !== document.documentElement) {
      if (
        ancestor.getAttribute("aria-hidden") === "true" ||
        ancestor.hasAttribute("inert")
      ) {
        return false;
      }
      const computed = getComputedStyle(ancestor);
      if (
        computed.display === "none" ||
        computed.visibility === "hidden" ||
        computed.visibility === "collapse" ||
        computed.contentVisibility === "hidden" ||
        Number.parseFloat(computed.opacity) === 0
      ) {
        return false;
      }
      if (
        ancestor !== element &&
        (
          clips.has(computed.overflowX) ||
          clips.has(computed.overflowY)
        )
      ) {
        const bounds = ancestor.getBoundingClientRect();
        const intersectionWidth =
          Math.min(rect.right, bounds.right) -
          Math.max(rect.left, bounds.left);
        const intersectionHeight =
          Math.min(rect.bottom, bounds.bottom) -
          Math.max(rect.top, bounds.top);
        if (intersectionWidth <= 0 || intersectionHeight <= 0) {
          return false;
        }
      }
      ancestor = ancestor.parentElement;
    }
    return true;
  }

  function browserTabStripSurfaces() {
    return [...document.querySelectorAll(
      '[data-app-shell-tab-strip-controller="right"]'
    )];
  }

  function browserTabStrips() {
    return browserTabStripSurfaces().filter(rightPanelSurfaceVisible);
  }

  function browserTabs() {
    return browserTabStrips().flatMap(strip =>
      [...strip.querySelectorAll('[role="tab"]')].filter(browserTabVisible)
    );
  }

  function browserTabIDsInDocument() {
    const strips = browserTabStripSurfaces();
    const webviews = [...document.querySelectorAll(
      "webview[data-browser-sidebar-browser-tab-id]"
    )];
    if (!strips.length && !webviews.length) return null;
    return new Set([
      ...strips.flatMap(strip =>
        [...strip.querySelectorAll('[role="tab"]')]
      ).map(browserTabID),
      ...webviews.map(view =>
        view.getAttribute("data-browser-sidebar-browser-tab-id")
      ),
    ].filter(Boolean));
  }

  function browserTabVisible(tab) {
    if (!visible(tab)) return false;
    const strip = tab.closest(
      '[data-app-shell-tab-strip-controller="right"]'
    );
    if (!strip) return false;
    if (
      tab.checkVisibility &&
      !tab.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
      })
    ) {
      return false;
    }
    let ancestor = tab;
    while (ancestor) {
      if (
        ancestor.getAttribute("aria-hidden") === "true" ||
        ancestor.hasAttribute("inert")
      ) {
        return false;
      }
      const computed = getComputedStyle(ancestor);
      if (
        computed.display === "none" ||
        computed.visibility === "hidden" ||
        computed.visibility === "collapse" ||
        computed.contentVisibility === "hidden" ||
        Number.parseFloat(computed.opacity) === 0
      ) {
        return false;
      }
      if (ancestor === strip) break;
      ancestor = ancestor.parentElement;
    }
    return true;
  }

  function browserTabsCollapsed() {
    return [...document.querySelectorAll(
      'button[aria-label="Show tabs"]'
    )].some(rightPanelSurfaceVisible);
  }

  function browserTabsReady() {
    if (browserTabs().length) return true;
    return [...document.querySelectorAll(
      '[data-app-shell-focus-area="right-panel"] button[aria-label="New tab"]'
    )].some(rightPanelSurfaceVisible);
  }

  function browserTabID(tab) {
    return tab.closest("[data-tab-id]")
      ?.getAttribute("data-tab-id") ?? "";
  }

  function browserTabElements() {
    return browserTabStripSurfaces().flatMap(strip =>
      [...strip.querySelectorAll('[role="tab"]')]
    );
  }

  function browserTabElementByID(tabID) {
    if (!tabID) return null;
    return browserTabElements().find(tab =>
      browserTabID(tab) === tabID
    ) ?? null;
  }

  function browserTabWebviewByID(tabID) {
    if (!tabID) return null;
    return [...document.querySelectorAll(
      "webview[data-browser-sidebar-browser-tab-id]"
    )].find(
      view => view.getAttribute(
        "data-browser-sidebar-browser-tab-id"
      ) === tabID
    ) ?? null;
  }

  function browserTabURLByID(tabID) {
    const webview = browserTabWebviewByID(tabID);
    try {
      return normalizedBrowserURL(
        webview?.getURL?.() ?? webview?.src ?? ""
      );
    } catch {
      return "";
    }
  }

  function browserTabWebview(tab) {
    const tabID = browserTabID(tab);
    return tabID ? browserTabWebviewByID(tabID) : null;
  }

  function browserTabIDs() {
    return browserTabIDsInDocument()
      ?? new Set(
        browserTabElements().map(browserTabID).filter(Boolean)
      );
  }

  function newBrowserTabs(tabsBefore) {
    return browserTabElements()
      .filter(tab => {
        const tabID = browserTabID(tab);
        return tabID && !tabsBefore.has(tabID);
      });
  }

  function browserTabURL(tab) {
    const webview = browserTabWebview(tab);
    try {
      return normalizedBrowserURL(
        webview?.getURL?.() ?? webview?.src ?? ""
      );
    } catch {
      return "";
    }
  }

  function browserTabIsLoadingMainFrame(tab) {
    const webview = browserTabWebview(tab);
    try {
      return webview?.isLoadingMainFrame?.() === true;
    } catch {
      return false;
    }
  }

  function browserTabURLPending(tab) {
    const webview = browserTabWebview(tab);
    if (!webview) return false;
    try {
      return !normalizedBrowserURL(
        webview.getURL?.() ?? webview.src ?? ""
      );
    } catch {
      return true;
    }
  }

  function expectedIssueTabLabel(task) {
    if (task.tabLabel) return task.tabLabel;
    if (
      task.kind === "issue"
      && task.issueNumber
      && task.repositoryPath
    ) {
      return `Issue #${task.issueNumber} · ${task.repositoryPath}`;
    }
    return null;
  }

  function escapedPattern(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  }

  function issueTabLabelMatches(task, label) {
    const value = (label ?? "").trim();
    if (!value) return false;
    const expected = expectedIssueTabLabel(task);
    if (expected && value === expected) return true;
    if (
      task.kind === "issue"
      && task.issueNumber
      && task.repositoryPath
    ) {
      const issue = new RegExp(
        `(?:^|\\s)(?:Issue\\s+)?#${escapedPattern(task.issueNumber)}` +
        `\\s*·\\s*${escapedPattern(task.repositoryPath)}(?:\\s|$)`,
        "u"
      );
      return issue.test(value);
    }
    return task.kind === "issues"
      && value === `Issues · ${task.repositoryPath}`;
  }

  function rejectedIssueTabKey(tabID, targetURL) {
    return `${tabID}\n${normalizedBrowserURL(targetURL)}`;
  }

  function browserTabMayMatchTask(task, tab) {
    const tabID = browserTabID(tab);
    const claim = tabID ? issueTargetByTabID.get(tabID) : null;
    if (
      claim?.targetURL === normalizedBrowserURL(task.targetURL)
    ) {
      return true;
    }
    return !rejectedIssueTabIDs.has(
      rejectedIssueTabKey(tabID, task.targetURL)
    )
      && browserTabVisible(tab)
      && issueTabLabelMatches(
        task,
        tab.getAttribute("aria-label")
      );
  }

  function browserTabMatchesConversation(task, webview) {
    const conversation = webview?.getAttribute(
      "data-browser-sidebar-conversation-id"
    );
    return !task.threadId
      || !conversation
      || conversation === task.threadId;
  }

  function claimIssueTabTarget(
    tab,
    targetURL,
    {pending = false, owner = null} = {}
  ) {
    const tabID = browserTabID(tab);
    if (!tabID) return null;
    const current = issueTargetByTabID.get(tabID);
    if (current?.targetURL === targetURL) {
      if (owner) current.owner = owner;
      if (pending && browserTabIsLoadingMainFrame(tab)) {
        current.locked = false;
      }
      return current;
    }
    current?.dispose?.();

    const events = [
      "did-start-navigation",
      "did-redirect-navigation",
      "did-navigate",
      "did-navigate-in-page",
    ];
    const initialURL = browserTabURL(tab);
    const loading = browserTabIsLoadingMainFrame(tab);
    const claim = {
      targetURL,
      canonicalURL: initialURL || targetURL,
      redirectURL: "",
      locked: !(pending && loading) && Boolean(initialURL),
      owner,
      webview: null,
      attach: null,
      dispose: null,
    };
    const detach = () => {
      if (!claim.webview) return;
      claim.webview.removeEventListener("did-stop-loading", handleStop);
      for (const type of events) {
        claim.webview.removeEventListener(type, handleNavigation);
      }
      claim.webview = null;
    };
    const invalidate = () => {
      detach();
      issueTargetByTabID.delete(tabID);
    };
    const handleStop = () => {
      const currentURL = browserTabURL(tab);
      if (currentURL) claim.canonicalURL = currentURL;
      claim.locked = true;
    };
    const handleNavigation = event => {
      const navigationURL = normalizedBrowserURL(
        event?.url ?? event?.validatedURL
      );
      if (!navigationURL) return;
      if (
        event?.type === "did-redirect-navigation" &&
        event?.isMainFrame !== false &&
        !claim.locked
      ) {
        if (navigationURL !== targetURL) claim.redirectURL = navigationURL;
        return;
      }
      const startsAnotherNavigation =
        event?.type === "did-start-navigation" &&
        event?.isMainFrame !== false &&
        !claim.locked &&
        navigationURL !== targetURL &&
        navigationURL !== claim.redirectURL;
      if (startsAnotherNavigation) {
        invalidate();
        return;
      }
      if (
        claim.locked &&
        event?.isMainFrame !== false &&
        navigationURL !== claim.canonicalURL
      ) {
        invalidate();
      }
    };
    claim.attach = () => {
      const webview = browserTabWebview(tab);
      if (!webview || webview === claim.webview) return;
      detach();
      claim.webview = webview;
      webview.addEventListener("did-stop-loading", handleStop);
      for (const type of events) {
        webview.addEventListener(type, handleNavigation);
      }
    };
    claim.dispose = detach;
    issueTargetByTabID.set(tabID, claim);
    claim.attach();
    return claim;
  }

  function issueTabCandidateState(task) {
    const targetURL = normalizedBrowserURL(task.targetURL);
    const matches = new Map();
    const openTabIDs = browserTabIDsInDocument();
    if (openTabIDs) {
      for (const [tabID, claim] of issueTargetByTabID) {
        if (openTabIDs.has(tabID)) continue;
        claim.dispose?.();
        issueTargetByTabID.delete(tabID);
      }
    }

    const add = (tabID, source) => {
      if (!tabID) return;
      const current = matches.get(tabID) ?? {
        tabID,
        tab: browserTabElementByID(tabID),
        webview: browserTabWebviewByID(tabID),
        sources: new Set(),
      };
      current.tab ??= browserTabElementByID(tabID);
      current.webview ??= browserTabWebviewByID(tabID);
      current.sources.add(source);
      matches.set(tabID, current);
    };

    for (const [tabID, claim] of issueTargetByTabID) {
      if (claim.targetURL !== targetURL) continue;
      const currentURL = browserTabURLByID(tabID);
      if (
        claim.locked
        && currentURL
        && currentURL !== claim.canonicalURL
      ) {
        claim.dispose?.();
        issueTargetByTabID.delete(tabID);
        continue;
      }
      claim.attach?.();
      add(tabID, "claim");
    }

    for (const tab of browserTabElements()) {
      const tabID = browserTabID(tab);
      const currentURL = browserTabURLByID(tabID);
      if (currentURL === targetURL) {
        add(tabID, "url");
      } else if (
        !currentURL
        && !rejectedIssueTabIDs.has(
          rejectedIssueTabKey(tabID, targetURL)
        )
        && browserTabVisible(tab)
        && issueTabLabelMatches(
          task,
          tab.getAttribute("aria-label")
        )
      ) {
        add(tabID, "label");
      }
    }

    for (const webview of document.querySelectorAll(
      "webview[data-browser-sidebar-browser-tab-id]"
    )) {
      const tabID = webview.getAttribute(
        "data-browser-sidebar-browser-tab-id"
      );
      if (!browserTabMatchesConversation(task, webview)) continue;
      let currentURL = "";
      try {
        currentURL = normalizedBrowserURL(
          webview.getURL?.() ?? webview.src ?? ""
        );
      } catch {}
      if (currentURL === targetURL) add(tabID, "webview");
    }

    return {
      targetURL,
      matches: [...matches.values()].map(match => ({
        ...match,
        sources: [...match.sources],
        selected: match.tab?.getAttribute("aria-selected") === "true",
      })),
    };
  }

  function issueTab(task, pendingIDs = null, ignoredTabIDs = null) {
    const state = issueTabCandidateState(task);
    const matches = state.matches.filter(match =>
      !ignoredTabIDs?.has(match.tabID)
    );
    if (matches.length !== 1) return null;
    const match = matches[0];
    if (!match.tab) return null;
    claimIssueTabTarget(match.tab, state.targetURL, {
      pending: Boolean(pendingIDs?.has(match.tabID)),
    });
    return match.tab;
  }

  function waitForOpenedIssueTab(
    task,
    tabsBefore,
    ignoredTabIDs = null,
    timeout = 5_000
  ) {
    const targetURL = normalizedBrowserURL(task.targetURL);
    const navigationEvents = [
      "did-start-navigation",
      "did-navigate",
      "did-navigate-in-page",
    ];
    return new Promise(resolve => {
      const watched = new Map();
      let settled = false;
      let timer = null;
      let poll = null;

      const cleanup = () => {
        for (const [webview, listener] of watched) {
          for (const type of navigationEvents) {
            webview.removeEventListener(type, listener);
          }
        }
        watched.clear();
      };
      const finish = result => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(timer);
        cleanup();
        resolve(result);
      };
      const handleNavigation = (event, tab) => {
        if (event?.isMainFrame === false) return;
        if (
          normalizedBrowserURL(event?.url ?? event?.validatedURL) ===
            targetURL
        ) {
          claimIssueTabTarget(tab, targetURL, {pending: true});
          finish({tab, created: true});
        }
      };
      const watch = tab => {
        const webview = browserTabWebview(tab);
        if (!webview || watched.has(webview)) return;
        const listener = event => handleNavigation(event, tab);
        watched.set(webview, listener);
        for (const type of navigationEvents) {
          webview.addEventListener(type, listener);
        }
      };
      const check = () => {
        if (disposed || issueNavigationTask !== task) {
          finish(null);
          return;
        }
        const pendingIDs = new Set(
          newBrowserTabs(tabsBefore).map(browserTabID).filter(Boolean)
        );
        const existing = issueTab(task, pendingIDs, ignoredTabIDs);
        if (existing) {
          finish({tab: existing, created: false});
          return;
        }
        for (const tab of newBrowserTabs(tabsBefore)) {
          if (!tab.isConnected) continue;
          watch(tab);
          if (browserTabURL(tab) === targetURL) {
            claimIssueTabTarget(tab, targetURL, {pending: true});
            finish({tab, created: true});
            return;
          }
        }
      };

      poll = setInterval(check, 50);
      timer = setTimeout(() => finish(null), timeout);
      check();
    });
  }

  function activateIssueTab(tab) {
    showBrowserTabs();
    tab.scrollIntoView?.({block: "nearest", inline: "nearest"});
    if (tab.getAttribute("aria-selected") !== "true") tab.click();
  }

  async function waitForCondition(predicate, timeout = 3_000) {
    const deadline = Date.now() + timeout;
    while (!disposed && Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return null;
  }

  async function openIssueTab(task, ignoredTabIDs = null) {
    task.phase = "opening";
    const tabsBefore = browserTabIDs();
    const link = document.createElement("a");
    link.href = task.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    document.body.append(link);
    link.click();
    link.remove();

    const opened = (await waitForOpenedIssueTab(
      task,
      tabsBefore,
      ignoredTabIDs
    ))?.tab;
    if (disposed || issueNavigationTask !== task) return;
    if (!opened) {
      task.phase = "failed";
      task.lastResult = "tab-not-found";
      return;
    }
    task.tabMatchCount = 1;
    task.tabMatchIDs = [browserTabID(opened)].filter(Boolean);
    task.tabMatchURLs = [browserTabURL(opened)];
    task.tabMatchSources = [["opened"]];
    activateIssueTab(opened);
    task.phase = "opened";
    task.lastResult = "opened";
    task.tabLabel = opened.getAttribute("aria-label");
  }

  async function ensureIssueTab(task) {
    showBrowserTabs();
    const surface = await waitForCondition(
      () => {
        showBrowserTabs();
        const state = issueTabCandidateState(task);
        if (state.matches.length) return state;
        if (browserTabElements().some(tab =>
          browserTabMayMatchTask(task, tab)
          && browserTabURLPending(tab)
        )) return null;
        return browserTabsReady() ? state : null;
      },
      5_000
    );
    if (disposed || issueNavigationTask !== task) return;
    if (!surface) {
      task.phase = "failed";
      task.lastResult = "tabs-not-ready";
      return;
    }

    const recordMatches = state => {
      task.tabMatchCount = state.matches.length;
      task.tabMatchIDs = state.matches.map(match => match.tabID);
      task.tabMatchURLs = state.matches.map(match =>
        browserTabURLByID(match.tabID)
      );
      task.tabMatchSources = state.matches.map(match => match.sources);
    };
    recordMatches(surface);

    if (surface.matches.length > 1) {
      task.phase = "ambiguous";
      task.lastResult = "multiple-target-tabs";
      return;
    }

    if (surface.matches.length === 1) {
      const resolved = await waitForCondition(
        () => {
          const state = issueTabCandidateState(task);
          if (state.matches.length !== 1) return { state };
          const tab = state.matches[0].tab;
          if (!tab) return null;
          tab.scrollIntoView?.({
            block: "nearest",
            inline: "nearest",
          });
          return rightPanelSurfaceVisible(tab) ? { state } : null;
        },
        5_000
      );
      if (disposed || issueNavigationTask !== task) return;
      if (!resolved) {
        task.phase = "failed";
        task.lastResult = "tab-ui-not-mounted";
        return;
      }
      recordMatches(resolved.state);
      if (resolved.state.matches.length > 1) {
        task.phase = "ambiguous";
        task.lastResult = "multiple-target-tabs";
        return;
      }
      const existing = resolved.state.matches[0]?.tab ?? null;
      if (!existing) {
        task.phase = "failed";
        task.lastResult = "tab-ui-not-mounted";
        return;
      }
      const sources = new Set(resolved.state.matches[0].sources);
      const labelOnly = sources.size === 1 && sources.has("label");
      const claim = claimIssueTabTarget(
        existing,
        surface.targetURL,
        {owner: task}
      );
      const labelTabID = resolved.state.matches[0].tabID;
      const releaseLabelClaim = () => {
        const currentClaim = issueTargetByTabID.get(labelTabID);
        if (currentClaim !== claim || currentClaim.owner !== task) {
          return;
        }
        claim.dispose?.();
        issueTargetByTabID.delete(labelTabID);
      };
      const selected = existing.getAttribute("aria-selected") === "true";
      activateIssueTab(existing);
      if (labelOnly) {
        const verified = await waitForCondition(
          () => {
            if (disposed || issueNavigationTask !== task) {
              return "cancelled";
            }
            return browserTabURLByID(labelTabID) ===
              surface.targetURL;
          }
        );
        if (disposed || issueNavigationTask !== task) {
          releaseLabelClaim();
          return;
        }
        if (verified === "cancelled") {
          releaseLabelClaim();
          return;
        }
        if (!verified) {
          releaseLabelClaim();
          rejectedIssueTabIDs.add(
            rejectedIssueTabKey(labelTabID, surface.targetURL)
          );
          await openIssueTab(task, new Set([labelTabID]));
          return;
        }
      }
      task.phase = selected ? "selected" : "switched";
      task.lastResult = task.phase;
      task.tabLabel = existing.getAttribute("aria-label");
      return;
    }

    await openIssueTab(task);
  }

  async function checkIssueNavigation() {
    const title = document.title.trim();
    const mainThreadIDs = visibleMainThreadIDs();
    const mainThreadId = mainThreadIDs.length === 1
      ? mainThreadIDs[0]
      : "";
    const mainThreadState = mainThreadIDs.length === 1
      ? mainThreadId
      : mainThreadIDs.length === 0 ? "$none" : "$ambiguous";
    const navigationKey = `${mainThreadState}\n${title}`;
    if (issueNavigationKey === navigationKey) return;
    issueNavigationKey = navigationKey;
    const generation = ++issueNavigationGeneration;
    issueNavigationTask = null;
    issueNavigationState = {
      taskTitle: title,
      phase: "resolving",
      lastResult: null,
    };
    const resolution = mainThreadIDs.length > 1
      ? {target: null, reason: "thread-binding-ambiguous"}
      : await resolveIssueNavigation(title, mainThreadId);
    const currentMainThreadIDs = visibleMainThreadIDs();
    const currentMainThreadState = currentMainThreadIDs.length === 1
      ? currentMainThreadIDs[0]
      : currentMainThreadIDs.length === 0 ? "$none" : "$ambiguous";
    if (
      disposed ||
      generation !== issueNavigationGeneration ||
      document.title.trim() !== title ||
      currentMainThreadState !== mainThreadState
    ) {
      return;
    }
    if (!resolution.target) {
      issueNavigationTask = null;
      issueNavigationState = {
        taskTitle: title,
        phase: "unmatched",
        lastResult: resolution.reason,
      };
      return;
    }
    const task = {
      ...resolution.target,
      taskTitle: title,
      threadId: mainThreadId,
      phase: "pending",
      lastResult: null,
    };
    issueNavigationTask = task;
    issueNavigationState = task;
    void ensureIssueTab(task);
  }

  function currentActivityThreadID(title) {
    const mainThreadIDs = visibleMainThreadIDs();
    if (mainThreadIDs.length === 1) return mainThreadIDs[0];
    if (mainThreadIDs.length > 1) return "";
    const selectedRowIDs = uniqueThreadIDs(currentTaskRows(title).filter(
      row =>
        row.getAttribute(
          "data-app-action-sidebar-thread-selected"
        ) === "true" ||
        row.getAttribute("data-app-action-sidebar-thread-active") === "true"
    ));
    return selectedRowIDs.length === 1 ? selectedRowIDs[0] : "";
  }

  function handleActivityTaskClick(event) {
    const activityViewOpen = [...document.querySelectorAll(
      'button[aria-label="Activity view"]'
    )].some(button =>
      button.getAttribute("aria-pressed") === "true" && visible(button)
    );
    if (!activityViewOpen || !browserTabsCollapsed()) return;

    const summary = event.target.closest?.(
      '[data-slot="thread-summary-panel-item-button"]'
    );
    const row = event.target.closest?.(
      "[data-app-action-sidebar-thread-row]"
    );
    const control = event.target.closest?.("button");
    if (!summary && !row) return;
    if (
      control &&
      ["Pin chat", "Unpin chat", "Archive chat"].includes(
        control.getAttribute("aria-label")
      )
    ) {
      return;
    }
    const requestedTitle = summary
      ? (
        summary.querySelector(
          '[data-slot="thread-summary-panel-item-label"]'
        )?.textContent ?? ""
      ).trim()
      : (
        row.getAttribute("data-app-action-sidebar-thread-title") ??
        row.getAttribute("aria-label") ??
        ""
      ).trim();
    if (!requestedTitle || document.title.trim() !== requestedTitle) return;

    const title = document.title.trim();
    const requestedThreadID = summary
      ? activityThreadID(summary)
      : threadIDFromRow(row);
    const currentThreadID = currentActivityThreadID(title);
    if (
      !requestedThreadID ||
      !currentThreadID ||
      requestedThreadID !== currentThreadID
    ) {
      return;
    }
    requestAnimationFrame(() => {
      if (disposed || document.title.trim() !== title) return;
      if (currentActivityThreadID(title) !== currentThreadID) return;
      if (!browserTabsCollapsed()) return;
      issueNavigationKey = null;
      schedule();
    });
  }

  function sideChatTabs() {
    return [...document.querySelectorAll('[role="tab"][aria-label^="Side chat"]')]
      .filter(visible);
  }

  function sideChatIdentity(tab) {
    return tab.getAttribute("aria-controls") ??
      tab.id ??
      tab.getAttribute("aria-label") ??
      "";
  }

  function hasNewSideChat(split) {
    return sideChatTabs().some(tab =>
      !split.initialSideChatIds.has(sideChatIdentity(tab))
    );
  }

  function projectNewTaskLabel(label) {
    return /^(?:Start new chat in |New chat in )/i.test(label);
  }

  function threadComposerReady() {
    return [...document.querySelectorAll(
      '[contenteditable="true"][role="textbox"]'
    )].filter(visible).some(editor => {
      const label = editor.getAttribute("aria-label") ?? "";
      return label && label !== "Do anything" && label !== "Starting chat";
    });
  }

  function blankNewTaskReady() {
    return [...document.querySelectorAll(
      '[contenteditable="true"][role="textbox"]'
    )].filter(visible).some(editor =>
      editor.getAttribute("aria-label") === "Do anything"
    );
  }

  function settledMainThreadIDs(split) {
    return visibleMainThreadIDs().filter(id =>
      !split.initialMainIds.has(id)
    );
  }

  function currentMainThreadSet() {
    return new Set(visibleMainThreadIDs());
  }

  function newTaskPageChanged(split) {
    return document.title !== split.initialTitle || blankNewTaskReady();
  }

  function stopNewTaskSplit(result) {
    if (!newTaskSplit) return;
    clearTimeout(newTaskSplitTimer);
    newTaskSplitTimer = null;
    lastNewTaskSplit = {
      result,
      attempts: newTaskSplit.attempts,
      elapsedMs: Date.now() - newTaskSplit.startedAt,
    };
    newTaskSplit = null;
  }

  function scheduleNewTaskSplitCheck(delay) {
    clearTimeout(newTaskSplitTimer);
    newTaskSplitTimer = setTimeout(checkNewTaskSplit, delay);
  }

  function checkNewTaskSplit() {
    newTaskSplitTimer = null;
    if (disposed || !newTaskSplit) return;
    if (globalThis.__smartShadowManagedWindow?.settings?.commandTSplit === false) {
      stopNewTaskSplit("disabled");
      return;
    }
    if (Date.now() - newTaskSplit.startedAt > 180_000) {
      stopNewTaskSplit("timeout");
      return;
    }
    if (!newTaskSplit.pageChanged) {
      newTaskSplit.pageChanged = newTaskPageChanged(newTaskSplit);
      if (!newTaskSplit.pageChanged) {
        scheduleNewTaskSplitCheck(250);
        return;
      }
    }
    if (hasNewSideChat(newTaskSplit)) {
      stopNewTaskSplit("opened");
      return;
    }
    const settledIDs = settledMainThreadIDs(newTaskSplit);
    if (settledIDs.length > 1) {
      stopNewTaskSplit("thread-ambiguous");
      return;
    }
    if (settledIDs.length === 0) {
      if (newTaskSplit.boundThreadId) {
        stopNewTaskSplit("thread-changed");
      } else {
        scheduleNewTaskSplitCheck(250);
      }
      return;
    }
    if (settledIDs.length === 1) {
      if (newTaskSplit.boundThreadId) {
        if (settledIDs[0] !== newTaskSplit.boundThreadId) {
          stopNewTaskSplit("thread-changed");
          return;
        }
      } else {
        newTaskSplit.boundThreadId = settledIDs[0];
      }
    }
    const visibleNow = currentMainThreadSet();
    if (newTaskSplit.boundThreadId && !visibleNow.has(newTaskSplit.boundThreadId)) {
      stopNewTaskSplit("thread-changed");
      return;
    }
    if (newTaskSplit.dispatched) {
      stopNewTaskSplit("no-effect");
      return;
    }
    if (!newTaskSplit.boundThreadId || !threadComposerReady()) {
      scheduleNewTaskSplitCheck(250);
      return;
    }
    newTaskSplit.dispatched = true;
    const event = new KeyboardEvent("keydown", {
      key: "t",
      code: "KeyT",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(event);
    newTaskSplit.attempts++;
    newTaskSplit.lastResult = event.defaultPrevented
      ? "handled"
      : "unhandled";
    setTimeout(() => {
      if (!newTaskSplit) return;
      const settled = settledMainThreadIDs(newTaskSplit);
      if (settled.length > 1) {
        stopNewTaskSplit("thread-ambiguous");
        return;
      }
      if (settled.length === 0) {
        stopNewTaskSplit("thread-changed");
        return;
      }
      if (settled[0] !== newTaskSplit.boundThreadId) {
        stopNewTaskSplit("thread-changed");
        return;
      }
      if (hasNewSideChat(newTaskSplit)) {
        stopNewTaskSplit("opened");
      } else {
        stopNewTaskSplit("no-effect");
      }
    }, 650);
  }

  function trustedSidebarThreadClick(event) {
    const row = event.target?.closest?.(
      "[data-app-action-sidebar-thread-row]"
    );
    const summary = event.target?.closest?.(
      '[data-slot="thread-summary-panel-item-button"]'
    );
    const source = row ?? summary;
    if (!source) return "";
    return threadID(
      source.getAttribute("data-app-action-sidebar-thread-id") ??
      source.getAttribute("aria-controls") ??
      ""
    );
  }

  function armNewTaskSplit() {
    if (globalThis.__smartShadowManagedWindow?.settings?.commandTSplit === false) {
      return;
    }
    clearTimeout(newTaskSplitTimer);
    newTaskSplit = {
      startedAt: Date.now(),
      attempts: 0,
      lastResult: null,
      initialTitle: document.title,
      pageChanged: blankNewTaskReady(),
      boundThreadId: "",
      dispatched: false,
      initialSideChatIds: new Set(
        sideChatTabs().map(sideChatIdentity)
      ),
      initialMainIds: new Set(visibleMainThreadIDs()),
    };
    scheduleNewTaskSplitCheck(250);
  }

  function handleNewTaskClick(event) {
    if (disposed) return;
    schedule();
    if (newTaskSplit) {
      const clickedThreadID = trustedSidebarThreadClick(event);
      if (clickedThreadID && clickedThreadID !== newTaskSplit.boundThreadId) {
        stopNewTaskSplit("navigation-changed");
        return;
      }
      if (event.isTrusted &&
          event.target?.closest?.('nav[aria-label="Home"]')) {
        stopNewTaskSplit("navigation-changed");
        return;
      }
      if (event.isTrusted && !newTaskSplit.pageChanged &&
          !newTaskPageChanged(newTaskSplit)) {
        stopNewTaskSplit("navigation-changed");
        return;
      }
      return;
    }
    const button = event.target?.closest?.("button[aria-label]");
    if (!button || button.disabled ||
        button.getAttribute("aria-disabled") === "true") {
      return;
    }
    const label = button.getAttribute("aria-label") ?? "";
    if (projectNewTaskLabel(label)) {
      armNewTaskSplit();
    }
  }

  function icon(id) {
    if (id !== "settings") return "";
    return '<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="10" cy="10" r="9.25"/><path d="M10 6.75v6.5M6.75 10h6.5"/></svg>';
  }

  function applyPresentation(target, template) {
    target.className = template.className
      .replace(/\btouch-none\b/g, "")
      .trim();
    for (const name of [
      "data-color",
      "data-variant",
      "data-squircle",
      "data-uniform",
      "data-size",
      "data-icon-size",
    ]) {
      const value = template.getAttribute(name);
      if (value === null) target.removeAttribute(name);
      else target.setAttribute(name, value);
    }
    const inner = target.firstElementChild;
    if (inner) {
      inner.className = template.firstElementChild?.className ?? "";
    }
    const svg = target.querySelector("svg");
    if (svg) {
      svg.setAttribute(
        "class",
        template.querySelector("svg")?.getAttribute("class") ?? ""
      );
    }
  }

  function makeButton(id, label, action) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.codexPlusEntry = id;
    button.title = label;
    button.setAttribute("aria-label", label);
    const inner = document.createElement("span");
    inner.innerHTML = icon(id);
    const accessible = document.createElement("span");
    accessible.className = "sr-only";
    accessible.textContent = label;
    inner.append(accessible);
    button.append(inner);
    button.addEventListener("click", action);
    return button;
  }

  function commonAncestor(left, right) {
    const ancestors = new Set();
    for (let node = left; node; node = node.parentElement) ancestors.add(node);
    for (let node = right; node; node = node.parentElement) {
      if (ancestors.has(node)) return node;
    }
    return null;
  }

  function currentSidebarFooter() {
    const roots = [...document.querySelectorAll(
      '[data-sidebar-navigation-root="true"]'
    )];
    if (roots.length !== 1) return null;
    const root = roots[0];
    const navs = [...root.querySelectorAll('nav[role="navigation"]')];
    if (navs.length !== 1) return null;
    const accounts = [...root.querySelectorAll(
      'button[aria-label="Open profile menu"]'
    )];
    if (accounts.length !== 1) return null;
    const profile = accounts[0];
    if (navs[0].contains(profile)) return null;
    const usage = [...root.querySelectorAll(
      'button[aria-label="Usage"]'
    )];
    if (usage.length !== 1 || usage[0] === profile) return null;
    const row = commonAncestor(profile, usage[0]);
    if (!row || row === root || row.contains(navs[0])) return null;
    const profileGroup = [...row.children].find(child =>
      child.contains(profile)
    );
    const usageGroup = [...row.children].find(child =>
      child.contains(usage[0])
    );
    if (!profileGroup || !usageGroup || profileGroup === usageGroup) {
      return null;
    }
    const otherGroups = [...row.children].filter(child =>
      child !== profileGroup && child !== usageGroup
    );
    if (otherGroups.length !== 0) return null;
    const template = usage[0];
    if (!template.querySelector("svg") &&
        !template.classList.contains("Button-LMbtD0")) {
      return null;
    }
    return {host: usageGroup, template};
  }

  function applyEntryPresentation(button, template) {
    applyPresentation(button, template);
    const svg = button.querySelector("svg");
    if (!svg) return;
    svg.setAttribute("data-no-autosize", "true");
    svg.setAttribute("width", "20");
    svg.setAttribute("height", "20");
    svg.style.width = "20px";
    svg.style.height = "20px";
    svg.setAttribute("stroke-width", "1.5");
  }

  function mountSidebarFooter(found) {
    const managedSettings = document.querySelector(
      '[data-smart-shadow-entry="settings"]'
    );
    if (managedSettings) {
      if (ownsSettingsButton && settingsButton !== managedSettings) {
        settingsButton?.remove();
      }
      settingsButton = managedSettings;
      ownsSettingsButton = false;
    } else if (!settingsButton?.isConnected) {
      settingsButton = makeButton("settings", "Codex Plus", openSettings);
      ownsSettingsButton = true;
    }
    if (ownsSettingsButton) {
      applyEntryPresentation(settingsButton, found.template);
      if (found.host.firstElementChild !== settingsButton) {
        found.host.prepend(settingsButton);
      }
    }
    if (windowRoleBadge && windowRoleBadge.parentElement !== found.host) {
      if (settingsButton?.parentElement === found.host) {
        settingsButton.after(windowRoleBadge);
      } else {
        found.host.prepend(windowRoleBadge);
      }
    } else if (windowRoleBadge &&
               settingsButton?.parentElement === found.host &&
               settingsButton.nextElementSibling !== windowRoleBadge) {
      settingsButton.after(windowRoleBadge);
    }
    if (!style.isConnected) {
      (document.head ?? document.documentElement).append(style);
    }
    footer = found.host;
    toolGroup = found.host;
    observe();
  }

  function mount() {
    queued = false;
    if (disposed) return;
    void checkIssueNavigation();
    const sidebarFooter = currentSidebarFooter();
    if (sidebarFooter) {
      mountSidebarFooter(sidebarFooter);
      return;
    }
    const legacyRails = [
      ...document.querySelectorAll('nav[data-app-navigation-rail="true"]'),
    ];
    if (legacyRails.length !== 1 ||
        document.querySelector('[data-sidebar-navigation-root="true"]')) {
      if (ownsSettingsButton) settingsButton?.remove();
      settingsButton = null;
      ownsSettingsButton = false;
      windowRoleBadge?.remove();
      footer = null;
      toolGroup = null;
      return;
    }
    const rail = legacyRails[0];
    const candidate = rail.lastElementChild?.firstElementChild;
    if (!candidate ||
        !candidate.classList.contains("flex-col") ||
        !candidate.querySelector('button[aria-haspopup="menu"]')) {
      return;
    }
    const projects = rail.querySelector(
      'button[data-sidebar-destination="builtin:projects"]'
    );
    if (!projects?.firstElementChild || !projects.querySelector("svg")) {
      return;
    }
    const footerButtons = [
      ...candidate.querySelectorAll('button[aria-haspopup="menu"]'),
    ];
    if (footerButtons.length !== 1) return;
    const footerTemplate = footerButtons[0];
    const avatar = footerTemplate.querySelector("img");
    const managedSettings = document.querySelector(
      '[data-smart-shadow-entry="settings"]'
    );
    if (managedSettings) {
      if (ownsSettingsButton && settingsButton !== managedSettings) {
        settingsButton?.remove();
      }
      settingsButton = managedSettings;
      ownsSettingsButton = false;
    } else if (!settingsButton?.isConnected) {
      settingsButton = makeButton(
        "settings",
        "Codex Plus",
        openSettings
      );
      ownsSettingsButton = true;
    }
    const size = avatar?.getBoundingClientRect().width || 24;
    const svg = ownsSettingsButton ? settingsButton.querySelector("svg") : null;
    if (svg && footerTemplate) {
      svg.setAttribute("data-no-autosize", "true");
      svg.setAttribute("width", String(size));
      svg.setAttribute("height", String(size));
      svg.style.width = `${size}px`;
      svg.style.height = `${size}px`;
      svg.setAttribute("stroke-width", "1.5");
    }
    if (ownsSettingsButton && footerTemplate) {
      applyPresentation(settingsButton, footerTemplate);
    }
    if (ownsSettingsButton && candidate.firstElementChild !== settingsButton) {
      candidate.prepend(settingsButton);
    }
    const buttonHost = projects?.parentElement ?? footerTemplate.parentElement;
    if (buttonHost && windowRoleBadge?.parentElement !== buttonHost) {
      const settingsHost = settingsButton?.parentElement === buttonHost
        ? settingsButton
        : null;
      if (settingsHost) settingsHost.after(windowRoleBadge);
      else buttonHost.append(windowRoleBadge);
    } else if (buttonHost && windowRoleBadge &&
               settingsButton?.parentElement === buttonHost &&
               settingsButton.nextElementSibling !== windowRoleBadge) {
      settingsButton.after(windowRoleBadge);
    }
    if (!style.isConnected) {
      (document.head ?? document.documentElement).append(style);
    }
    footer = candidate;
    toolGroup = buttonHost;
    observe();
  }

  function schedule() {
    if (queued || disposed) return;
    queued = true;
    retryPendingSupervisorLayout();
    queueMicrotask(mount);
  }

  function mainThreadMutation(record) {
    if (record.type === "attributes") {
      return record.target.hasAttribute(
        "data-above-composer-conversation-id"
      ) || record.target.hasAttribute(
        "data-response-update-thread"
      );
    }
    if (record.type !== "childList") return false;
    const selector =
      '[data-pip-anchor-host="codex-main-thread"],' +
      "[data-above-composer-conversation-id]," +
      "[data-response-update-thread]";
    return [...record.addedNodes, ...record.removedNodes].some(node =>
      node.nodeType === Node.ELEMENT_NODE &&
      (node.matches(selector) || node.querySelector(selector))
    );
  }

  function observe() {
    observer?.disconnect();
    observer = new MutationObserver(schedule);
    observer.observe(document.head ?? document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    if (footer && toolGroup) {
      observer.observe(footer, { childList: true, subtree: true });
      observer.observe(toolGroup, { childList: true });
      observer.observe(footer.parentElement, { childList: true });
      observer.observe(footer.parentElement?.parentElement ?? footer, {
        childList: true,
      });
    } else {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
    mainThreadObserver?.disconnect();
    mainThreadObserver = new MutationObserver(records => {
      if (records.some(mainThreadMutation)) schedule();
    });
    const mainRoot = document.querySelector("#root") ?? document.body;
    mainThreadObserver.observe(mainRoot, {
      attributes: true,
      attributeFilter: [
        "data-above-composer-conversation-id",
        "data-response-update-thread",
      ],
      childList: true,
      subtree: true,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    observer = null;
    mainThreadObserver?.disconnect();
    mainThreadObserver = null;
    if (ownsSettingsButton) settingsButton?.remove();
    settingsButton = null;
    ownsSettingsButton = false;
    newTaskClickListener && document.removeEventListener(
      "click",
      newTaskClickListener,
      true
    );
    newTaskClickListener = null;
    activityTaskClickListener && document.removeEventListener(
      "click",
      activityTaskClickListener,
      true
    );
    activityTaskClickListener = null;
    clearTimeout(newTaskSplitTimer);
    newTaskSplitTimer = null;
    newTaskSplit = null;
    issueNavigationTask = null;
    issueNavigationState = null;
    issueNavigationKey = null;
    issueNavigationGeneration += 1;
    clearOwnedWindowRoleBadges();
    localHomeDirectoryPromise = null;
    if (appServerMessageListener) {
      window.removeEventListener("message", appServerMessageListener);
      appServerMessageListener = null;
    }
    for (const pending of appServerPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Codex Plus 已卸载"));
    }
    appServerPending.clear();
    for (const claim of issueTargetByTabID.values()) {
      claim.dispose?.();
    }
    issueTargetByTabID.clear();
    rejectedIssueTabIDs.clear();
    globalThis.__codexPlusProjectOrder?.dispose?.();
    globalThis.__codexPlusSupervisorRelay?.dispose?.();
    removeDeprecatedHeartbeatLifecycle();
    style.remove();
    notice?.remove();
    clearTimeout(noticeTimer);
    notice = null;
    window.removeEventListener("popstate", schedule);
    window.removeEventListener("codex-plus-route", schedule);
    window.removeEventListener(
      "codex-plus-window-role",
      handleWindowRoleChange
    );
    if (windowRoleSectionListener) {
      document.removeEventListener("click", windowRoleSectionListener, true);
      windowRoleSectionListener = null;
    }
    sectionGuardObserver?.disconnect();
    sectionGuardObserver = null;
    clearTimeout(sectionGuardTimer);
    sectionGuardTimer = null;
    if (globalThis.__codexPlusSkill === api) {
      delete globalThis.__codexPlusSkill;
    }
  }

  function routeChanged() {
    const route =
      new URL(location.href).searchParams.get("initialRoute") ?? "/";
    if (route !== lastRoute) {
      lastRoute = route;
    }
    schedule();
  }

  function handleWindowRoleChange() {
    applyWindowRole();
    schedule();
  }

  const api = {
    version: VERSION,
    applyWindowRole() {
      applyWindowRole();
      return windowRoleStatus();
    },
    status() {
      const phase = !settingsButton ||
          (windowRole && !windowRoleBadge?.isConnected)
        ? "waiting-for-sidebar"
        : "ready";
      return {
        installed: true,
        version: VERSION,
        phase,
        entries: [settingsButton]
          .filter(button => button && visible(button))
          .map(button =>
            button.dataset.codexPlusEntry ??
            button.dataset.smartShadowEntry
          ),
        projectOrder:
          globalThis.__codexPlusProjectOrder?.status?.() ?? null,
        managedPage: typeof managedIdentity !== "undefined" && managedIdentity &&
          managedIdentityCurrent() ? managedIdentity : null,
        projectPersistence: globalThis.__codexPlusProjectPersistenceFactory?.diagnostics?.() ?? null,
        supervisorRelay:
          globalThis.__codexPlusSupervisorRelay?.status?.() ?? null,
        pinProjectBoard:
          globalThis.__codexPlusPinProjectBoard?.status?.() ?? null,
        newTaskSplit: {
          pending: Boolean(newTaskSplit),
          attempts: newTaskSplit?.attempts ?? 0,
          lastResult: newTaskSplit?.lastResult ??
            lastNewTaskSplit?.result ?? null,
          last: lastNewTaskSplit,
        },
        issueNavigation: issueNavigationTask
          ? {
            ...issueNavigationTask,
            tabLabel: issueTab(issueNavigationTask)?.getAttribute(
              "aria-label"
            ) ?? issueNavigationTask.tabLabel,
          }
          : issueNavigationState,
        windowRole: windowRoleStatus(),
      };
    },
    dispose,
  };
  globalThis.__codexPlusSkill = api;
  applyWindowRole(false);
  globalThis.__codexPlusWindowRoleProfile = profileForWindowRole;
  globalThis.__codexPlusRoleNavigationState = () => issueNavigationState;
  globalThis.__codexPlusRoleSectionStatus = () => ({
    sections: roleSections(windowRole?.roleId),
    guardGeneration: sectionGuardGeneration,
    restoreDepth: sectionRestoreDepth,
    status: windowRole ? windowRoleStatus() : {status: "invalid"},
    adapter: {
      nativeLayoutBridge: Boolean(globalThis.__codexPlusSidebarLayout),
      productionFallback: true,
      source: "codex-plus-skill/runtime/codex-plus.js",
    },
  });
  (document.head ?? document.documentElement).append(style);
  window.addEventListener("popstate", schedule);
  window.addEventListener("codex-plus-route", routeChanged);
  window.addEventListener(
    "codex-plus-window-role",
    handleWindowRoleChange
  );
  newTaskClickListener = handleNewTaskClick;
  document.addEventListener("click", newTaskClickListener, true);
  activityTaskClickListener = handleActivityTaskClick;
  document.addEventListener("click", activityTaskClickListener, true);
  observe();
  mount();
  return api.status();
})()
