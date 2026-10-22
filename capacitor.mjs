/*
 * cordova-plugin-cipiko-push for Capacitor: the same codePush, InstallMode and
 * SyncStatus as the Cordova plugin, as ES exports.
 *
 *   import { codePush, InstallMode } from 'cordova-plugin-cipiko-push/capacitor.mjs'
 *
 * Settings live in capacitor.config.json under plugins.CipikoPush: publicKey,
 * iosDeploymentKey and androidDeploymentKey, plus serverUrl for another server.
 */
import './www/core.js';

var plugin;

// Through window.Capacitor rather than an import of @capacitor/core: a linked
// (file:) install resolves imports from this folder, where @capacitor/core is not.
function nativePlugin() {
  if (!plugin) plugin = window.Capacitor.registerPlugin('CipikoPush');
  return plugin;
}

function native(action, args, onProgress) {
  var p = nativePlugin();
  var options = args && args[0] ? { pkg: args[0] } : {};
  var listening = action === 'download' && onProgress
    ? Promise.resolve(p.addListener('downloadProgress', onProgress))
    : Promise.resolve(null);
  return listening.then(function (listener) {
    var done = function () { if (listener) listener.remove(); };
    return p[action](options).then(function (r) {
      done();
      // Capacitor resolves objects only, so the report queue comes wrapped.
      return action === 'takeReports' ? r.reports : r;
    }, function (e) {
      done();
      throw e;
    });
  });
}

var core = globalThis.CipikoPushCore;

export var codePush = core.create(native);
export var InstallMode = core.InstallMode;
export var SyncStatus = core.SyncStatus;
