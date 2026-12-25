// Also usable for in-place maintenance without loading the UI or message bridge.
// Call inside the relay Web Lock. All data values are the original JSON strings.
function createReceiptStore() {
  const name = "codex-use-receipts";
  const prefix = "codex-use.receipt.v1.";
  const archive = "smart-shadow.archive.codex-use-receipts.v1";
  // A single constant-size witness detects loss/replacement of IndexedDB.
  const witness = "codex-use.db-id";
  const hex = /^[a-f0-9]{64}$/u;
  const check = ok => { if (!ok) throw Error("receipt storage conflict"); };

  function validate(key, raw) {
    check(typeof key === "string" && key.startsWith(prefix) && hex.test(key.slice(prefix.length)));
    check(typeof raw === "string");
    const row = JSON.parse(raw);
    check([row.markerId, row.digest, row.scopeDigest].every(x => typeof x === "string" && hex.test(x)));
    check(["threadId", "projectId", ...("turnId" in row ? ["turnId"] : [])]
      .every(field => typeof row[field] === "string" && row[field].length));
  }

  function open(audit) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      let blocked = false;
      request.onblocked = () => { blocked = true; reject(Error("receipt database blocked")); };
      request.onerror = () => reject(request.error);
      request.onupgradeneeded = () => {
        if (audit || blocked || localStorage.getItem(witness) !== null) {
          request.transaction.abort();
          return;
        }
        request.result.createObjectStore("receipts");
        request.result.createObjectStore("meta").add({id: crypto.randomUUID(), count: 0}, "ledger");
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        if (blocked) db.close();
        else resolve(db);
      };
    });
  }

  const read = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  async function transaction(mode, work, audit = false) {
    const db = await open(audit);
    try {
      const tx = db.transaction(["receipts", "meta"], mode, {durability: "strict"});
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error ?? Error("receipt transaction aborted"));
      });
      const store = tx.objectStore("receipts");
      const meta = tx.objectStore("meta");
      try {
        const ledger = await read(meta.get("ledger"));
        check(ledger?.id && ledger.count === await read(store.count()));
        const id = localStorage.getItem(witness);
        check(id === null || id === ledger.id);
        if (!audit && id === null && (mode === "readwrite" || ledger.count > 0)) {
          localStorage.setItem(witness, ledger.id);
        }
        const before = ledger.count;
        const result = await work(store, ledger);
        if (before !== ledger.count) meta.put(ledger, "ledger");
        await done;
        return result;
      } catch (error) {
        try { tx.abort(); } catch {} // already aborted
        await done.catch(() => {});
        throw error;
      }
    } finally {
      db.close();
    }
  }

  async function migrate() {
    const sources = new Map();
    const rows = new Map();
    function collect(pair) {
      check(Array.isArray(pair) && pair.length === 2);
      const [key, raw] = pair;
      validate(key, raw);
      check(!rows.has(key) || rows.get(key) === raw);
      rows.set(key, raw);
    }
    const packed = localStorage.getItem(archive);
    if (packed !== null) {
      const pairs = JSON.parse(packed);
      check(Array.isArray(pairs));
      pairs.forEach(collect);
      sources.set(archive, packed);
    }
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const raw = localStorage.getItem(key);
      collect([key, raw]);
      sources.set(key, raw);
    }
    if (!sources.size) return 0;

    // No source cleanup until a second transaction verifies the committed bytes.
    await transaction("readwrite", async (store, ledger) => {
      for (const [key, raw] of rows) {
        const prior = await read(store.get(key));
        if (prior === undefined) {
          store.add(raw, key);
          ledger.count++;
        } else check(prior === raw);
      }
    });
    await transaction("readonly", async store => {
      for (const [key, raw] of rows) check(await read(store.get(key)) === raw);
    });
    for (const [key, raw] of sources) check(localStorage.getItem(key) === raw);
    for (const [key, raw] of sources) {
      check(localStorage.getItem(key) === raw);
      localStorage.removeItem(key);
      check(localStorage.getItem(key) === null);
    }
    return rows.size;
  }

  async function get(key) {
    await migrate();
    const raw = await transaction("readonly", store => read(store.get(key)));
    check(localStorage.getItem(archive) === null && localStorage.getItem(key) === null);
    if (raw === undefined) return null;
    validate(key, raw);
    return raw;
  }

  async function save(key, raw, expected = null) {
    validate(key, raw);
    await migrate();
    await transaction("readwrite", async (store, ledger) => {
      if (expected === null) {
        store.add(raw, key);
        ledger.count++;
      } else {
        check(await read(store.get(key)) === expected);
        store.put(raw, key);
      }
    });
    check(await get(key) === raw);
  }
  // Historical evidence only. Never create a DB, migrate, claim or return a reply.
  async function lookup(reference) {
    let key = reference;
    if (typeof key !== "string") {
      const {subject, requestId} = reference;
      check(typeof subject === "string" && typeof requestId === "string" && requestId.length);
      const bytes = new TextEncoder().encode(JSON.stringify(["codex-use", subject, requestId]));
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      key = prefix + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
    }
    check(key.startsWith(prefix) && hex.test(key.slice(prefix.length)));
    const raw = await transaction("readonly", store => read(store.get(key)), true);
    check(localStorage.getItem(archive) === null && localStorage.getItem(key) === null);
    if (raw === undefined) return {state: "unknown"};
    validate(key, raw);
    return {state: "recorded", raw};
  }
  return {get, save, migrate, lookup};
}
