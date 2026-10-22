const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');
const path = require('path');

const SyncStatus = require('../www/SyncStatus');
const InstallMode = require('../www/InstallMode');

const HASH = 'a'.repeat(64);
const UPDATE = {
  label: 'v2', description: 'Fix', is_mandatory: false, package_hash: HASH, package_size: 10,
  download_url: 'https://push.test/codepush/v1/bundles/' + HASH, signature: 'sig', app_version: '1.0.0'
};

function info(state) {
  return {
    appVersion: '1.0.0', serverUrl: 'https://push.test/codepush/', deploymentKey: 'KEY',
    state: Object.assign({ active: null, pending: null, previous: null, readyPending: false, failedHashes: [] }, state)
  };
}

// Loads www/codePush.js against a fake native side and a fake fetch.
function load({ state = {}, update = null, reports = [], fetchFails = false, serverUrl = 'https://push.test/codepush/' } = {}) {
  const calls = [];
  const requests = [];
  const natives = {
    getInfo: () => Object.assign(info(state), { serverUrl }),
    takeReports: () => reports,
    download: (args, ok) => { ok({ progress: true, receivedBytes: 5, totalBytes: 10 }); return args[0]; },
    install: () => null,
    restartApplication: () => null,
    notifyApplicationReady: () => null
  };
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === 'cordova/exec') {
      return (ok, fail, service, action, args) => {
        calls.push(action);
        Promise.resolve().then(() => natives[action](args, ok)).then(ok, fail);
      };
    }
    return origLoad.apply(this, arguments);
  };
  const store = {};
  global.window = {};
  global.localStorage = { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } };
  global.document = { addEventListener() {} };
  global.fetch = async (url, opts = {}) => {
    requests.push({ url, method: opts.method, keepalive: opts.keepalive, headers: opts.headers || {},
      body: opts.body && Object.fromEntries(new URLSearchParams(opts.body)) });
    if (fetchFails) return { ok: false, status: 503, json: async () => ({}) };
    if (url.includes('/v1/update-check')) return { ok: true, status: 200, json: async () => ({ update }) };
    return { ok: true, status: 204, json: async () => null };
  };
  const file = path.join(__dirname, '../www/codePush.js');
  delete require.cache[file];
  try {
    return { codePush: require(file), calls, requests };
  } finally {
    Module._load = origLoad;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('up to date: asks the server with key, version, current hash and a stable client id', async () => {
  const { codePush, requests } = load({ state: { active: { packageHash: 'b'.repeat(64), label: 'v1' } } });
  const statuses = [];

  assert.strictEqual(await codePush.sync((s) => statuses.push(s)), SyncStatus.UP_TO_DATE);
  assert.deepStrictEqual(statuses, [SyncStatus.CHECKING_FOR_UPDATE, SyncStatus.UP_TO_DATE]);
  const url = new URL(requests[0].url);
  assert.strictEqual(url.origin + url.pathname, 'https://push.test/codepush/v1/update-check');
  assert.strictEqual(url.searchParams.get('deployment_key'), 'KEY');
  assert.strictEqual(url.searchParams.get('app_version'), '1.0.0');
  assert.strictEqual(url.searchParams.get('package_hash'), 'b'.repeat(64));
  assert.ok(url.searchParams.get('client_id'));
});

test('with no server configured it asks the Code Push server the plugin is built for', async () => {
  const { codePush, requests } = load({ serverUrl: '' });

  assert.strictEqual(await codePush.sync(), SyncStatus.UP_TO_DATE);
  assert.ok(requests[0].url.startsWith('https://chipiko.tech/codepush/v1/update-check?'), requests[0].url);
});

test('optional update: downloads with progress, installs for next restart, reports the download', async () => {
  const { codePush, calls, requests } = load({ update: UPDATE });
  const statuses = [];
  const progress = [];

  const result = await codePush.sync((s) => statuses.push(s), {}, (p) => progress.push(p));
  await tick();

  assert.strictEqual(result, SyncStatus.UPDATE_INSTALLED);
  assert.deepStrictEqual(statuses, [SyncStatus.CHECKING_FOR_UPDATE, SyncStatus.DOWNLOADING_PACKAGE,
    SyncStatus.INSTALLING_UPDATE, SyncStatus.UPDATE_INSTALLED]);
  assert.deepStrictEqual(progress, [{ receivedBytes: 5, totalBytes: 10 }]);
  assert.ok(calls.includes('download') && calls.includes('install'));
  assert.ok(!calls.includes('restartApplication'));
  const report = requests.find((r) => r.url.endsWith('/v1/report'));
  assert.deepStrictEqual(report.body.status, 'downloaded');
  assert.strictEqual(report.body.label, 'v2');
});

test('mandatory update installs immediately, after the status callback has fired', async () => {
  const { codePush, calls } = load({ update: Object.assign({}, UPDATE, { is_mandatory: true }) });
  let restartedBeforeStatus = null;

  await codePush.sync((s) => { if (s === SyncStatus.UPDATE_INSTALLED) restartedBeforeStatus = calls.includes('restartApplication'); });
  await tick();

  assert.strictEqual(restartedBeforeStatus, false);
  assert.ok(calls.includes('restartApplication'));
});

test('a previously failed bundle is ignored by default', async () => {
  const { codePush, calls } = load({ update: UPDATE, state: { failedHashes: [HASH] } });

  assert.strictEqual(await codePush.sync(), SyncStatus.UPDATE_IGNORED);
  assert.ok(!calls.includes('download'));
});

test('an update already downloaded and waiting for restart is not fetched again', async () => {
  const { codePush, calls } = load({ update: UPDATE, state: { pending: { packageHash: HASH, label: 'v2' } } });

  assert.strictEqual(await codePush.sync(), SyncStatus.UP_TO_DATE);
  assert.ok(!calls.includes('download'));
});

test('queued native reports are posted before checking', async () => {
  const { codePush, requests } = load({ reports: [{ deploymentKey: 'KEY', label: 'v1', status: 'failed' }] });

  await codePush.sync();

  assert.strictEqual(requests[0].url, 'https://push.test/codepush/v1/report');
  assert.deepStrictEqual(requests[0].body, { deployment_key: 'KEY', label: 'v1', status: 'failed', client_id: requests[0].body.client_id });
  assert.ok(requests[1].url.includes('/v1/update-check'));
});

test('server down: ERROR, errback called, nothing downloaded or staged', async () => {
  const { codePush, calls } = load({ update: UPDATE, fetchFails: true });
  let error = null;

  assert.strictEqual(await codePush.sync(null, null, null, (e) => { error = e; }), SyncStatus.ERROR);
  assert.match(String(error), /503/);
  assert.ok(!calls.includes('download') && !calls.includes('install'));
});

test('a second sync while one runs reports IN_PROGRESS', async () => {
  const { codePush } = load({ update: UPDATE });

  const first = codePush.sync();
  assert.strictEqual(await codePush.sync(), SyncStatus.IN_PROGRESS);
  await first;
});

test('callback style and promise style both work for getCurrentPackage', async () => {
  const active = { packageHash: HASH, label: 'v2', deploymentKey: 'KEY' };
  const { codePush } = load({ state: { active, firstRunHash: HASH } });

  const pkg = await codePush.getCurrentPackage();
  assert.strictEqual(pkg.label, 'v2');
  assert.strictEqual(pkg.isFirstRun, true);
  await new Promise((resolve) => codePush.getCurrentPackage((p) => { assert.strictEqual(p.label, 'v2'); resolve(); }));
});

test('reports survive the reload that follows an install: keepalive, no CORS preflight', async () => {
  const { codePush, requests } = load({ update: UPDATE });

  await codePush.sync();

  const report = requests.find((r) => r.url.endsWith('/v1/report'));
  assert.strictEqual(report.keepalive, true);
  // A JSON content type would force a preflight, which the reload cancels before the POST goes out.
  assert.strictEqual(report.headers['Content-Type'], undefined);
});

test('sync confirms the running bundle first, as CodePush does, so apps that only call sync keep updates', async () => {
  const { codePush, calls } = load();

  await codePush.sync();

  assert.ok(calls.includes('notifyApplicationReady'));
  // Before takeReports, so the "installed" report it queues goes out in the same sync.
  assert.ok(calls.indexOf('notifyApplicationReady') < calls.indexOf('takeReports'));
});

test('isFirstRun lasts the whole first run, even after the bundle is confirmed', async () => {
  const active = { packageHash: HASH, label: 'v2', deploymentKey: 'KEY' };

  const first = load({ state: { active, readyPending: false, firstRunHash: HASH } }).codePush;
  assert.strictEqual((await first.getCurrentPackage()).isFirstRun, true);

  const later = load({ state: { active, readyPending: true, firstRunHash: null } }).codePush;
  assert.strictEqual((await later.getCurrentPackage()).isFirstRun, false);
});

test('InstallMode.ON_NEXT_RESUME values match CodePush', () => {
  assert.deepStrictEqual(InstallMode, { IMMEDIATE: 0, ON_NEXT_RESTART: 1, ON_NEXT_RESUME: 2 });
});
