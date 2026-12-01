;(() => {
  const VERSION = 3;
  const STORAGE_KEY = "smart-shadow.managed-codex-window.v1";
  const DEFAULTS = Object.freeze({
    alwaysVisible: true,
    showDate: true,
    use24Hour: true,
    commandTSplit: true,
    roleSort: true,
  });
  const old = globalThis.__smartShadowManagedWindow;
  old?.dispose?.();

  function normalize(value) {
    return {
      alwaysVisible: typeof value?.alwaysVisible === "boolean"
        ? value.alwaysVisible
        : DEFAULTS.alwaysVisible,
      showDate: typeof value?.showDate === "boolean"
        ? value.showDate
        : DEFAULTS.showDate,
      use24Hour: typeof value?.use24Hour === "boolean"
        ? value.use24Hour
        : DEFAULTS.use24Hour,
      commandTSplit: typeof value?.commandTSplit === "boolean"
        ? value.commandTSplit
        : DEFAULTS.commandTSplit,
      roleSort: typeof value?.roleSort === "boolean"
        ? value.roleSort
        : DEFAULTS.roleSort,
    };
  }

  let settings;
  let storageReadError = null;
  try {
    settings = normalize(JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "null"));
  } catch (error) {
    storageReadError = error;
    settings = { ...DEFAULTS };
  }

  let disposed = false;
  let queued = false;
  let observer = null;
  let mountTimer = null;
  let footer = null;
  let button = null;
  let panelHost = null;
  let panelRoot = null;
  let panelOpen = false;
  let persistenceState = "已保存";
  let persistenceError = "";
  let originalDateTimeFormat = null;
  let originalFormatterDescriptor = null;
  let formatterInstalled = false;
  let originalText = new WeakMap();
  let textNodes = new Set();
  let shortcutKeyListener = null;
  let panelKeyListener = null;
  let splitGuardTimers = new Set();
  let knownSideChatIds = new Set();
  let knownSideChatSelectedId = null;

  if (storageReadError) {
    persistenceState = "读取失败";
    persistenceError = storageReadError instanceof Error
      ? storageReadError.message
      : String(storageReadError) || "浏览器拒绝读取";
  }

  const style = document.createElement("style");
  style.dataset.smartShadowManagedWindow = "true";
  style.textContent = `
    :root[data-smart-shadow-time-visible="true"] time,
    :root[data-smart-shadow-time-visible="true"] .timestamp-divider,
    :root[data-smart-shadow-time-visible="true"] span.text-xs.text-tertiary[title],
    :root[data-smart-shadow-time-visible="true"] [class*="turn-action-controls"],
    :root[data-smart-shadow-time-visible="true"] [class*="turn-action-controls"] > * {
      opacity: 1 !important;
      visibility: visible !important;
      pointer-events: auto !important;
    }
    :root[data-smart-shadow-time-visible="true"] span:has(> span.text-xs.text-tertiary[title]) {
      opacity: 1 !important;
      visibility: visible !important;
    }
    :root[data-smart-shadow-time-visible="true"] .icon-disclosure {
      opacity: 1 !important;
      visibility: visible !important;
    }
  `;

  const panelStyle = document.createElement("style");
  panelStyle.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .panel {
      position: fixed;
      left: 16px;
      bottom: 62px;
      z-index: 2147483647;
      width: min(352px, calc(100vw - 32px));
      max-height: min(560px, 68vh);
      overflow: auto;
      display: none;
      color: var(--color-text-primary, CanvasText);
      background: color-mix(in srgb, var(--color-surface, Canvas) 92%, transparent);
      border: 1px solid color-mix(in srgb, var(--color-border-default, GrayText) 28%, transparent);
      border-radius: 16px;
      box-shadow: 0 18px 54px #0005;
      backdrop-filter: blur(20px) saturate(1.25);
      -webkit-backdrop-filter: blur(20px) saturate(1.25);
      padding: 15px;
      font: 13px/1.45 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
    }
    .panel.open { display: block; }
    .head { display: flex; align-items: flex-start; gap: 12px; }
    .title { flex: 1; min-width: 0; }
    h2 { margin: 0; font-size: 16px; line-height: 1.25; font-weight: 650; letter-spacing: -.01em; }
    .sub { margin-top: 3px; color: var(--color-text-secondary, GrayText); font-size: 12px; }
    .close {
      width: 32px; height: 32px; min-width: 32px; border: 0; border-radius: 9px;
      color: var(--color-text-secondary, GrayText); background: transparent;
      font: 20px/1 system-ui; cursor: pointer;
    }
    .close:hover { background: color-mix(in srgb, currentColor 9%, transparent); }
    .rows { display: grid; gap: 8px; margin-top: 14px; }
    .row {
      min-height: 54px; display: flex; align-items: center; gap: 14px;
      padding: 9px 10px; border-radius: 12px;
      background: color-mix(in srgb, var(--color-surface, Canvas) 72%, transparent);
      border: 1px solid color-mix(in srgb, var(--color-border-default, GrayText) 18%, transparent);
    }
    .copy { flex: 1; min-width: 0; }
    .label { font-weight: 560; }
    .hint { margin-top: 2px; color: var(--color-text-secondary, GrayText); font-size: 11.5px; }
    .switch {
      width: 44px; height: 26px; min-width: 44px; border: 0; border-radius: 999px;
      padding: 2px; cursor: pointer; position: relative;
      background: color-mix(in srgb, currentColor 18%, transparent);
      transition: background .16s ease;
    }
    .switch span {
      display: block; width: 22px; height: 22px; border-radius: 50%;
      background: Canvas; box-shadow: 0 1px 4px #0004;
      transform: translateX(0); transition: transform .16s ease;
    }
    .switch[aria-checked="true"] { background: AccentColor; }
    .switch[aria-checked="true"] span { transform: translateX(18px); }
    .foot {
      display: flex; align-items: center; justify-content: space-between;
      gap: 12px; margin-top: 13px; padding-top: 11px;
      border-top: 1px solid color-mix(in srgb, var(--color-border-default, GrayText) 18%, transparent);
      color: var(--color-text-secondary, GrayText); font-size: 11.5px;
    }
    .status { color: var(--color-text-secondary, GrayText); }
    .status.error { color: var(--color-danger, #d35b5b); }
    .brand {
      position: fixed; left: 16px; bottom: 62px; z-index: 2147483646;
      display: none;
    }
  `;

  function visible(element) {
    if (!element?.isConnected) return false;
    const rect = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0
      && computed.display !== "none"
      && computed.visibility !== "hidden";
  }

  function persist() {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(settings));
      persistenceState = "已保存";
      persistenceError = "";
    } catch (error) {
      persistenceState = "保存失败";
      persistenceError = error instanceof Error
        ? error.message
        : String(error) || "浏览器拒绝写入";
    }
    renderPanel();
  }

  function setSetting(key, value) {
    if (!(key in DEFAULTS) || typeof value !== "boolean") return;
    settings = { ...settings, [key]: value };
    persist();
    apply();
  }

  const MONTHS = Object.freeze({
    january: 0,
    february: 1,
    march: 2,
    april: 3,
    may: 4,
    june: 5,
    july: 6,
    august: 7,
    september: 8,
    october: 9,
    november: 10,
    december: 11,
  });

  function parseTimestamp(value) {
    if (value instanceof Date) {
      return Number.isFinite(value.getTime()) ? value : null;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date : null;
    }
    const text = String(value ?? "").trim();
    if (!text) return null;

    const direct = /^\d+$/.test(text) ? new Date(Number(text)) : new Date(text);
    if (Number.isFinite(direct.getTime())) return direct;

    const match = text.match(
      /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})\s+at\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?(?:\s+(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?)?\b/i
    );
    if (!match) return null;

    let hour = Number(match[4]);
    if (match[7]) {
      hour %= 12;
      if (match[7].toUpperCase() === "PM") hour += 12;
    }
    const minute = Number(match[5]);
    const second = Number(match[6] ?? 0);
    const month = MONTHS[match[1].toLowerCase()];
    if (month === undefined) return null;

    if (!match[8]) {
      const date = new Date(Number(match[3]), month, Number(match[2]), hour, minute, second);
      return Number.isFinite(date.getTime()) ? date : null;
    }

    const offset = (Number(match[9]) * 60 + Number(match[10] ?? 0))
      * (match[8] === "-" ? -1 : 1);
    const date = new Date(Date.UTC(
      Number(match[3]),
      month,
      Number(match[2]),
      hour,
      minute - offset,
      second
    ));
    return Number.isFinite(date.getTime()) ? date : null;
  }

  function formatTimestamp(value) {
    const date = parseTimestamp(value);
    if (!date) return null;
    const locale = navigator.language || document.documentElement.lang || undefined;
    const options = settings.showDate
      ? { dateStyle: "medium", timeStyle: "short" }
      : { hour: "2-digit", minute: "2-digit" };
    options.hourCycle = settings.use24Hour ? "h23" : "h12";
    options.hour12 = !settings.use24Hour;
    return new Intl.DateTimeFormat(locale, options).format(date);
  }

  function refreshTimeLabels() {
    const nodes = document.querySelectorAll(
      "time[datetime], span.text-xs.text-tertiary[title], [data-smart-shadow-sent-at]"
    );
    for (const node of nodes) {
      if (!(node instanceof HTMLElement)) continue;
      const value = node.tagName === "TIME"
        ? node.getAttribute("datetime")
        : node.getAttribute("data-smart-shadow-sent-at") ?? node.getAttribute("title");
      const formatted = formatTimestamp(value);
      if (!formatted) continue;
      if (!originalText.has(node)) {
        originalText.set(node, node.textContent ?? "");
        textNodes.add(node);
      }
      if (node.textContent !== formatted) node.textContent = formatted;
    }
  }

  function installFormatter() {
    if (disposed) return;
    if (!settings.use24Hour) {
      if (formatterInstalled && globalThis.Intl && originalFormatterDescriptor) {
        Object.defineProperty(globalThis.Intl, "DateTimeFormat", originalFormatterDescriptor);
        formatterInstalled = false;
      }
      return;
    }
    if (formatterInstalled) return;
    if (!globalThis.Intl?.DateTimeFormat) return;
    if (!originalDateTimeFormat) {
      originalFormatterDescriptor = Object.getOwnPropertyDescriptor(
        globalThis.Intl,
        "DateTimeFormat"
      ) ?? null;
      originalDateTimeFormat = globalThis.Intl.DateTimeFormat;
    }
    const Native = originalDateTimeFormat;
    const ProxyFormatter = new Proxy(Native, {
      construct(target, args, newTarget) {
        const [locales, options, ...rest] = args;
        const next = configuredOptions(options);
        return Reflect.construct(target, [locales, next, ...rest], newTarget === ProxyFormatter ? target : newTarget);
      },
      apply(target, thisArg, args) {
        const [locales, options, ...rest] = args;
        const next = configuredOptions(options);
        return Reflect.apply(target, thisArg, [locales, next, ...rest]);
      },
    });
    Object.defineProperty(globalThis.Intl, "DateTimeFormat", {
      configurable: true,
      writable: true,
      value: ProxyFormatter,
    });
    formatterInstalled = true;
  }

  function configuredOptions(options) {
    if (!options || typeof options !== "object") return options;
    if (!("hour" in options) && !("timeStyle" in options)) return options;
    return { ...options, hourCycle: "h23", hour12: false };
  }

  function apply() {
    queued = false;
    if (disposed) return;
    document.documentElement?.setAttribute(
      "data-smart-shadow-time-visible",
      settings.alwaysVisible ? "true" : "false"
    );
    installFormatter();
    refreshTimeLabels();
    applyRoleSort();
  }

  function schedule() {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(apply);
  }

  function escapeHTML(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  const ROLE_SORT_BOUNDARY = "(?:$|[\\s｜|：:·/（(【\\[—-])";
  const MANAGER_ROLE = new RegExp(`^\\s*主管${ROLE_SORT_BOUNDARY}`, "u");
  const LEADER_ROLE = new RegExp(`^\\s*(?:总监|主任|经理)${ROLE_SORT_BOUNDARY}`, "u");
  const SPECIALIST_ROLE = new RegExp(`^\\s*(?:专员|干事)${ROLE_SORT_BOUNDARY}`, "u");

  function roleRank(title) {
    if (MANAGER_ROLE.test(title)) return 0;
    if (LEADER_ROLE.test(title)) return 1;
    if (SPECIALIST_ROLE.test(title)) return 2;
    return 3;
  }

  function restoreRoleOrder(row) {
    if (row.dataset.smartShadowOriginalOrder === undefined) return;
    row.style.order = row.dataset.smartShadowOriginalOrder;
    delete row.dataset.smartShadowOriginalOrder;
    delete row.dataset.smartShadowRole;
  }

  function applyRoleSort() {
    const lists = document.querySelectorAll('div[role="list"][aria-label^="Chats in "]');
    for (const list of lists) {
      const rows = [...list.children].map((row, index) => {
        const button = row.querySelector?.('button[aria-label]');
        const title = button?.getAttribute("aria-label")?.trim() ?? "";
        return { row, index, title, rank: roleRank(title) };
      });
      if (!settings.roleSort) {
        for (const { row } of rows) restoreRoleOrder(row);
        continue;
      }
      const ordered = [...rows].sort((left, right) =>
        left.rank - right.rank || left.index - right.index
      );
      for (const [position, { row, rank }] of ordered.entries()) {
        if (row.dataset.smartShadowOriginalOrder === undefined) {
          row.dataset.smartShadowOriginalOrder = row.style.order;
        }
        row.dataset.smartShadowRole = String(rank);
        row.style.order = String(position);
      }
    }
  }

  function sideChatTabs() {
    return [...document.querySelectorAll('[role="tab"][aria-label^="Side chat"]')]
      .filter(visible);
  }

  function tabIdentity(tab) {
    return tab.getAttribute("aria-controls")
      ?? tab.id
      ?? tab.getAttribute("aria-label")
      ?? "";
  }

  function rememberSideChatTabs() {
    const tabs = sideChatTabs();
    knownSideChatIds = new Set(tabs.map(tabIdentity));
    const selected = tabs.find(
      tab => tab.getAttribute("aria-selected") === "true"
    );
    knownSideChatSelectedId = selected ? tabIdentity(selected) : null;
  }

  function closeSideChatTab(tab) {
    const close = tab.parentElement?.querySelector(
      'button[aria-label^="Close "][aria-label$=" tab"]'
    );
    close?.click();
  }

  function clearSplitGuardTimers() {
    for (const timer of splitGuardTimers) clearTimeout(timer);
    splitGuardTimers.clear();
  }

  function reconcileSplitShortcut(originalIds, target) {
    if (disposed || !settings.commandTSplit) return;
    let removed = false;
    for (const tab of sideChatTabs()) {
      if (!originalIds.has(tabIdentity(tab))) {
        closeSideChatTab(tab);
        removed = true;
      }
    }
    if (removed && target?.isConnected) target.click();
  }

  function scheduleSplitReconciliation(originalIds, target) {
    clearSplitGuardTimers();
    for (const delay of [0, 60, 160, 320, 640, 760]) {
      const timer = setTimeout(() => {
        splitGuardTimers.delete(timer);
        if (delay === 760) rememberSideChatTabs();
        else reconcileSplitShortcut(originalIds, target);
      }, delay);
      splitGuardTimers.add(timer);
    }
  }

  function handleShortcut(event) {
    if (disposed || !settings.commandTSplit) return;
    if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (String(event.key).toLowerCase() !== "t" && event.code !== "KeyT") return;

    const tabs = sideChatTabs();
    const existing = tabs.filter(tab => knownSideChatIds.has(tabIdentity(tab)));
    if (existing.length === 0) {
      if (event.repeat) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    const selected = existing.find(tab => tab.getAttribute("aria-selected") === "true");
    const target = selected
      ?? existing.find(tab => tabIdentity(tab) === knownSideChatSelectedId)
      ?? existing.at(-1);
    const originalIds = new Set(knownSideChatIds);
    target?.click();
    scheduleSplitReconciliation(originalIds, target);
  }

  function ensurePanel() {
    if (panelHost) return;
    panelHost = document.createElement("div");
    panelHost.id = "smart-shadow-managed-window-panel";
    panelHost.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647";
    panelRoot = panelHost.attachShadow({ mode: "open" });
    panelRoot.append(panelStyle);
    const panel = document.createElement("section");
    panel.className = "panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Smart Shadow 设置");
    panelRoot.append(panel);
    (document.body ?? document.documentElement).append(panelHost);
    panelHost.addEventListener("pointerdown", event => {
      if (!event.composedPath().includes(panel)) closePanel();
    });
    panel.addEventListener("click", event => {
      const target = event.target.closest?.("[data-setting]");
      if (target) {
        const key = target.getAttribute("data-setting");
        setSetting(key, !settings[key]);
      }
      if (event.target.closest?.("[data-close]")) closePanel();
    });
    panelKeyListener = event => {
      if (event.key === "Escape" && panelOpen) {
        event.stopPropagation();
        closePanel();
      }
    };
    document.addEventListener("keydown", panelKeyListener, true);
  }

  function row(key, label, hint) {
    const checked = settings[key] === true;
    return `<div class="row"><div class="copy"><div class="label">${label}</div><div class="hint">${hint}</div></div><button class="switch" role="switch" aria-checked="${checked}" aria-label="${label}" data-setting="${key}"><span></span></button></div>`;
  }

  function renderPanel() {
    ensurePanel();
    const panel = panelRoot.querySelector(".panel");
    if (!panel) return;
    panel.classList.toggle("open", panelOpen);
    panelHost.style.pointerEvents = panelOpen ? "auto" : "none";
    panel.innerHTML = `
      <div class="head">
        <div class="title">
          <h2>设置</h2>
          <div class="sub">Smart Shadow · 当前 Codex 页面</div>
        </div>
        <button class="close" type="button" aria-label="关闭设置" data-close>×</button>
      </div>
      <div class="rows">
        ${row("alwaysVisible", "常显时间", "不依赖悬停显示时间和回合操作")}
        ${row("showDate", "日期+时间", "消息时间同时显示本机日期和具体时间")}
        ${row("use24Hour", "24 小时制", "统一显示为 24 小时格式")}
        ${row("commandTSplit", "Command+T 分屏", "已有 Side chat 时聚焦原分屏，不重复叠加")}
        ${row("roleSort", "主管优先排序", "同一项目中主管任务排在专员任务前")}
      </div>
      <div class="foot">
        <span class="status ${persistenceState === "已保存" ? "" : "error"}">${escapeHTML(
          persistenceState === "已保存" ? persistenceState : `${persistenceState}：${persistenceError}`
        )}</span>
        <span>当前 Codex</span>
      </div>
    `;
  }

  function openPanel() {
    panelOpen = true;
    ensurePanel();
    renderPanel();
  }

  function closePanel() {
    panelOpen = false;
    if (panelRoot) {
      panelRoot.querySelector(".panel")?.classList.remove("open");
    }
    if (panelHost) panelHost.style.pointerEvents = "none";
  }

  function icon() {
    return `<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="10" cy="10" r="9.25"/><path d="M6.2 10h7.6M10 6.2v7.6"/></svg>`;
  }

  function nativeFooter() {
    const rails = [...document.querySelectorAll('nav[data-app-navigation-rail="true"]')];
    if (rails.length !== 1) return null;
    const candidate = rails[0].lastElementChild?.firstElementChild;
    if (!candidate || !candidate.classList.contains("flex-col")) return null;
    const template = candidate.querySelector('button[aria-haspopup="menu"]');
    return template ? { footer: candidate, template } : null;
  }

  function mountButton() {
    if (disposed) return;
    const found = nativeFooter();
    if (!found) {
      if (button) button.remove();
      button = null;
      footer = null;
      return;
    }
    if (footer !== found.footer) footer = found.footer;
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.dataset.smartShadowEntry = "settings";
      button.dataset.smartShadowOffice = "managed-codex";
      button.title = "Smart Shadow 设置";
      button.setAttribute("aria-label", "Smart Shadow 设置");
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        panelOpen ? closePanel() : openPanel();
      });
    }
    const template = found.template;
    button.className = template.className.replace(/\btouch-none\b/g, "").trim();
    for (const name of ["data-color", "data-variant", "data-squircle", "data-uniform", "data-size", "data-icon-size"]) {
      const value = template.getAttribute(name);
      if (value === null) button.removeAttribute(name);
      else button.setAttribute(name, value);
    }
    if (!button.querySelector("svg") || button.dataset.smartShadowIconVersion !== String(VERSION)) {
      button.innerHTML = `<span>${icon()}</span>`;
      button.dataset.smartShadowIconVersion = String(VERSION);
    }
    const inner = button.firstElementChild;
    if (inner) inner.className = template.firstElementChild?.className ?? "";
    const avatar = template.querySelector("img");
    const svg = button.querySelector("svg");
    const size = avatar?.getBoundingClientRect().width || 24;
    if (svg) {
      svg.setAttribute("data-no-autosize", "true");
      svg.setAttribute("width", String(size));
      svg.setAttribute("height", String(size));
      svg.style.width = `${size}px`;
      svg.style.height = `${size}px`;
      svg.setAttribute("stroke-width", "1.5");
      svg.setAttribute("class", template.querySelector("svg")?.getAttribute("class") ?? "");
    }
    if (found.footer.firstElementChild !== button) found.footer.prepend(button);
    ensurePanel();
  }

  const api = {
    version: VERSION,
    get settings() { return { ...settings }; },
    status() {
      return {
        installed: true,
        version: VERSION,
        panelOpen,
        settings: { ...settings },
        persistence: persistenceState,
        persistenceError,
        entryVisible: visible(button),
      };
    },
    open: openPanel,
    close: closePanel,
    dispose() {
      if (disposed) return;
      disposed = true;
      observer?.disconnect();
      observer = null;
      shortcutKeyListener && document.removeEventListener("keydown", shortcutKeyListener, true);
      shortcutKeyListener = null;
      panelKeyListener && document.removeEventListener("keydown", panelKeyListener, true);
      panelKeyListener = null;
      clearSplitGuardTimers();
      if (mountTimer !== null) clearTimeout(mountTimer);
      mountTimer = null;
      button?.remove();
      button = null;
      panelHost?.remove();
      panelHost = null;
      panelRoot = null;
      for (const node of textNodes) {
        if (originalText.has(node)) node.textContent = originalText.get(node);
      }
      textNodes.clear();
      originalText = new WeakMap();
      style.remove();
      document.documentElement?.removeAttribute("data-smart-shadow-time-visible");
      if (originalFormatterDescriptor && globalThis.Intl) {
        Object.defineProperty(globalThis.Intl, "DateTimeFormat", originalFormatterDescriptor);
      }
      if (globalThis.__smartShadowManagedWindow === api) {
        delete globalThis.__smartShadowManagedWindow;
      }
    },
  };
  globalThis.__smartShadowManagedWindow = api;
  (document.head ?? document.documentElement).append(style);
  shortcutKeyListener = handleShortcut;
  document.addEventListener("keydown", shortcutKeyListener, true);
  observer = new MutationObserver(() => {
    if (mountTimer !== null) return;
    mountTimer = setTimeout(() => {
      mountTimer = null;
      mountButton();
      schedule();
      if (splitGuardTimers.size === 0) rememberSideChatTabs();
    }, 40);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["datetime", "title"],
  });
  apply();
  mountButton();
  rememberSideChatTabs();
  if (!button) {
    mountTimer = setTimeout(() => {
      mountTimer = null;
      mountButton();
    }, 200);
  }
  return api.status();
})()
