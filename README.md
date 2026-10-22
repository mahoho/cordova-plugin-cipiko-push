# cordova-plugin-cipiko-push

Self-hosted replacement for Microsoft CodePush. It ships new web bundles (HTML, JS, CSS) to installed Cordova and Capacitor apps without a store release. Bundles are signed on your machine, stored on the Code Push server at `https://chipiko.tech/codepush`, and verified on the device before they run. A bundle that never confirms it booted is rolled back on the next launch.

Native code changes still need a store release. Target each release at the binary versions it fits.

## Requirements

- cordova-android 11 or newer, cordova-ios 7 or newer.
- iOS 14 or newer for updates to apply. Older iOS keeps running the bundled build.
- For the CLI: Node 18 or newer and the system `zip` (macOS or Linux).

## Install

```bash
cordova plugin add cordova-plugin-cipiko-push
```

Then add to `config.xml`, with the deployment key of each platform's app:

```xml
<preference name="CipikoPushPublicKey" value="BASE64 PUBLIC KEY FROM KEYGEN" />
<platform name="ios">
    <preference name="CipikoPushDeploymentKey" value="IOS DEPLOYMENT KEY" />
</platform>
<platform name="android">
    <preference name="CipikoPushDeploymentKey" value="ANDROID DEPLOYMENT KEY" />
</platform>
```

The plugin talks to `https://chipiko.tech/codepush`. To use another Code Push server, add `<preference name="CipikoPushServerUrl" value="https://your.server/codepush" />`.

It talks to the server with `fetch()`, so add the server to your Content Security Policy:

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

1. Once per machine: in the Code Push UI, open CLI token, generate a token, and run the login command it shows:

   ```bash
   npx --no-install cipiko-push login <token>
   ```

   For another server, put its URL after the token.

2. Once per app: create the project, its platform apps and the signing key in one step:

   ```bash
   npx --no-install cipiko-push setup Poezd --platforms ios,android --tags client:poezd
   ```

   This creates project `Poezd` with apps `Poezd-iOS` and `Poezd-Android` (each with Staging and Production), and a signing key in `~/.cipiko-push-keys/poezd/`. It prints JSON with the public key and every deployment key, and saves the same JSON there as `deployment-keys.json`. Put the public key and the Production keys in `config.xml`. Re-running it is safe: existing apps are reused and a missing platform is added. Use `--platforms ios` or `--platforms android` for a single-platform app.

   The private key signs every release: keep it out of git, back it up, and give it to CI as a secret file.

In CI, set `CIPIKO_PUSH_TOKEN` and `CIPIKO_PUSH_PRIVATE_KEY` (the path to the private key) instead of logging in, and `CIPIKO_PUSH_SERVER` for another server.

## Capacitor

Capacitor 8 apps on Swift Package Manager use the same package (it carries a Capacitor plugin next to the Cordova one). Install it where the Capacitor dependencies live (for Quasar, `src-capacitor`), then `npx cap sync`:

```bash
npm install cordova-plugin-cipiko-push
```

Settings go in `capacitor.config.json`:

```json
"plugins": {
  "CipikoPush": {
    "publicKey": "BASE64 PUBLIC KEY",
    "iosDeploymentKey": "IOS DEPLOYMENT KEY",
    "androidDeploymentKey": "ANDROID DEPLOYMENT KEY"
  }
}
```

Add `"serverUrl"` there to use another Code Push server.

The API is the same, imported rather than global, and there is no `deviceready` to wait for:

```js
import { codePush, InstallMode } from 'cordova-plugin-cipiko-push/capacitor.mjs'

codePush.sync(null, { installMode: InstallMode.IMMEDIATE })
```

`cipiko-push release` works from the Capacitor project root too: it runs `cap copy` instead of `cordova prepare` and takes the default target version from the native project (`versionName`, `MARKETING_VERSION`). The bundle is served by Capacitor itself from the same origin, so storage survives updates. The iOS side unzips with Apple's Compression framework (SSZipArchive's Swift package needs iOS 15.5).

## Releasing

Run from the Cordova project root (for Quasar, `src-cordova`; for Capacitor, see above), after building your web app:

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
