import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BUNDLE = readFileSync(
  path.join(root, 'skill/runtime/codex-plus.bundle.js'),
  'utf8',
);
const FIXTURE = `<!doctype html><meta charset=utf-8><body>
<section data-app-action-sidebar-section
  data-app-action-sidebar-section-heading="Projects"
  data-app-action-sidebar-section-collapsed="false">
  <button data-app-action-sidebar-section-toggle aria-expanded="true">Projects</button>
  <div role="list">
    <div data-sidebar-project-container-id="project:demo">
      <div data-app-action-sidebar-project-row
        data-app-action-sidebar-project-id="demo" aria-expanded="true">demo</div>
      <div role="list" data-app-action-sidebar-project-list-id="demo">child</div>
    </div>
  </div>
</section>
<pre id="result"></pre>
<script>localStorage.clear(); window.__smartShadowCodexWindowRole =
  {schemaVersion:1,roleId:"secretary-office",windowBindingId:"browser-role"};</script>
<script>${BUNDLE}</script>
<script>
window.__samples = [];
const section = document.querySelector('[data-app-action-sidebar-section]');
const button = document.querySelector('[data-app-action-sidebar-section-toggle]');
const child = document.querySelector('[data-app-action-sidebar-project-list-id]');
window.__sample = () => window.__samples.push([
  button.getAttribute('aria-expanded'), child.offsetHeight,
  window.__codexPlusRoleSectionStatus().guardGeneration,
]);
window.__hide = () => {
  section.style.display = 'none';
  section.setAttribute('aria-hidden', 'true');
};
window.__show = () => {
  section.style.display = '';
  section.setAttribute('aria-hidden', 'false');
};
window.__collapseChild = () => document
  .querySelector('[data-app-action-sidebar-project-row]').click();
window.__result = () => JSON.stringify(window.__samples);
</script>
</body>`;

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function waitFor(probe, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await wait(50);
  }
  throw new Error('timed out');
}

async function launch(t) {
  assert.equal(existsSync(CHROME), true, `Chrome missing: ${CHROME}`);
  const server = http.createServer((_, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end(FIXTURE);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const profile = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-role-browser-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-gpu',
    '--disable-sync',
    '--no-default-browser-check',
    '--no-first-run',
    '--remote-allow-origins=*',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    url,
  ], {stdio: ['ignore', 'ignore', 'ignore']});
  t.after(async () => {
    chrome.kill('SIGKILL');
    await new Promise(resolve => {
      if (chrome.exitCode !== null) resolve();
      else chrome.once('exit', resolve);
    });
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    rmSync(profile, {recursive: true, force: true});
  });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const port = await waitFor(() => existsSync(portFile)
    ? Number(readFileSync(portFile, 'utf8').split('\n')[0])
    : null);
  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await response.json();
    return targets.find(value => value.type === 'page' && value.url === url);
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  });
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    request.resolve(message.result);
  });
  const evaluate = expression => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => reject(new Error(`CDP timeout: ${id}`)), 10_000);
    pending.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: {expression, awaitPromise: true, returnByValue: true},
    }));
  });
  await waitFor(async () => (await evaluate(
    'Boolean(window.__codexPlusRoleSectionStatus)',
  ))?.result?.value === true);
  return {
    eval: async expression => {
      const result = await evaluate(expression);
      if (result.exceptionDetails) {
        throw new Error(JSON.stringify(result.exceptionDetails));
      }
      return result.result?.value;
    },
  };
}

test('browser bundle keeps hidden subsections stable while sampling read-only', async t => {
  const page = await launch(t);
  await page.eval(`(() => {
    window.__collapseChild();
    window.__hide();
  })()`);
  await page.eval('window.__sample()');
  await wait(80);
  await page.eval('window.__sample()');
  await wait(80);
  await page.eval('window.__sample()');
  await wait(80);
  await page.eval('window.__sample()');
  const hiddenSamples = await page.eval('JSON.parse(window.__result())');
  assert.deepEqual(hiddenSamples.map(sample => sample[2]), [0, 0, 0, 0]);
  assert.deepEqual(hiddenSamples.map(sample => sample[1]), [0, 0, 0, 0]);

  await page.eval(`(() => {
    window.__show();
    window.__sample();
  })()`);
  await wait(80);
  const allSamples = await page.eval('JSON.parse(window.__result())');
  const shownSamples = allSamples.slice(4);
  assert.equal(shownSamples.length, 1);
  assert.deepEqual(shownSamples.map(sample => sample[1]), [0]);
  assert.deepEqual(shownSamples.map(sample => sample[2]), [0]);
});
