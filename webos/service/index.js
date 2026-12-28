'use strict';
// webOS JS service entry. Starts the local bridge server and tells the app which port it uses.

var Service = require('webos-service');
var bridge = require('./lib/server');
var fs = require('fs');
var os = require('os');
var path = require('path');

// A writable place for alert history and clips: Developer Mode storage first, then home, then tmp.
function dataDir() {
  var tries = ['/media/developer/temp/mytcam', path.join(process.env.HOME || os.homedir() || '/tmp', '.mytcam'), path.join(os.tmpdir(), 'mytcam')];
  for (var i = 0; i < tries.length; i++) {
    try {
      if (!fs.existsSync(tries[i])) fs.mkdirSync(tries[i]);
      fs.accessSync(tries[i], fs.W_OK);
      return tries[i];
    } catch (e) { /* try the next one */ }
  }
  return null;
}
var DATA_DIR = dataDir();

var SERVICE_ID = 'com.mytcam.app.service';
var PREFERRED_PORT = 8723;

var service = new Service(SERVICE_ID);
var serverPromise = null;
var keepAlive = null;

function log() {
  try { console.log.apply(console, ['[myTcam]'].concat([].slice.call(arguments))); } catch (e) { /* ignore */ }
}

function ensureServer() {
  if (serverPromise) return serverPromise;
  serverPromise = bridge.createServer({ host: '127.0.0.1', port: PREFERRED_PORT, log: log, dataDir: DATA_DIR })
    .catch(function () { return bridge.createServer({ host: '127.0.0.1', port: 0, log: log, dataDir: DATA_DIR }); })
    .then(function (s) {
      log('bridge listening on', s.port);
      // Keep the service process alive while the app is in use.
      if (!keepAlive && service.activityManager) {
        service.activityManager.create('mytcam-keepalive', function (activity) { keepAlive = activity; });
      }
      return s;
    });
  serverPromise.catch(function () { serverPromise = null; });
  return serverPromise;
}

service.register('start', function (message) {
  ensureServer().then(function (s) {
    message.respond({ returnValue: true, port: s.port, version: bridge.VERSION });
    // For subscriptions the call stays open, which also keeps the service running.
  }, function (err) {
    message.respond({ returnValue: false, errorText: String(err && err.message || err) });
  });
}, function () {
  // subscription cancelled (app closed): let the service idle out
  if (keepAlive && service.activityManager) {
    service.activityManager.complete(keepAlive, function () {});
    keepAlive = null;
  }
});

service.register('ping', function (message) {
  message.respond({ returnValue: true, version: bridge.VERSION });
});
