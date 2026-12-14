// The host verifies the native window and unique CDP target before injection.
// The existing role name identifies the specialist page, never a second page.
function managedPageIdentity(page) {
  const role = page.__smartShadowCodexWindowRole ?? page.__smartShadowWindowRole;
  if (!role || role.schemaVersion !== 1 || role.roleId !== "supervisor-specialist") return null;
  const alias = page.__smartShadowWindowRole;
  if (alias && ["schemaVersion", "roleId", "targetId", "windowId", "documentEpoch",
      "windowBindingId", "bundleSHA256"].some(key => alias[key] !== role[key])) return null;
  const {targetId, windowId, documentEpoch, windowBindingId, bundleSHA256} = role;
  if (![targetId, windowId, documentEpoch, windowBindingId].every(
    value => typeof value === "string" && /^[A-Za-z0-9._:-]{1,256}$/u.test(value)
  ) || typeof bundleSHA256 !== "string" || !/^[a-f0-9]{64}$/u.test(bundleSHA256)) return null;
  const url = new URL(page.location.href);
  const roles = url.searchParams.getAll("smart-shadow.managed-codex-role");
  const nonces = url.searchParams.getAll("smart-shadow.managed-codex-nonce");
  if (url.protocol !== "app:" || url.host !== "-" || url.pathname !== "/index.html" ||
      roles.length !== 1 || roles[0] !== role.roleId || nonces.length !== 1 || !nonces[0] ||
      windowBindingId !== nonces[0] + "-" + role.roleId) return null;
  return Object.freeze({targetId, windowId, documentEpoch, windowBindingId, bundleSHA256});
}

function captureManagedDocument(page) {
  const document = page.document;
  const identity = managedPageIdentity(page);
  if (!identity) return null;
  let detached = false;
  page.addEventListener("pagehide", () => { detached = true; }, {once: true});
  return Object.freeze({
    identity,
    current() {
      return !detached && page.document === document &&
        JSON.stringify(managedPageIdentity(page)) === JSON.stringify(identity);
    },
  });
}

async function readManagedSidebar() {
  if (!managedIdentityCurrent()) throw new Error("page binding changed");
  const bridge = globalThis.electronBridge;
  const read = bridge?.getInitialSidebarBootstrap;
  if (typeof read !== "function") throw new Error("sidebar bootstrap unavailable");
  const data = await read.call(bridge);
  if (!managedIdentityCurrent() || globalThis.electronBridge !== bridge ||
      bridge.getInitialSidebarBootstrap !== read) throw new Error("page binding changed");
  if (data?.documentEpoch !== managedIdentity.documentEpoch) {
    throw new Error("sidebar document changed");
  }
  return data;
}
