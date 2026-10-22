/*
 * cordova-plugin-cipiko-push: CodePush-compatible JS API, shared by the Cordova
 * module (www/codePush.js) and the Capacitor entry (capacitor.mjs).
 *
 * Same globals and callback signatures as cordova-plugin-code-push; every method
 * also returns a Promise. Native does the download, verification and serving.
 *
 * No module syntax, so both a Cordova js-module and an ES module import can load
 * it: it leaves CipikoPushCore on the global object. create(native) takes the
 * platform's bridge, native(action, args, onProgress) returning a Promise.
 */
(function (root) {
  // Same values as cordova-plugin-code-push.
  var InstallMode = { IMMEDIATE: 0, ON_NEXT_RESTART: 1, ON_NEXT_RESUME: 2 };

  // Same values as cordova-plugin-code-push. AWAITING_USER_ACTION is never emitted (no update dialog).
  var SyncStatus = {
    UP_TO_DATE: 0,
    UPDATE_INSTALLED: 1,
    UPDATE_IGNORED: 2,
    ERROR: 3,
    IN_PROGRESS: 4,
    CHECKING_FOR_UPDATE: 5,
    AWAITING_USER_ACTION: 6,
    DOWNLOADING_PACKAGE: 7,
    INSTALLING_UPDATE: 8
  };

  var CLIENT_ID_KEY = 'cipikoPush.clientId';
  var FIELDS = ['appVersion', 'deploymentKey', 'description', 'isMandatory', 'label',
    'packageHash', 'packageSize', 'downloadUrl', 'signature'];

  // Callbacks for CodePush compatibility, the Promise for everyone else.
  function settle(promise, success, error) {
    if (!success && !error) return promise;
    return promise.then(function (v) {
      if (success) success(v);
      return v;
    }, function (e) {
      if (error) error(e); else throw e;
    });
  }

  function pick(src) {
    var out = {};
    FIELDS.forEach(function (f) { if (src[f] !== undefined) out[f] = src[f]; });
    return out;
  }

  function clientId() {
    var id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = window.crypto && window.crypto.randomUUID ? window.crypto.randomUUID()
        : 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
          var r = Math.random() * 16 | 0;
          return (c === 'x' ? r : (r & 3 | 8)).toString(16);
        });
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  }

  // Form-encoded bodies and only safelisted headers keep these CORS "simple requests":
  // no preflight, and keepalive lets a report finish even when an install reloads the page.
  function http(method, url, form) {
    return fetch(url, {
      method: method,
      headers: { Accept: 'application/json' },
      body: form ? new URLSearchParams(form) : undefined,
      keepalive: !!form
    }).then(function (res) {
      if (!res.ok) throw new Error('Code Push server returned HTTP ' + res.status);
      return res.status === 204 ? null : res.json();
    });
  }

  function base(info) {
    return String(info.serverUrl).replace(/\/+$/, '');
  }

  // The server this plugin is built for. CipikoPushServerUrl (config.xml) or serverUrl
  // (capacitor.config.json) points it at another one.
  var DEFAULT_SERVER_URL = 'https://chipiko.tech/codepush';

  function create(native) {
    function info() {
      return native('getInfo').then(function (i) {
        i.serverUrl = i.serverUrl || DEFAULT_SERVER_URL;
        return i;
      });
    }

    // ponytail: fire-and-forget; a lost report only skews the counters in the UI.
    function report(i, pkg, status) {
      return http('POST', base(i) + '/v1/report', {
        deployment_key: pkg.deploymentKey, label: pkg.label, status: status, client_id: clientId()
      }).catch(function () {});
    }

    // Native queues "installed" (first confirmed run) and "failed" (rolled back at launch).
    function flushReports(i) {
      return native('takeReports').then(function (reports) {
        return Promise.all((reports || []).map(function (r) { return report(i, r, r.status); }));
      });
    }

    var resumeArmed = false;
    function restartOnResume(minimumBackgroundSeconds) {
      if (resumeArmed) return;
      resumeArmed = true;
      var pausedAt = 0;
      document.addEventListener('pause', function () { pausedAt = Date.now(); });
      document.addEventListener('resume', function () {
        if (pausedAt && Date.now() - pausedAt >= minimumBackgroundSeconds * 1000) native('restartApplication');
      });
    }

    function LocalPackage(data, state) {
      var self = this;
      FIELDS.forEach(function (f) { if (data[f] !== undefined) self[f] = data[f]; });
      // Native records the bundle promoted this launch; CodePush keeps isFirstRun true after notifyApplicationReady.
      this.isFirstRun = !!(state && state.firstRunHash && state.firstRunHash === data.packageHash);
      this.failedInstall = !!(state && state.failedHashes.indexOf(data.packageHash) !== -1);
    }

    LocalPackage.prototype.install = function (success, error, options) {
      var mode = options && options.installMode !== undefined ? options.installMode : InstallMode.ON_NEXT_RESTART;
      var minBackground = (options && options.minimumBackgroundDuration) || 0;
      return settle(native('install', [pick(this)]).then(function () {
        // Deferred so sync's UPDATE_INSTALLED callback runs before the page goes away.
        if (mode === InstallMode.IMMEDIATE) setTimeout(function () { native('restartApplication'); }, 0);
        else if (mode === InstallMode.ON_NEXT_RESUME) restartOnResume(minBackground);
        return mode;
      }), success, error);
    };

    function RemotePackage(data, failedInstall) {
      var self = this;
      FIELDS.forEach(function (f) { if (data[f] !== undefined) self[f] = data[f]; });
      this.failedInstall = !!failedInstall;
      this.isFirstRun = false;
    }

    RemotePackage.prototype.download = function (success, error, progress) {
      var pkg = this;
      return settle(native('download', [pick(pkg)], progress).then(function () {
        return info();
      }).then(function (i) {
        report(i, pkg, 'downloaded');
        return new LocalPackage(pick(pkg), i.state);
      }), success, error);
    };

    function checkForUpdate(deploymentKey) {
      return info().then(function (i) {
        var key = deploymentKey || i.deploymentKey;
        if (!key) throw new Error('Code Push deployment key is not configured');
        var current = i.state.active;
        var query = 'deployment_key=' + encodeURIComponent(key) +
          '&app_version=' + encodeURIComponent(i.appVersion) +
          '&package_hash=' + encodeURIComponent(current ? current.packageHash : '') +
          '&client_id=' + encodeURIComponent(clientId());
        return http('GET', base(i) + '/v1/update-check?' + query).then(function (body) {
          var u = body && body.update;
          // Already downloaded and waiting for a restart: nothing new to fetch.
          if (!u || (i.state.pending && i.state.pending.packageHash === u.package_hash)) return null;
          return new RemotePackage({
            appVersion: i.appVersion, deploymentKey: key, description: u.description || '',
            isMandatory: !!u.is_mandatory, label: u.label, packageHash: u.package_hash,
            packageSize: u.package_size, downloadUrl: u.download_url, signature: u.signature
          }, i.state.failedHashes.indexOf(u.package_hash) !== -1);
        });
      });
    }

    var syncing = false;

    function sync(syncCallback, syncOptions, downloadProgress, syncErrback) {
      var o = syncOptions || {};
      var installMode = o.installMode !== undefined ? o.installMode : InstallMode.ON_NEXT_RESTART;
      var mandatoryMode = o.mandatoryInstallMode !== undefined ? o.mandatoryInstallMode : InstallMode.IMMEDIATE;
      var ignoreFailed = o.ignoreFailedUpdates !== undefined ? o.ignoreFailedUpdates : true;
      var status = function (s) { if (syncCallback) syncCallback(s); return s; };

      if (syncing) return Promise.resolve(status(SyncStatus.IN_PROGRESS));
      syncing = true;
      status(SyncStatus.CHECKING_FOR_UPDATE);

      // Like CodePush, reaching sync counts as a successful boot: apps that only call
      // sync never need notifyApplicationReady, and a bundle that dies earlier still rolls back.
      return native('notifyApplicationReady')
        .then(info)
        .then(flushReports)
        .then(function () { return checkForUpdate(o.deploymentKey); })
        .then(function (remote) {
          if (!remote) return SyncStatus.UP_TO_DATE;
          if (remote.failedInstall && ignoreFailed) return SyncStatus.UPDATE_IGNORED;
          status(SyncStatus.DOWNLOADING_PACKAGE);
          return remote.download(null, null, downloadProgress).then(function (local) {
            status(SyncStatus.INSTALLING_UPDATE);
            return local.install(null, null, {
              installMode: remote.isMandatory ? mandatoryMode : installMode,
              minimumBackgroundDuration: o.minimumBackgroundDuration || 0
            });
          }).then(function () { return SyncStatus.UPDATE_INSTALLED; });
        })
        .then(function (s) {
          syncing = false;
          return status(s);
        }, function (e) {
          syncing = false;
          status(SyncStatus.ERROR);
          if (syncErrback) syncErrback(e);
          return SyncStatus.ERROR;
        });
    }

    return {
      sync: sync,
      checkForUpdate: function (success, error, deploymentKey) {
        return settle(checkForUpdate(deploymentKey), success, error);
      },
      getCurrentPackage: function (success, error) {
        return settle(info().then(function (i) {
          return i.state.active ? new LocalPackage(i.state.active, i.state) : null;
        }), success, error);
      },
      getPendingPackage: function (success, error) {
        return settle(info().then(function (i) {
          return i.state.pending ? new LocalPackage(i.state.pending, i.state) : null;
        }), success, error);
      },
      notifyApplicationReady: function (success, error) {
        return settle(native('notifyApplicationReady').then(function () {
          info().then(flushReports).catch(function () {});
        }), success, error);
      },
      restartApplication: function (success, error) {
        return settle(native('restartApplication'), success, error);
      }
    };
  }

  root.CipikoPushCore = { create: create, InstallMode: InstallMode, SyncStatus: SyncStatus };
})(typeof globalThis !== 'undefined' ? globalThis : window);
