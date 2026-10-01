import test from 'node:test';
import assert from 'node:assert';

// Fake Capacitor bridge: records calls, sends one progress event on download.
const calls = [];
const listeners = {};
const HASH = 'a'.repeat(64);
const plugin = {
  addListener: async (event, fn) => { listeners[event] = fn; return { remove: () => { delete listeners[event]; } }; },
  getInfo: async () => ({
    appVersion: '1.0.0', serverUrl: 'https://push.test/codepush', deploymentKey: 'KEY',
    state: { active: null, pending: null, previous: null, readyPending: false, failedHashes: [] }
  }),
  takeReports: async () => ({ reports: [{ deploymentKey: 'KEY', label: 'v1', status: 'failed' }] }),
  notifyApplicationReady: async () => {},
  download: async (o) => { listeners.downloadProgress({ receivedBytes: 5, totalBytes: 10 }); return o.pkg; },
  install: async () => {},
  restartApplication: async () => {}
};
for (const k of Object.keys(plugin)) {
  const fn = plugin[k];
  plugin[k] = (...a) => { calls.push([k, a[0]]); return fn(...a); };
}

const store = {};
globalThis.window = globalThis;
globalThis.Capacitor = { registerPlugin: (name) => { assert.strictEqual(name, 'CipikoPush'); return plugin; } };
globalThis.localStorage = { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } };
globalThis.document = { addEventListener() {} };
const posted = [];
globalThis.fetch = async (url, opts = {}) => {
  if (url.includes('/v1/update-check')) {
    return { ok: true, status: 200, json: async () => ({ update: {
      label: 'v2', package_hash: HASH, package_size: 10, download_url: 'https://push.test/b', signature: 'sig'
    } }) };
  }
  posted.push(Object.fromEntries(new URLSearchParams(opts.body)));
  return { ok: true, status: 204, json: async () => null };
};

const { codePush, InstallMode, SyncStatus } = await import('../capacitor.mjs');

test('sync runs over the Capacitor plugin: reports unwrapped, package passed as pkg, progress relayed', async () => {
  const progress = [];

  assert.strictEqual(await codePush.sync(null, { installMode: InstallMode.ON_NEXT_RESTART }, (p) => progress.push(p)),
    SyncStatus.UPDATE_INSTALLED);

  assert.deepStrictEqual(posted[0], { deployment_key: 'KEY', label: 'v1', status: 'failed', client_id: posted[0].client_id });
  const download = calls.find(([k]) => k === 'download');
  assert.strictEqual(download[1].pkg.packageHash, HASH);
  assert.deepStrictEqual(progress, [{ receivedBytes: 5, totalBytes: 10 }]);
  assert.strictEqual(listeners.downloadProgress, undefined, 'progress listener removed after the download');
  assert.ok(calls.some(([k]) => k === 'install'));
});
