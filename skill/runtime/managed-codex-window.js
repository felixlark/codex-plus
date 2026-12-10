;(() => {
  const VERSION = 5;
  const STORAGE_KEY = "smart-shadow.managed-codex-window.v1";
  const TIME_DISPLAY_VALUES = new Set([
    "hover",
    "time24",
    "datetime24",
    "time12",
    "datetime12",
  ]);
  const TIME_DISPLAY_OPTIONS = Object.freeze([
    { value: "hover", label: "跟随悬停" },
    { value: "time24", label: "时间（24 小时）" },
    { value: "datetime24", label: "日期 + 时间（24 小时）" },
    { value: "time12", label: "时间（12 小时）" },
    { value: "datetime12", label: "日期 + 时间（12 小时）" },
  ]);
  const DEFAULTS = Object.freeze({
    timeDisplay: "datetime24",
    commandTSplit: true,
    roleSort: true,
  });
  const old = globalThis.__smartShadowManagedWindow;
  old?.dispose?.();

  function legacyTimeDisplay(value) {
    const alwaysVisible = typeof value?.alwaysVisible === "boolean"
      ? value.alwaysVisible
      : true;
    if (!alwaysVisible) return "hover";
    const showDate = typeof value?.showDate === "boolean"
      ? value.showDate
      : true;
    const use24Hour = typeof value?.use24Hour === "boolean"
      ? value.use24Hour
      : true;
    return `${showDate ? "datetime" : "time"}${use24Hour ? "24" : "12"}`;
  }

  function hasLegacyTimeDisplay(value) {
    return Boolean(
      value
      && typeof value === "object"
      && (
        "alwaysVisible" in value
        || "showDate" in value
        || "use24Hour" in value
      )
    );
  }

  function normalize(value) {
    const timeDisplay = TIME_DISPLAY_VALUES.has(value?.timeDisplay)
      ? value.timeDisplay
      : hasLegacyTimeDisplay(value)
        ? legacyTimeDisplay(value)
        : DEFAULTS.timeDisplay;
    return {
      timeDisplay,
      commandTSplit: typeof value?.commandTSplit === "boolean"
        ? value.commandTSplit
        : DEFAULTS.commandTSplit,
      roleSort: typeof value?.roleSort === "boolean"
        ? value.roleSort
        : DEFAULTS.roleSort,
    };
  }

  function timeDisplayVisible() {
    return settings.timeDisplay !== "hover";
  }

  function timeDisplayFormat() {
    const mode = settings.timeDisplay;
    return {
      showDate: mode === "datetime24" || mode === "datetime12",
      hourCycle: mode === "time12" || mode === "datetime12" ? "h12" : "h23",
    };
  }

  let settings;
  let storageReadError = null;
  let migrateStoredSettings = false;
  try {
    const stored = JSON.parse(
      globalThis.localStorage?.getItem(STORAGE_KEY) ?? "null"
    );
    settings = normalize(stored);
    migrateStoredSettings = Boolean(
      stored
      && typeof stored === "object"
      && (
        hasLegacyTimeDisplay(stored)
        || !TIME_DISPLAY_VALUES.has(stored.timeDisplay)
      )
    );
  } catch (error) {
    storageReadError = error;
    settings = { ...DEFAULTS };
  }

  let disposed = false;
  let queued = false;
  let observer = null;
  let mountTimer = null;
  let applyTimer = null;
  let footer = null;
  let button = null;
  let panelHost = null;
  let panelRoot = null;
  let panelOpen = false;
  let persistenceState = "已保存";
  let persistenceError = "";
  let hookState = {
    enabled: null,
    mode: null,
    phase: "unknown",
    error: "",
    busy: false,
  };
  let hookRequestSequence = 0;
  let appServerRequestSequence = 0;
  let localHomeDirectoryPromise = null;
  const appServerPending = new Map();
  let appServerMessageListener = null;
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
  let timelineScheduled = false;
  let timelineFrame = null;
  let timelineItemsFrame = null;
  let timelineThreadId = "";
  let timelineTranscript = null;
  let timelineOverlay = null;
  let timelineResizeObserver = null;
  let timelineScrollListener = null;
  let timelineResizeListener = null;
  let timelineRetryListener = null;
  const timelineTurnItems = new Map();
  const timelineTurnRequests = new Map();
  const timelineTurnSignatures = new Map();
  const timelineTurnFailures = new Set();
  const timelineTurnCompletionRefreshes = new Set();
  let timelineActiveRequests = 0;
  let timelineState = {
    threadId: "",
    phase: "idle",
    indexedTurns: 0,
    itemTimes: 0,
    overlayVisible: false,
    error: "",
  };

  if (storageReadError) {
    persistenceState = "读取失败";
    persistenceError = storageReadError instanceof Error
      ? storageReadError.message
      : String(storageReadError) || "浏览器拒绝读取";
  }

  if (migrateStoredSettings) writeSettings();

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
    .smart-shadow-item-time {
      display: flex;
      justify-content: flex-end;
      margin-top: 2px;
      color: var(--color-text-tertiary, GrayText);
      font-size: 11px;
      line-height: 1.35;
      user-select: none;
    }
    .smart-shadow-item-time[data-role="assistant"] {
      justify-content: flex-start;
    }
    .smart-shadow-turn-time {
      position: fixed;
      z-index: 2147483000;
      display: none;
      align-items: center;
      gap: 5px;
      max-width: min(460px, calc(100vw - 32px));
      padding: 3px 9px;
      border: 1px solid color-mix(in srgb, var(--color-border-default, GrayText) 26%, transparent);
      border-radius: 999px;
      color: var(--color-text-secondary, GrayText);
      background: color-mix(in srgb, var(--color-surface, Canvas) 90%, transparent);
      box-shadow: 0 4px 18px #0002;
      backdrop-filter: blur(10px) saturate(1.15);
      -webkit-backdrop-filter: blur(10px) saturate(1.15);
      font-size: 11px;
      line-height: 1.35;
      white-space: nowrap;
      pointer-events: none;
    }
    .smart-shadow-turn-time[data-visible="true"] {
      display: flex;
    }
    .smart-shadow-turn-time .label {
      font-weight: 600;
      color: var(--color-text-primary, CanvasText);
    }
    :root[data-smart-shadow-time-visible="false"] .smart-shadow-item-time,
    :root[data-smart-shadow-time-visible="false"] .smart-shadow-turn-time {
      display: none !important;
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
    .select-row { flex-direction: column; align-items: stretch; gap: 7px; }
    .time-display {
      width: 100%; min-width: 0; padding: 7px 9px;
      border: 1px solid color-mix(in srgb, var(--color-border-default, GrayText) 30%, transparent);
      border-radius: 8px; color: inherit;
      background: color-mix(in srgb, var(--color-surface, Canvas) 82%, transparent);
      font: inherit; cursor: pointer;
    }
    .time-display:focus-visible {
      outline: 2px solid AccentColor; outline-offset: 2px;
    }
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
    .switch:disabled { opacity: .45; cursor: default; }
    .hook {
      display: grid; gap: 6px; margin-top: 2px; padding-top: 9px;
      border-top: 1px solid color-mix(in srgb, var(--color-border-default, GrayText) 18%, transparent);
    }
    .hook-status {
      min-height: 22px; display: flex; align-items: center; justify-content: space-between;
      gap: 10px; padding: 0 10px; color: var(--color-text-secondary, GrayText);
      font-size: 11.5px;
    }
    .hook-status.error { color: var(--color-danger, #d35b5b); }
    .link {
      border: 0; border-radius: 6px; padding: 2px 5px; background: transparent;
      color: AccentColor; font: inherit; cursor: pointer;
    }
    .link:hover { background: color-mix(in srgb, currentColor 9%, transparent); }
    .link:disabled { opacity: .45; cursor: default; }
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

  function writeSettings() {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(settings));
      persistenceState = "已保存";
      persistenceError = "";
      return true;
    } catch (error) {
      persistenceState = "保存失败";
      persistenceError = error instanceof Error
        ? error.message
        : String(error) || "浏览器拒绝写入";
      return false;
    }
  }

  function renderPersistenceStatus() {
    const status = panelRoot?.querySelector(".foot .status");
    if (!status) return;
    status.textContent = persistenceState === "已保存"
      ? persistenceState
      : `${persistenceState}：${persistenceError}`;
    status.classList.toggle("error", persistenceState !== "已保存");
  }

  function persist(rerender = true) {
    writeSettings();
    if (rerender) renderPanel();
    else renderPersistenceStatus();
  }

  function setSetting(key, value) {
    if (typeof DEFAULTS[key] !== "boolean" || typeof value !== "boolean") {
      return;
    }
    settings = { ...settings, [key]: value };
    persist();
    apply();
  }

  function setTimeDisplay(value) {
    if (!TIME_DISPLAY_VALUES.has(value) || value === settings.timeDisplay) {
      return;
    }
    settings = { ...settings, timeDisplay: value };
    persist(false);
    apply();
  }

  function isMissingFile(error) {
    const message = error instanceof Error
      ? error.message
      : String(error ?? "");
    return /No such file or directory|os error 2|not found/iu.test(message);
  }

  function localHomeDirectory() {
    if (localHomeDirectoryPromise) return localHomeDirectoryPromise;
    localHomeDirectoryPromise = appServerRequest("config/read", {
      includeLayers: true,
    }).then(result => {
      const userLayer = result?.layers?.find(layer =>
        layer?.name?.type === "user"
        && typeof layer.name.file === "string"
      );
      const match = /^(\/(?:Users|home)\/[^/]+)\/\.codex\/config\.toml$/u.exec(
        userLayer?.name?.file ?? ""
      );
      return match ? match[1] : null;
    }).catch(error => {
      localHomeDirectoryPromise = null;
      throw error;
    });
    return localHomeDirectoryPromise;
  }

  async function hookDisabledPath() {
    const home = await localHomeDirectory();
    return home
      ? `${home}/Library/Application Support/codex-turn-close-hook/disabled`
      : null;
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
    const id = `codex-plus-${method.replaceAll("/", "-")}-${Date.now()}-${++appServerRequestSequence}`;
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

  async function readHookEnabled() {
    const path = await hookDisabledPath();
    if (!path) throw new Error("无法确定本机用户目录");
    try {
      await appServerRequest("fs/readFile", {path});
      return false;
    } catch (error) {
      if (isMissingFile(error)) return true;
      throw error;
    }
  }

  async function writeHookEnabled(enabled) {
    const path = await hookDisabledPath();
    if (!path) throw new Error("无法确定本机用户目录");
    if (enabled) {
      try {
        await appServerRequest("fs/remove", {path});
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
      return;
    }
    await appServerRequest("fs/writeFile", {
      path,
      dataBase64: btoa(new Date().toISOString()),
    });
  }

  function hostBridge() {
    if (typeof globalThis.electronBridge?.sendMessageFromView !== "function") {
      return null;
    }
    return {
      hookStatus: async () => ({
        enabled: await readHookEnabled(),
        mode: "closeout",
      }),
      setHookEnabled: async enabled => {
        await writeHookEnabled(enabled);
        return {enabled, mode: "closeout"};
      },
    };
  }

  function hookStatusText() {
    if (hookState.phase === "loading") return "正在读取…";
    if (hookState.phase === "saving") {
      if (hookState.enabled === true) return "正在关闭…";
      return "正在开启…";
    }
    if (hookState.phase === "unavailable") return "Codex 页面接口不可用";
    if (hookState.phase === "error") {
      return hookState.error || "读取或切换失败";
    }
    if (hookState.phase === "ready") {
      return hookState.enabled ? "已开启" : "已关闭";
    }
    return "未读取";
  }

  function hookSwitchDisabled() {
    return hookState.busy
      || hookState.phase === "loading"
      || hookState.phase === "saving"
      || hookState.phase === "unavailable"
      || hookState.enabled === null;
  }

  function hookErrorMessage(error, fallback) {
    const message = error instanceof Error
      ? error.message
      : String(error ?? "");
    return message.trim() ? `${fallback}：${message.trim()}` : fallback;
  }

  async function withTimeout(promise, milliseconds, message) {
    let timer = null;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), milliseconds);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async function refreshHookStatus() {
    if (hookState.busy) return;
    const sequence = ++hookRequestSequence;
    const bridge = hostBridge();
    if (!bridge) {
      hookState = {
        ...hookState,
        enabled: null,
        mode: null,
        phase: "unavailable",
        error: "",
        busy: false,
      };
      renderPanel();
      return;
    }
    hookState = { ...hookState, phase: "loading", error: "", busy: false };
    renderPanel();
    try {
      const value = await withTimeout(
        bridge.hookStatus(),
        8_000,
        "读取收尾检查状态超时"
      );
      if (sequence !== hookRequestSequence) return;
      if (!value || typeof value.enabled !== "boolean") {
        hookState = {
          ...hookState,
          enabled: null,
          mode: null,
          phase: "error",
          error: "宿主返回的收尾检查状态无效",
          busy: false,
        };
      } else {
        hookState = {
          ...hookState,
          enabled: value.enabled,
          mode: typeof value.mode === "string" ? value.mode : null,
          phase: "ready",
          error: "",
          busy: false,
        };
      }
    } catch (error) {
      if (sequence !== hookRequestSequence) return;
      hookState = {
        ...hookState,
        enabled: null,
        mode: null,
        phase: "error",
        error: hookErrorMessage(error, "读取收尾检查状态失败"),
        busy: false,
      };
    }
    renderPanel();
  }

  async function setHookEnabled(enabled) {
    if (hookState.busy || typeof enabled !== "boolean") return;
    const bridge = hostBridge();
    if (!bridge) {
      hookState = {
        ...hookState,
        enabled: null,
        mode: null,
        phase: "unavailable",
        error: "",
        busy: false,
      };
      renderPanel();
      return;
    }
    const sequence = ++hookRequestSequence;
    hookState = { ...hookState, phase: "saving", error: "", busy: true };
    renderPanel();
    try {
      const written = await withTimeout(
        bridge.setHookEnabled(enabled),
        8_000,
        "切换收尾检查超时"
      );
      if (sequence !== hookRequestSequence) return;
      if (!written || typeof written.enabled !== "boolean") {
        throw new Error("宿主返回的写入结果无效");
      }
      const actual = await withTimeout(
        bridge.hookStatus(),
        8_000,
        "切换后读取收尾检查状态超时"
      );
      if (sequence !== hookRequestSequence) return;
      if (!actual || typeof actual.enabled !== "boolean") {
        throw new Error("切换后读回的状态无效");
      }
      if (actual.enabled !== enabled) {
        hookState = {
          ...hookState,
          enabled: actual.enabled,
          mode: typeof actual.mode === "string" ? actual.mode : null,
          phase: "error",
          error: `写入后读回不一致：期望${enabled ? "开启" : "关闭"}，实际${actual.enabled ? "开启" : "关闭"}`,
          busy: false,
        };
        renderPanel();
        return;
      }
      hookState = {
        ...hookState,
        enabled: actual.enabled,
        mode: typeof actual.mode === "string" ? actual.mode : null,
        phase: "ready",
        error: "",
        busy: false,
      };
    } catch (error) {
      if (sequence !== hookRequestSequence) return;
      let actual = null;
      try {
        actual = await withTimeout(
          bridge.hookStatus(),
          8_000,
          "切换后读取收尾检查状态超时"
        );
      } catch {}
      if (sequence !== hookRequestSequence) return;
      hookState = {
        ...hookState,
        enabled: actual && typeof actual.enabled === "boolean"
          ? actual.enabled
          : null,
        mode: actual && typeof actual.mode === "string" ? actual.mode : null,
        phase: "error",
        error: hookErrorMessage(error, "切换收尾检查失败"),
        busy: false,
      };
    }
    renderPanel();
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
    const format = timeDisplayFormat();
    const options = format.showDate
      ? { dateStyle: "medium", timeStyle: "short" }
      : {
        hour: format.hourCycle === "h12" ? "numeric" : "2-digit",
        minute: "2-digit",
      };
    options.hourCycle = format.hourCycle;
    options.hour12 = format.hourCycle === "h12";
    return new Intl.DateTimeFormat(locale, options).format(date);
  }

  function refreshTimeLabels() {
    if (!timeDisplayVisible()) {
      for (const node of textNodes) {
        if (originalText.has(node)) node.textContent = originalText.get(node);
      }
      textNodes.clear();
      originalText = new WeakMap();
      return;
    }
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

  function timeThreadID(value) {
    const match =
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu
        .exec(typeof value === "string" ? value.trim() : "");
    return match?.[1].toLowerCase() ?? "";
  }

  function transcriptForTimeline() {
    const candidates = [...document.querySelectorAll(
      ".thread-scroll-container"
    )].filter(element =>
      visible(element)
      && element.closest(
        '[data-app-shell-focus-area="right-panel"]'
      ) === null
    );
    if (!candidates.length) return null;
    const main = candidates.filter(element =>
      element.closest('[data-app-shell-focus-area="main"]')
    );
    const pool = main.length ? main : candidates;
    return pool.sort((left, right) =>
      right.clientWidth * right.clientHeight
      - left.clientWidth * left.clientHeight
    )[0] ?? null;
  }

  function currentTimelineThreadID(transcript) {
    if (!transcript) return "";
    const responseThread = transcript.querySelector(
      "[data-response-update-thread]"
    )?.getAttribute("data-response-update-thread");
    const responseID = timeThreadID(responseThread);
    if (responseID) return responseID;

    const host = transcript.closest("[data-app-shell-focus-area]")
      ? transcript.closest("[data-app-shell-focus-area]")
      : transcript;
    const marker = host.querySelector(
      "[data-above-composer-conversation-id]"
    )?.getAttribute("data-above-composer-conversation-id");
    return timeThreadID(marker);
  }

  function timelineTurns(transcript) {
    return transcript
      ? [...transcript.querySelectorAll("[data-content-search-turn-key]")]
      : [];
  }

  function turnID(turn) {
    return timeThreadID(
      turn?.getAttribute("data-content-search-turn-key")
    );
  }

  function timelineTurnRect(turn) {
    if (!turn) return null;
    const range = document.createRange();
    range.selectNodeContents(turn);
    const rect = range.getBoundingClientRect();
    if (rect.width || rect.height) return rect;
    return turn.getBoundingClientRect();
  }

  function nativeTimeNodes(root, includeHidden = false) {
    if (!root) return [];
    return [...root.querySelectorAll(
      "time[datetime], span.text-xs.text-tertiary[title], [data-smart-shadow-sent-at]"
    )].filter(node =>
      !(node instanceof HTMLElement)
      || (
        !node.closest("[data-smart-shadow-item-time]")
        && (includeHidden || visible(node))
      )
    );
  }

  function timeValueForNode(node) {
    if (!(node instanceof HTMLElement)) return null;
    return node.tagName === "TIME"
      ? node.getAttribute("datetime")
      : node.getAttribute("data-smart-shadow-sent-at")
        ?? node.getAttribute("title");
  }

  function turnTimestamp(turn) {
    let earliest = null;
    for (const node of nativeTimeNodes(turn, true)) {
      const date = parseTimestamp(timeValueForNode(node));
      if (date && (!earliest || date.getTime() < earliest.getTime())) {
        earliest = date;
      }
    }
    return earliest;
  }

  function exactTimeTitle(value, label) {
    const date = parseTimestamp(value);
    if (!date) return label;
    const locale =
      navigator.language || document.documentElement.lang || undefined;
    return `${label} · ${new Intl.DateTimeFormat(locale, {
      dateStyle: "full",
      timeStyle: "medium",
    }).format(date)}`;
  }

  function ensureTimelineOverlay() {
    if (timelineOverlay?.isConnected) return timelineOverlay;
    timelineOverlay = document.createElement("div");
    timelineOverlay.id = "smart-shadow-turn-time";
    timelineOverlay.className = "smart-shadow-turn-time";
    timelineOverlay.setAttribute("role", "status");
    timelineOverlay.setAttribute("aria-live", "polite");
    timelineOverlay.innerHTML =
      '<span class="label">回合时间</span><time></time>';
    (document.body ?? document.documentElement).append(timelineOverlay);
    return timelineOverlay;
  }

  function hideTimelineOverlay() {
    if (!timelineOverlay) return;
    timelineOverlay.dataset.visible = "false";
    timelineState = { ...timelineState, overlayVisible: false };
  }

  function updateTimelineOverlay() {
    timelineFrame = null;
    if (disposed) return;
    const transcript = transcriptForTimeline();
    if (timelineTranscript !== transcript) {
      timelineTranscript = transcript;
      timelineResizeObserver?.disconnect();
      timelineResizeObserver = null;
      if (transcript && typeof ResizeObserver === "function") {
        timelineResizeObserver = new ResizeObserver(scheduleTimelineOverlay);
        timelineResizeObserver.observe(transcript);
      }
    }
    if (!timeDisplayVisible() || !transcript) {
      hideTimelineOverlay();
      return;
    }

    const transcriptRect = transcript.getBoundingClientRect();
    const viewportTop = Math.max(transcriptRect.top, 0);
    const viewportBottom = Math.min(transcriptRect.bottom, window.innerHeight);
    if (viewportBottom <= viewportTop) {
      hideTimelineOverlay();
      return;
    }

    const visibleTurns = timelineTurns(transcript)
      .map(turn => ({ turn, rect: timelineTurnRect(turn) }))
      .filter(({ rect }) =>
        rect &&
        rect.bottom > viewportTop && rect.top < viewportBottom
      );
    if (!visibleTurns.length) {
      hideTimelineOverlay();
      return;
    }

    const current = visibleTurns
      .filter(({ rect }) =>
        rect.top <= viewportTop && rect.bottom > viewportTop
      )
      .sort((left, right) => right.rect.top - left.rect.top)[0]
      ?? visibleTurns.sort((left, right) => left.rect.top - right.rect.top)[0];
    const time = turnTimestamp(current.turn);
    if (!time) {
      hideTimelineOverlay();
      return;
    }

    const anotherTimeVisible = [
      ...nativeTimeNodes(current.turn),
      ...current.turn.querySelectorAll("[data-smart-shadow-item-time]"),
    ].some(node => {
      if (!(node instanceof HTMLElement) || !visible(node)) return false;
      const rect = node.getBoundingClientRect();
      return rect.bottom > viewportTop && rect.top < viewportBottom;
    });
    if (anotherTimeVisible) {
      hideTimelineOverlay();
      return;
    }

    const overlay = ensureTimelineOverlay();
    const timeNode = overlay.querySelector("time");
    const iso = time.toISOString();
    if (timeNode) {
      if (timeNode.getAttribute("datetime") !== iso) {
        timeNode.setAttribute("datetime", iso);
      }
      const formatted = formatTimestamp(iso);
      if (formatted && timeNode.textContent !== formatted) {
        timeNode.textContent = formatted;
      }
    }
    const overlayTitle = exactTimeTitle(iso, "回合时间");
    if (overlay.title !== overlayTitle) overlay.title = overlayTitle;
    overlay.style.top = `${Math.max(
      transcriptRect.top,
      0
    ) + 8}px`;
    overlay.style.left = `${
      transcriptRect.left + transcriptRect.width / 2
    }px`;
    overlay.style.transform = "translateX(-50%)";
    overlay.dataset.visible = "true";
    timelineState = { ...timelineState, overlayVisible: true };
  }

  function scheduleTimelineOverlay() {
    if (timelineFrame !== null || disposed) return;
    timelineFrame = requestAnimationFrame(updateTimelineOverlay);
  }

  function hasNativeTime(element) {
    return nativeTimeNodes(element, true).length > 0;
  }

  function itemTargets(turn) {
    const targets = [];
    for (const element of turn.querySelectorAll(
      "[data-response-update-item]"
    )) {
      const id = element.getAttribute("data-response-update-item") ?? "";
      if (timeThreadID(id) || /^[A-Za-z0-9_-]+$/u.test(id)) {
        targets.push({element, id, role: "assistant"});
      }
    }
    for (const element of turn.querySelectorAll(
      "[data-history-message-id]"
    )) {
      if (!element.querySelector(
        '[data-conversation-role="user"]'
      )) continue;
      const id = element.getAttribute("data-history-message-id") ?? "";
      if (timeThreadID(id) || /^[A-Za-z0-9_-]+$/u.test(id)) {
        targets.push({element, id, role: "user"});
      }
    }
    return targets;
  }

  function finiteItemTime(value) {
    if (value === null || value === undefined || value === "") return NaN;
    return Number(value);
  }

  function timestampForItem(item, role) {
    const completed = finiteItemTime(item?.completedAtMs);
    const started = finiteItemTime(item?.startedAtMs);
    if (role === "assistant" && Number.isFinite(completed)) {
      return {milliseconds: completed, kind: "completed"};
    }
    if (Number.isFinite(started)) {
      return {milliseconds: started, kind: "started"};
    }
    if (Number.isFinite(completed)) {
      return {milliseconds: completed, kind: "completed"};
    }
    return null;
  }

  function applyTurnItemTimes(turn, times) {
    const touched = new Set();
    for (const {element, id, role} of itemTargets(turn)) {
      const item = times.get(id);
      const existing = element.querySelector(
        ":scope > [data-smart-shadow-item-time]"
      );
      if (!item || hasNativeTime(element)) {
        existing?.remove();
        continue;
      }
      const timestamp = timestampForItem(item, role);
      if (!timestamp) {
        existing?.remove();
        continue;
      }
      const date = new Date(timestamp.milliseconds);
      if (!Number.isFinite(date.getTime())) {
        existing?.remove();
        continue;
      }
      const iso = date.toISOString();
      let badge = existing;
      if (!(badge instanceof HTMLElement)) {
        badge = document.createElement("span");
        badge.className = "smart-shadow-item-time";
        badge.setAttribute("data-smart-shadow-item-time", "");
        badge.setAttribute("data-role", role);
        const label = document.createElement("span");
        label.className = "sr-only";
        label.textContent = role === "assistant"
          ? "助手消息时间："
          : "消息时间：";
        const time = document.createElement("time");
        time.setAttribute("datetime", iso);
        badge.append(label, time);
        element.append(badge);
      }
      badge.setAttribute("data-role", role);
      const time = badge.querySelector("time");
      if (time) {
        if (time.getAttribute("datetime") !== iso) {
          time.setAttribute("datetime", iso);
        }
        const formatted = formatTimestamp(iso);
        if (formatted && time.textContent !== formatted) {
          time.textContent = formatted;
        }
      }
      const badgeTitle = exactTimeTitle(
        iso,
        role === "assistant"
          ? (
            timestamp.kind === "completed"
              ? "助手消息完成时间"
              : "助手消息开始时间"
          )
          : "消息时间"
      );
      if (badge.title !== badgeTitle) badge.title = badgeTitle;
      touched.add(badge);
    }
    for (const badge of turn.querySelectorAll(
      "[data-smart-shadow-item-time]"
    )) {
      if (!touched.has(badge)) badge.remove();
    }
  }

  async function loadTurnItemTimes(threadID, turnIDValue) {
    const times = new Map();
    let cursor = null;
    for (;;) {
      const params = {
        threadId: threadID,
        turnId: turnIDValue,
        limit: 100,
        sortDirection: "asc",
        deferOutput: {
          commandExecution: true,
          mcpToolCall: true,
        },
      };
      if (cursor) params.cursor = cursor;
      const result = await appServerRequest("thread/items/list", params);
      for (const entry of result?.data ?? []) {
        const item = entry?.item ?? entry;
        if (entry?.turnId && entry.turnId !== turnIDValue) continue;
        if (
          item?.type !== "userMessage"
          && item?.type !== "agentMessage"
        ) continue;
        if (typeof item.id !== "string" || !item.id) continue;
        times.set(item.id, {
          startedAtMs: entry?.startedAtMs ?? item.startedAtMs,
          completedAtMs: entry?.completedAtMs ?? item.completedAtMs,
        });
      }
      const next = result?.nextCursor;
      if (!next || next === cursor) break;
      cursor = next;
    }
    return times;
  }

  function requestTurnItemTimes(threadID, turnIDValue, signature) {
    const current = timelineTurnRequests.get(turnIDValue);
    if (current) {
      current.dirty = true;
      current.signature = signature;
      return current.promise;
    }
    const request = {dirty: false, promise: null, signature};
    timelineTurnSignatures.set(turnIDValue, signature);
    timelineActiveRequests += 1;
    request.promise = (async () => {
      do {
        request.dirty = false;
        const times = await loadTurnItemTimes(threadID, turnIDValue);
        if (disposed || timelineThreadId !== threadID) return;
        timelineTurnItems.set(turnIDValue, times);
        timelineTurnSignatures.set(turnIDValue, request.signature);
        timelineState = {
          ...timelineState,
          phase: "ready",
          indexedTurns: timelineTurnItems.size,
          itemTimes: [...timelineTurnItems.values()]
            .reduce((count, value) => count + value.size, 0),
          error: "",
        };
        applyMessageTimes();
      } while (request.dirty && !disposed);
    })().catch(error => {
      if (timelineThreadId !== threadID) return;
      timelineTurnFailures.add(turnIDValue);
      timelineState = {
        ...timelineState,
        phase: "partial",
        error: error instanceof Error
          ? error.message
          : String(error) || "逐条时间读取失败",
      };
    }).finally(() => {
      timelineTurnRequests.delete(turnIDValue);
      timelineActiveRequests = Math.max(0, timelineActiveRequests - 1);
      if (!disposed && timelineThreadId) scheduleTimeline();
    });
    timelineTurnRequests.set(turnIDValue, request);
    return request.promise;
  }

  function retryTimelineFailures() {
    if (
      disposed
      || !timelineTurnFailures.size
      || document.visibilityState === "hidden"
    ) {
      return;
    }
    for (const turnIDValue of timelineTurnFailures) {
      timelineTurnSignatures.delete(turnIDValue);
    }
    timelineTurnFailures.clear();
    scheduleTimeline();
  }

  function applyMessageTimes() {
    if (disposed || !timeDisplayVisible()) return;
    const transcript = transcriptForTimeline();
    const threadID = currentTimelineThreadID(transcript);
    if (!transcript || !threadID) return;
    if (timelineThreadId !== threadID) {
      timelineThreadId = threadID;
      timelineTurnItems.clear();
      timelineTurnSignatures.clear();
      timelineTurnFailures.clear();
      timelineTurnCompletionRefreshes.clear();
      timelineState = {
        threadId: threadID,
        phase: "loading",
        indexedTurns: 0,
        itemTimes: 0,
        overlayVisible: false,
        error: "",
      };
      for (const element of document.querySelectorAll(
        "[data-smart-shadow-item-time]"
      )) {
        element.remove();
      }
    }

    let pending = false;
    let remaining = Math.max(0, 2 - timelineActiveRequests);
    for (const turn of timelineTurns(transcript)) {
      const id = turnID(turn);
      if (!id) continue;
      const rect = timelineTurnRect(turn);
      const nearViewport = !rect
        || (
          rect.bottom >= -window.innerHeight * 0.5
          && rect.top <= window.innerHeight * 1.5
        );
      const finalItem = turn.querySelector('[data-final-response="true"]');
      if (
        finalItem
        && nativeTimeNodes(finalItem, true).length
        && !timelineTurnCompletionRefreshes.has(id)
      ) {
        const cached = timelineTurnItems.get(id);
        if (cached && [...cached.values()].some(item =>
          item.completedAtMs === null
          || item.completedAtMs === undefined
        )) {
          timelineTurnCompletionRefreshes.add(id);
          timelineTurnItems.delete(id);
          timelineTurnSignatures.delete(id);
        }
      }
      const targets = itemTargets(turn);
      const signature = targets
        .map(target => `${target.role}:${target.id}`)
        .sort()
        .join("|");
      const times = timelineTurnItems.get(id);
      if (times) {
        applyTurnItemTimes(turn, times);
      }
      const needsTimes = targets.some(target =>
        !hasNativeTime(target.element)
        && !times?.has(target.id)
      );
      if (
        nearViewport
        &&
        needsTimes
        && timelineTurnSignatures.get(id) !== signature
        && !timelineTurnFailures.has(id)
      ) {
        if (timelineTurnRequests.has(id)) {
          const request = timelineTurnRequests.get(id);
          request.dirty = true;
          request.signature = signature;
          pending = true;
        } else if (remaining > 0) {
          remaining -= 1;
          pending = true;
          void requestTurnItemTimes(threadID, id, signature);
        } else {
          pending = true;
        }
      }
    }
    if (
      !pending
      && timelineState.phase === "loading"
    ) {
      timelineState = { ...timelineState, phase: "ready" };
    }
  }

  function syncTimeline() {
    updateTimelineOverlay();
    applyMessageTimes();
  }

  function scheduleTimeline() {
    if (timelineScheduled || disposed) return;
    timelineScheduled = true;
    queueMicrotask(() => {
      timelineScheduled = false;
      syncTimeline();
    });
  }

  function scheduleTimelineItems() {
    if (timelineItemsFrame !== null || disposed) return;
    timelineItemsFrame = requestAnimationFrame(() => {
      timelineItemsFrame = null;
      applyMessageTimes();
    });
  }

  function installFormatter() {
    if (disposed) return;
    if (!timeDisplayVisible()) {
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
    const format = timeDisplayFormat();
    const next = {
      ...options,
      hourCycle: format.hourCycle,
      hour12: format.hourCycle === "h12",
    };
    if (format.hourCycle === "h12" && "hour" in next) {
      next.hour = "numeric";
    }
    return next;
  }

  function apply() {
    queued = false;
    if (disposed) return;
    document.documentElement?.setAttribute(
      "data-smart-shadow-time-visible",
      timeDisplayVisible() ? "true" : "false"
    );
    installFormatter();
    refreshTimeLabels();
    scheduleTimeline();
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
      if (event.target.closest?.("[data-hook-toggle]")) {
        void setHookEnabled(!(hookState.enabled === true));
      }
      if (event.target.closest?.("[data-hook-refresh]")) {
        void refreshHookStatus();
      }
      if (event.target.closest?.("[data-close]")) closePanel();
    });
    panel.addEventListener("change", event => {
      const target = event.target.closest?.("[data-time-display]");
      if (target) setTimeDisplay(target.value);
    });
    panel.addEventListener("keydown", event => {
      const target = event.target.closest?.("[data-time-display]");
      if (!target || event.altKey || event.ctrlKey || event.metaKey) return;
      const current = TIME_DISPLAY_OPTIONS.findIndex(
        option => option.value === target.value
      );
      if (current < 0) return;
      let next = current;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        next = Math.min(TIME_DISPLAY_OPTIONS.length - 1, current + 1);
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        next = Math.max(0, current - 1);
      } else if (event.key === "Home") {
        next = 0;
      } else if (event.key === "End") {
        next = TIME_DISPLAY_OPTIONS.length - 1;
      } else {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const value = TIME_DISPLAY_OPTIONS[next].value;
      target.value = value;
      setTimeDisplay(value);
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

  function timeDisplayRow() {
    const options = TIME_DISPLAY_OPTIONS.map(option =>
      `<option value="${option.value}"${
        option.value === settings.timeDisplay ? " selected" : ""
      }>${option.label}</option>`
    ).join("");
    return `<div class="row select-row">
      <div class="copy">
        <label class="label" for="smart-shadow-time-display">时间显示</label>
        <div class="hint">控制消息时间何时出现，以及日期和 12/24 小时格式</div>
      </div>
      <select id="smart-shadow-time-display" class="time-display"
        aria-label="时间显示" data-time-display>${options}</select>
    </div>`;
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
        ${timeDisplayRow()}
        ${row("commandTSplit", "Command+T 分屏", "已有 Side chat 时聚焦原分屏，不重复叠加")}
        ${row("roleSort", "主管优先排序", "同一项目中主管任务排在专员任务前")}
        <div class="hook">
          <div class="row">
            <div class="copy">
              <div class="label">收尾检查</div>
              <div class="hint">与 Smart Shadow 主窗口的「完成回合后的 Hook」共用同一状态</div>
            </div>
            <button class="switch" role="switch" aria-checked="${hookState.enabled === true}" aria-label="收尾检查" data-hook-toggle ${hookSwitchDisabled() ? "disabled" : ""}><span></span></button>
          </div>
          <div class="hook-status ${hookState.phase === "error" || hookState.phase === "unavailable" ? "error" : ""}">
            <span>${escapeHTML(hookStatusText())}</span>
            <button class="link" type="button" data-hook-refresh ${hookState.busy || hookState.phase === "loading" || hookState.phase === "saving" ? "disabled" : ""}>刷新</button>
          </div>
        </div>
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
    void refreshHookStatus();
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
        hook: {
          available: Boolean(hostBridge()),
          enabled: hookState.enabled,
          mode: hookState.mode,
          phase: hookState.phase,
          error: hookState.error,
          busy: hookState.busy,
        },
        messageTimes: { ...timelineState },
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
      hookRequestSequence += 1;
      if (appServerMessageListener) {
        window.removeEventListener("message", appServerMessageListener);
        appServerMessageListener = null;
      }
      for (const pending of appServerPending.values()) {
        clearTimeout(pending.timer);
      }
      appServerPending.clear();
      observer?.disconnect();
      observer = null;
      shortcutKeyListener && document.removeEventListener("keydown", shortcutKeyListener, true);
      shortcutKeyListener = null;
      panelKeyListener && document.removeEventListener("keydown", panelKeyListener, true);
      panelKeyListener = null;
      timelineScrollListener && document.removeEventListener(
        "scroll",
        timelineScrollListener,
        true
      );
      timelineScrollListener = null;
      timelineResizeListener && window.removeEventListener(
        "resize",
        timelineResizeListener
      );
      timelineResizeListener = null;
      timelineRetryListener && window.removeEventListener(
        "focus",
        timelineRetryListener
      );
      timelineRetryListener && document.removeEventListener(
        "visibilitychange",
        timelineRetryListener
      );
      timelineRetryListener && window.removeEventListener(
        "pointerdown",
        timelineRetryListener
      );
      timelineRetryListener = null;
      timelineResizeObserver?.disconnect();
      timelineResizeObserver = null;
      if (timelineFrame !== null) cancelAnimationFrame(timelineFrame);
      timelineFrame = null;
      if (timelineItemsFrame !== null) cancelAnimationFrame(timelineItemsFrame);
      timelineItemsFrame = null;
      timelineScheduled = false;
      timelineOverlay?.remove();
      timelineOverlay = null;
      timelineTranscript = null;
      timelineThreadId = "";
      timelineTurnItems.clear();
      timelineTurnSignatures.clear();
      timelineTurnCompletionRefreshes.clear();
      timelineTurnRequests.clear();
      timelineTurnFailures.clear();
      timelineActiveRequests = 0;
      for (const element of document.querySelectorAll(
        "[data-smart-shadow-item-time]"
      )) {
        element.remove();
      }
      clearSplitGuardTimers();
      if (applyTimer !== null) clearTimeout(applyTimer);
      applyTimer = null;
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
        formatterInstalled = false;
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
  timelineScrollListener = () => {
    scheduleTimelineOverlay();
    scheduleTimelineItems();
  };
  document.addEventListener("scroll", timelineScrollListener, true);
  timelineResizeListener = timelineScrollListener;
  window.addEventListener("resize", timelineResizeListener);
  timelineRetryListener = retryTimelineFailures;
  window.addEventListener("focus", timelineRetryListener);
  document.addEventListener("visibilitychange", timelineRetryListener);
  window.addEventListener("pointerdown", timelineRetryListener, {
    passive: true,
  });
  observer = new MutationObserver(() => {
    if (applyTimer === null) {
      applyTimer = setTimeout(() => {
        applyTimer = null;
        schedule();
      }, 40);
    }
    if (mountTimer !== null) return;
    mountTimer = setTimeout(() => {
      mountTimer = null;
      mountButton();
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
