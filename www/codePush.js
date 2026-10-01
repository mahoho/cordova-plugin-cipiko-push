/*
 * cordova-plugin-cipiko-push: the Cordova bridge for www/core.js.
 */
var exec = require('cordova/exec');
require('./core');

var SERVICE = 'CipikoPush';

function native(action, args, onProgress) {
  return new Promise(function (resolve, reject) {
    exec(function (r) {
      if (r && r.progress) {
        if (onProgress) onProgress({ receivedBytes: r.receivedBytes, totalBytes: r.totalBytes });
        return;
      }
      resolve(r);
    }, function (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
    }, SERVICE, action, args || []);
  });
}

module.exports = CipikoPushCore.create(native);
