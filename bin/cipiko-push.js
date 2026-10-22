#!/usr/bin/env node
'use strict';
/*
 * cipiko-push: release Cordova and Capacitor web bundles to a Cipiko Code Push server.
 * Zero npm deps: Node crypto + fetch, system `zip` (macOS/Linux).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const CONFIG = path.join(os.homedir(), '.cipiko-push.json');
// The server the plugin talks to unless an app or CIPIKO_PUSH_SERVER names another.
const DEFAULT_SERVER = 'https://chipiko.tech/codepush';

const USAGE = `Usage:
  cipiko-push login <token> [server]
  cipiko-push keygen [dir]
  cipiko-push setup <project> [--platforms ios,android] [--tags a,b] [--keys-dir path]
  cipiko-push release <app> <platform> [-d Staging] [-t <range>] [--mandatory] [--rollout N]
                      [--description text] [--private-key path]
  cipiko-push promote <app> <from> <to> [--rollout N]
  cipiko-push rollback <app> [-d Production] [--label vN]`;

const ALIASES = { d: 'deployment', t: 'target' };
const FLAGS = new Set(['mandatory']);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = /^--?(.+)$/.exec(argv[i]);
    if (!m) { out._.push(argv[i]); continue; }
    const key = ALIASES[m[1]] || m[1];
    if (FLAGS.has(key)) { out[key] = true; continue; }
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${argv[i]}`);
    out[key] = argv[++i];
  }
  return out;
}

/** ECDSA P-256 / SHA-256, DER, base64, over the lowercase hex sha256 of the zip. */
function sign(sha256Hex, privateKeyPem) {
  return crypto.sign('sha256', Buffer.from(sha256Hex, 'utf8'), privateKeyPem).toString('base64');
}

const WWW = {
  cordova: { ios: 'platforms/ios/www', android: 'platforms/android/app/src/main/assets/www' },
  capacitor: { ios: 'ios/App/App/public', android: 'android/app/src/main/assets/public' },
};

function wwwDir(platform, kind = 'cordova') {
  const dir = WWW[kind][platform];
  if (!dir) throw new Error(`Platform must be ios or android, got "${platform}"`);
  return dir;
}

function configVersion(configXml) {
  const m = /<widget\b[^>]*\bversion="([^"]+)"/.exec(configXml);
  if (!m) throw new Error('No version on <widget> in config.xml; pass -t');
  return m[1];
}

/** The binary version a Capacitor native project reports to the server (versionName / MARKETING_VERSION). */
function nativeVersion(platform, text) {
  const m = (platform === 'ios' ? /MARKETING_VERSION = "?([^";]+)"?;/ : /versionName\s+"([^"]+)"/).exec(text);
  if (!m) throw new Error(`No ${platform === 'ios' ? 'MARKETING_VERSION' : 'versionName'} in the ${platform} project; pass -t`);
  return m[1];
}

const NATIVE_VERSION_FILE = { ios: 'ios/App/App.xcodeproj/project.pbxproj', android: 'android/app/build.gradle' };

/** Cordova (config.xml) or Capacitor (capacitor.config.json) project in the current directory. */
function projectKind() {
  if (fs.existsSync('config.xml')) return 'cordova';
  if (fs.existsSync('capacitor.config.json')) return 'capacitor';
  throw new Error('Run this in the Cordova or Capacitor project root (no config.xml or capacitor.config.json here)');
}

function loadConfig() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) { /* not logged in */ }
  const server = process.env.CIPIKO_PUSH_SERVER || file.server || DEFAULT_SERVER;
  const token = process.env.CIPIKO_PUSH_TOKEN || file.token;
  if (!token) throw new Error('Not logged in. Run: cipiko-push login <token>');
  return { server: server.replace(/\/+$/, ''), token };
}

async function call(method, urlPath, body) {
  const { server, token } = loadConfig();
  const isForm = body instanceof FormData;
  const res = await fetch(server + urlPath, {
    method,
    headers: Object.assign(
      { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      isForm ? {} : { 'Content-Type': 'application/json' }
    ),
    body: isForm ? body : JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const first = data.errors ? Object.values(data.errors)[0][0] : null;
    throw new Error(first || data.message || `HTTP ${res.status}`);
  }
  return data;
}

/** login <token> [server]; the older login <server> <token> still works. */
function loginArgs(args) {
  const [a, b] = args._;
  const [token, server] = /^https?:\/\//i.test(a || '') ? [b, a] : [a, b];
  if (!token) throw new Error(USAGE);
  return server ? { server: server.replace(/\/+$/, ''), token } : { token };
}

function login(args) {
  fs.writeFileSync(CONFIG, JSON.stringify(loginArgs(args), null, 2), { mode: 0o600 });
  console.log(`Saved to ${CONFIG}`);
}

/** Base64 DER SPKI public key (what the server and config.xml take) for a PEM private key. */
function publicKeyOf(privateKeyPem) {
  return crypto.createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' }).toString('base64');
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function keygen(dir = '.', log = console.log) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyPath = path.join(dir, 'cipiko-push-private.pem');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  // wx: never overwrite an existing key; losing it means re-keying every installed app.
  fs.writeFileSync(keyPath, pem, { mode: 0o600, flag: 'wx' });
  const pub = publicKeyOf(pem);
  fs.writeFileSync(path.join(dir, 'cipiko-push-public.b64'), pub + '\n');
  log(`Private key: ${keyPath} (keep it secret, never commit it)`);
  log(`Public key, for the app's form in the UI and CipikoPushPublicKey in config.xml:\n${pub}`);
  return pub;
}

/**
 * Creates (or reuses) the project and its platform apps on the server, generating the
 * project's signing key on first run. Prints JSON only, so scripts and agents can read it;
 * the same JSON is saved as deployment-keys.json next to the key.
 */
async function setup(args) {
  const [project] = args._;
  if (!project) throw new Error(USAGE);
  const list = (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean);
  const platforms = list(args.platforms || 'ios,android').map((p) => p.toLowerCase());
  const dir = args['keys-dir'] || path.join(os.homedir(), '.cipiko-push-keys', slug(project));
  const keyPath = path.join(dir, 'cipiko-push-private.pem');
  if (!fs.existsSync(keyPath)) keygen(dir, console.error);
  const publicKey = publicKeyOf(fs.readFileSync(keyPath, 'utf8'));

  const r = await call('POST', '/cli/setup', {
    project, platforms, public_key: publicKey, tags: args.tags ? list(args.tags) : undefined,
  });
  const result = {
    server: loadConfig().server, project: r.project.name, privateKey: keyPath, publicKey, apps: r.apps,
  };
  fs.writeFileSync(path.join(dir, 'deployment-keys.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
}

async function release(args) {
  const [app, platform] = args._;
  if (!app || !platform) throw new Error(USAGE);
  const kind = projectKind();
  const www = wwwDir(platform, kind);
  const keyPath = args['private-key'] || process.env.CIPIKO_PUSH_PRIVATE_KEY;
  if (!keyPath) throw new Error('Pass --private-key or set CIPIKO_PUSH_PRIVATE_KEY');
  const privateKey = fs.readFileSync(keyPath, 'utf8');
  const target = args.target || (kind === 'cordova'
    ? configVersion(fs.readFileSync('config.xml', 'utf8'))
    : nativeVersion(platform, fs.readFileSync(NATIVE_VERSION_FILE[platform], 'utf8')));
  const deployment = args.deployment || 'Staging';

  if (kind === 'cordova') execFileSync('cordova', ['prepare', platform], { stdio: 'inherit' });
  else execFileSync('npx', ['--no-install', 'cap', 'copy', platform], { stdio: 'inherit' });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cipiko-push-'));
  const zipPath = path.join(tmp, 'bundle.zip');
  try {
    // Zip the contents of www so index.html sits at the root; the server rejects anything else.
    execFileSync('zip', ['-r', '-X', '-q', zipPath, '.', '-x', '*.DS_Store'], { cwd: www, stdio: 'inherit' });
    const bytes = fs.readFileSync(zipPath);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    const form = new FormData();
    form.append('bundle', new Blob([bytes], { type: 'application/zip' }), 'bundle.zip');
    form.append('signature', sign(sha256, privateKey));
    form.append('target_binary_version', target);
    form.append('platform', platform); // the server refuses a bundle built for the other platform
    form.append('is_mandatory', args.mandatory ? '1' : '0');
    form.append('rollout', String(args.rollout || 100));
    if (args.description) form.append('description', args.description);

    console.log(`Uploading ${(bytes.length / 1048576).toFixed(1)}MB to ${app} ${deployment} (target ${target})...`);
    const r = await call('POST', `/cli/apps/${encodeURIComponent(app)}/deployments/${encodeURIComponent(deployment)}/releases`, form);
    console.log(`Released ${r.label} to ${app} ${deployment}.`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function promote(args) {
  const [app, from, to] = args._;
  if (!app || !from || !to) throw new Error(USAGE);
  const r = await call('POST', `/cli/apps/${encodeURIComponent(app)}/promote`,
    { from, to, rollout: args.rollout ? Number(args.rollout) : null });
  console.log(`Promoted ${from} to ${to} as ${r.label}.`);
}

async function rollback(args) {
  const [app] = args._;
  if (!app) throw new Error(USAGE);
  const deployment = args.deployment || 'Production';
  const r = await call('POST',
    `/cli/apps/${encodeURIComponent(app)}/deployments/${encodeURIComponent(deployment)}/rollback`,
    { label: args.label || null });
  console.log(`Rolled back ${app} ${deployment}: ${r.label} serves the earlier bundle.`);
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const args = parseArgs(rest);
  switch (cmd) {
    case 'login': return login(args);
    case 'keygen': return keygen(args._[0]);
    case 'setup': return setup(args);
    case 'release': return release(args);
    case 'promote': return promote(args);
    case 'rollback': return rollback(args);
    default:
      console.log(USAGE);
      process.exitCode = cmd ? 1 : 0;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => { console.error(`Error: ${e.message}`); process.exit(1); });
}

module.exports = { parseArgs, loginArgs, sign, wwwDir, configVersion, nativeVersion, slug, publicKeyOf };
