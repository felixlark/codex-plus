;(() => {
  const VERSION = 2;
  const SCHEMA = "codex-plus.app-server-adapter/v3";
  const HOST_ID = "local";
  const REQUEST_TIMEOUT_MS = 8_000;
  const CONNECT_TIMEOUT_MS = 8_000;

  const old = globalThis.__codexPlusAppServerAdapter;
  old?.dispose?.();

  let disposed = false;
  let clientPromise = null;
  let subscription = null;
  let manager = null;
  let directPortGeneration = "";

  function requestID(method) {
    return `codex-plus-${method.replaceAll("/", "-")}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function validGeneration(value) {
    return typeof value === "string" &&
      value.length > 0 &&
      value !== "0" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
  }

  function directAppServices() {
    const candidates = [
      window.appServices,
      globalThis.appServices,
      globalThis.__codexPlusAppServices,
    ];
    for (const candidate of candidates) {
      if (candidate?.appServerManagers) return candidate.appServerManagers;
    }
    return null;
  }

  function managerRuntime() {
    const direct = directAppServices();
    if (direct) return direct;
    const scripts = [...document.querySelectorAll("script[type=module][src]")];
    for (const script of scripts.reverse()) {
      const webpackRequire = script?.__codexPlusWebpackRequire ??
        globalThis.__codexPlusWebpackRequire;
      if (typeof webpackRequire !== "function") continue;
      try {
        const module = webpackRequire("GaA7");
        const appServices = module?.appServices ??
          module?.default?.appServices ??
          module?.exports?.appServices;
        if (appServices?.appServerManagers) {
          return appServices.appServerManagers;
        }
      } catch {}
    }
    return null;
  }

  function connectClient() {
    if (disposed) return Promise.reject(new Error("runtime_disposed"));
    if (clientPromise) return clientPromise;
    clientPromise = new Promise((resolve, reject) => {
      const managers = managerRuntime();
      if (!managers || typeof managers.subscribe !== "function") {
        reject(new Error("app_server_manager_unavailable"));
        return;
      }
      let settled = false;
      let timer = null;
      let handle = null;
      const finish = (error, client) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(client);
      };
      try {
        handle = managers.subscribe(HOST_ID, event => {
          if (settled || disposed) return;
          if (event?.status !== "ready") {
            if (event?.status === "disconnected" || event?.status === "unavailable") {
              finish(new Error(`app_server_manager_${event.status}`), null);
            }
            return;
          }
          const generation = event.directPortGeneration;
          const source = event.manager;
          if (
            !validGeneration(generation) ||
            !source ||
            typeof source.sendRequest !== "function"
          ) {
            finish(new Error("app_server_manager_invalid"), null);
            return;
          }
          let duplicated = source;
          try {
            duplicated = source.dup?.() ?? source;
          } catch (error) {
            finish(error, null);
            return;
          }
          if (!duplicated || typeof duplicated.sendRequest !== "function") {
            finish(new Error("app_server_manager_invalid"), null);
            return;
          }
          directPortGeneration = generation;
          manager = duplicated;
          finish(null, {
            generation,
            request(method, params, options = {}) {
              return duplicated.sendRequest(method, params, options);
            },
            close() {
              try {
                duplicated[Symbol.dispose]?.();
              } catch {}
            },
          });
        });
        subscription = handle;
        timer = setTimeout(
          () => finish(new Error("app_server_manager_timeout"), null),
          CONNECT_TIMEOUT_MS,
        );
      } catch (error) {
        finish(error, null);
      }
    }).catch(error => {
      clientPromise = null;
      subscription = null;
      manager = null;
      directPortGeneration = "";
      throw error;
    });
    return clientPromise;
  }

  async function sendRequest(method, params = {}, options = {}) {
    const client = await connectClient();
    return client.request(method, params, options);
  }

  function status() {
    return {
      schema: SCHEMA,
      version: VERSION,
      installed: true,
      disposed,
      connected: Boolean(manager && validGeneration(directPortGeneration)),
      generation: directPortGeneration,
    };
  }

  function dispose() {
    disposed = true;
    try {
      subscription?.unsubscribe?.();
    } catch {}
    try {
      manager?.[Symbol.dispose]?.();
    } catch {}
    subscription = null;
    manager = null;
    directPortGeneration = "";
    clientPromise = null;
  }

  const api = {status, connect: connectClient, request: sendRequest, dispose};
  globalThis.__codexPlusAppServerAdapter = api;
  window.__codexPlusAppServerAdapter = api;
  return api;
})();
