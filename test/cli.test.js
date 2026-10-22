const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { parseArgs, loginArgs, sign, wwwDir, configVersion, nativeVersion, slug, publicKeyOf } = require('../bin/cipiko-push.js');

test('signatures verify against the public key the way the server and devices check them', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const sha = crypto.createHash('sha256').update('bundle').digest('hex');
  const sig = Buffer.from(sign(sha, privateKey.export({ type: 'pkcs8', format: 'pem' })), 'base64');
  const other = crypto.createHash('sha256').update('other').digest('hex');

  assert.ok(crypto.verify('sha256', Buffer.from(sha, 'utf8'), publicKey, sig));
  assert.ok(!crypto.verify('sha256', Buffer.from(other, 'utf8'), publicKey, sig));
});

test('parses positionals, short aliases, flags and values', () => {
  assert.deepStrictEqual(
    parseArgs(['Demo-iOS', 'ios', '-d', 'Production', '-t', '1.2.x', '--mandatory', '--rollout', '25']),
    { _: ['Demo-iOS', 'ios'], deployment: 'Production', target: '1.2.x', mandatory: true, rollout: '25' }
  );
  assert.throws(() => parseArgs(['--rollout']), /Missing value for --rollout/);
});

test('maps platforms to their prepared www dirs', () => {
  assert.strictEqual(wwwDir('ios'), 'platforms/ios/www');
  assert.strictEqual(wwwDir('android'), 'platforms/android/app/src/main/assets/www');
  assert.throws(() => wwwDir('windows'), /ios or android/);
  assert.strictEqual(wwwDir('ios', 'capacitor'), 'ios/App/App/public');
  assert.strictEqual(wwwDir('android', 'capacitor'), 'android/app/src/main/assets/public');
});

test('reads the Capacitor binary version from each native project', () => {
  assert.strictEqual(nativeVersion('android', 'versionCode 10003\n        versionName "1.0.3"'), '1.0.3');
  assert.strictEqual(nativeVersion('ios', 'CURRENT_PROJECT_VERSION = 4;\n\t\t\t\tMARKETING_VERSION = 1.0.3;'), '1.0.3');
  assert.throws(() => nativeVersion('ios', ''), /pass -t/);
});

test('reads the widget version, not the xml declaration version', () => {
  const xml = '<?xml version="1.0" encoding="utf-8"?>\n<widget id="tech.x" version="1.4.2" xmlns="http://www.w3.org/ns/widgets">';
  assert.strictEqual(configVersion(xml), '1.4.2');
  assert.throws(() => configVersion('<widget id="x">'), /pass -t/);
});

test('project names become key folder names', () => {
  assert.strictEqual(slug('Poezd'), 'poezd');
  assert.strictEqual(slug('My App.v2'), 'my-app-v2');
});

test('the public key is derived from the private key in the format the server expects', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const expected = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  assert.strictEqual(publicKeyOf(privateKey.export({ type: 'pkcs8', format: 'pem' })), expected);
});

test('login takes the token alone, with an optional server in either position', () => {
  assert.deepStrictEqual(loginArgs(parseArgs(['TOKEN'])), { token: 'TOKEN' });
  assert.deepStrictEqual(loginArgs(parseArgs(['TOKEN', 'https://push.test/codepush/'])), { server: 'https://push.test/codepush', token: 'TOKEN' });
  assert.deepStrictEqual(loginArgs(parseArgs(['https://push.test/codepush', 'TOKEN'])), { server: 'https://push.test/codepush', token: 'TOKEN' });
  assert.throws(() => loginArgs(parseArgs([])));
});
