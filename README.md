# cordova-plugin-cipiko-push

Self-hosted replacement for Microsoft CodePush. It ships new web bundles (HTML, JS, CSS) to installed Cordova apps without a store release. Bundles are signed on your machine, stored on the Code Push server at `https://chipiko.tech/codepush`, and verified on the device before they run. A bundle that never confirms it booted is rolled back on the next launch.

Native code changes still need a store release. Target each release at the binary versions it fits.

## Requirements

- cordova-android 11 or newer, cordova-ios 7 or newer.
- iOS 14 or newer for updates to apply. Older iOS keeps running the bundled build.
- For the CLI: Node 18 or newer and the system `zip` (macOS or Linux).

## Install

```bash
cordova plugin add git+ssh://git@github.com/mahoho/cordova-plugin-cipiko-push.git
```

Then add to `config.xml`, with the deployment key of each platform's app:

```xml
<preference name="CipikoPushServerUrl" value="https://chipiko.tech/codepush" />
<preference name="CipikoPushPublicKey" value="BASE64 PUBLIC KEY FROM KEYGEN" />
<platform name="ios">
    <preference name="CipikoPushDeploymentKey" value="IOS DEPLOYMENT KEY" />
</platform>
<platform name="android">
    <preference name="CipikoPushDeploymentKey" value="ANDROID DEPLOYMENT KEY" />
</platform>
```

The plugin talks to the server with `fetch()`, so add the server to your Content Security Policy:

```html
<meta http-equiv="Content-Security-Policy" content="... connect-src 'self' https://chipiko.tech;">
```

The plugin sets `SwiftVersion` to 5 for iOS builds. If you serve iOS from a custom scheme (`<preference name="scheme" value="app" />`), put that preference inside `<platform name="ios">`: cordova-android only accepts http or https there and otherwise blocks its own bridge.

## Use it in the app

Call `sync` on every start. As in CodePush, reaching `sync` confirms that the running bundle booted; a bundle that crashes or white-screens before it gets there is rolled back on the next launch.

```js
document.addEventListener('deviceready', function () {
  codePush.sync();
});
```

If you drive updates yourself with `checkForUpdate` instead of `sync`, call `codePush.notifyApplicationReady()` once the app has booted, or every new bundle is rolled back.

`sync` checks for an update, downloads and verifies it, and installs it. Optional updates apply on the next restart and mandatory ones immediately, unless you pass other install modes:

```js
codePush.sync(function (status) {
  if (status === SyncStatus.UPDATE_INSTALLED) console.log('update installed');
}, {
  installMode: InstallMode.ON_NEXT_RESUME,
  minimumBackgroundDuration: 60,
  mandatoryInstallMode: InstallMode.IMMEDIATE
});
```

`checkForUpdate`, `getCurrentPackage`, `getPendingPackage` and `restartApplication` are there too. Every method takes CodePush's callbacks and also returns a Promise.

## One-time setup

The CLI ships inside this plugin, so run it from a Cordova project that has the plugin installed. `--no-install` stops npx from ever downloading a package of the same name from the public npm registry, which would receive your token and key path.

1. Generate a signing key. The private key signs every release; keep it out of git and give it to CI as a secret file.

   ```bash
   npx --no-install cipiko-push keygen ~/.cipiko-push-keys
   ```

   It prints the public key and also writes it to `cipiko-push-public.b64`.

2. In the Code Push UI, create one app per platform (for example `Poezd-iOS` and `Poezd-Android`) and paste the public key. Each app gets Staging and Production deployment keys; put them in `config.xml`.

3. In the UI, open CLI token, generate a token, and run the login command it shows:

   ```bash
   npx --no-install cipiko-push login https://chipiko.tech/codepush <token>
   ```

   In CI, set `CIPIKO_PUSH_SERVER`, `CIPIKO_PUSH_TOKEN` and `CIPIKO_PUSH_PRIVATE_KEY` (the path to the private key) instead.

## Releasing

Run from the Cordova project root (for Quasar, `src-cordova`), after building your web app:

```bash
npx --no-install cipiko-push release Poezd-iOS ios --private-key ~/.cipiko-push-keys/cipiko-push-private.pem
```

It runs `cordova prepare`, zips the platform's `www`, signs it and uploads it to Staging. Options:

- `-d Production`: another deployment.
- `-t "1.2.x"`: the binary versions this bundle fits. The default is the `version` in `config.xml`. Accepts versions and ranges such as `1.2.3`, `1.2.x` or `^1.2`.
- `--mandatory`: install immediately rather than on the next restart.
- `--rollout 25`: serve it to 25% of devices; the rest keep the previous release.
- `--description "Fixes checkout"`: shown in the UI and passed to the app.

Promote what you tested on Staging, or roll a deployment back to the release before its latest:

```bash
npx --no-install cipiko-push promote Poezd-iOS Staging Production
npx --no-install cipiko-push rollback Poezd-iOS -d Production
```

Both add a new release, so history is never rewritten. In the UI you can also disable a release; devices on it fall back to the release before it.

## Migrating from cordova-plugin-code-push

1. `cordova plugin rm cordova-plugin-code-push`, then add this plugin.
2. Replace `CodePushDeploymentKey` (and `CodePushServerURL` or `CodePushPublicKey`, if set) with the three `CipikoPush*` preferences above.
3. No JS changes: `codePush`, `InstallMode` and `SyncStatus` are the same globals with the same values.

Differences from CodePush: no diff updates (the whole `www` is downloaded), no `updateDialog` (build a prompt with `checkForUpdate`), and no `abortDownload`.
