;(() => {
  const VERSION = 1;
  const SCHEMA = "codex-plus.app-server-adapter/v1";
  const HOST_ID = "local";
  const PORT_MESSAGE = "codex_desktop:connect-app-server-manager";
  const REQUEST_TIMEOUT_MS = 8_000;
  const CONNECT_TIMEOUT_MS = 3_000;

  const old = globalThis.__codexPlusAppServerAdapter;
  old?.dispose?.();

  let disposed = false;
  let generation = 0;
  let clientPromise = null;
  let pendingSequence = 0;
  const pending = new Map();

  function isHostMessage(event) {
    const expectedOrigin = globalThis.location?.origin;
    return !expectedOrigin || !event.origin || event.origin === expectedOrigin;
  }

  function requestID(method) {
    return `codex-plus-${method.replaceAll("/", "-")}-${Date.now()}-${++pendingSequence}`;
  }

  function dispatchHostMessage(message) {
    if (!message || typeof message !== "object") return;
    let data = message.data ?? message.message ?? message;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        return;
      }
    }
    const id = data?.id ?? data?.message?.id;
    if (id == null || !pending.has(String(id))) return;
    const entry = pending.get(String(id));
    pending.delete(String(id));
    clearTimeout(entry.timer);
    const error = data.error ?? data.message?.error;
    if (error) {
      entry.reject(new Error(error.message || String(error)));
      return;
    }
    entry.resolve(data.result ?? data.message?.result ?? null);
  }

  function createHostClient(port) {
    let sequence = 0;
    return {
      request(method, params, options = {}) {
        const id = options.requestID ?? requestID(method);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`Codex 官方页面接口超时：${method}`));
          }, REQUEST_TIMEOUT_MS);
          pending.set(id, {resolve, reject, timer});
          port.postMessage({
            jsonrpc: "2.0",
            id,
            method,
            params,
          });
        });
      },
      close() {
        try {
          port.close?.();
        } catch {}
      },
    };
  }

  function connectClient() {
    if (disposed) return Promise.reject(new Error("runtime_disposed"));
    if (clientPromise) return clientPromise;
    clientPromise = new Promise((resolve, reject) => {
      if (
        typeof window?.postMessage !== "function" ||
        typeof MessageChannel !== "function"
      ) {
        reject(new Error("app_server_port_unavailable"));
        return;
      }
      const channel = new MessageChannel();
      channel.port1.onmessage = event => dispatchHostMessage(event.data);
      channel.port1.start?.();
      const client = createHostClient(channel.port1);
      const hostOrigin = window.location?.origin || "*";
      try {
        window.postMessage(
          {
            type: PORT_MESSAGE,
            hostId: HOST_ID,
            generation,
            requestID: requestID("connect"),
          },
          hostOrigin,
          [channel.port2],
        );
        resolve(client);
      } catch (error) {
        channel.port1.close?.();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    }).catch(error => {
      clientPromise = null;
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
      connected: Boolean(clientPromise),
      pending: pending.size,
    };
  }

  function dispose() {
    disposed = true;
    generation += 1;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("runtime_disposed"));
    }
    pending.clear();
    clientPromise = null;
  }

  const api = {status, connect: connectClient, request: sendRequest, dispose};
  globalThis.__codexPlusAppServerAdapter = api;
  return api;
})();
