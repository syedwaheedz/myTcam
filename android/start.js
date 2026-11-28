'use strict';
// Android launcher: started by the APK with a bundled static Node binary.
// Android has no /etc/resolv.conf and restricts interface listing, so patch those
// before loading the normal myTcam bridge (same code as the webOS service).
var path = require('path');
var dns = require('dns');
var net = require('net');
var os = require('os');

var servers = (process.env.MYTCAM_DNS || '').split(',').map(function (s) { return s.trim(); })
  .filter(function (s) { return net.isIPv4(s) || /^[0-9.]+:[0-9]+$/.test(s); }).concat(['8.8.8.8', '1.1.1.1']);
var resolver = new dns.Resolver();
try { resolver.setServers(servers); } catch (e) { /* keep defaults */ }
var origLookup = dns.lookup;

dns.lookup = function (host, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  if (typeof opts === 'number') opts = { family: opts };
  opts = opts || {};
  function reply(addr) {
    var fam = net.isIP(addr) || 4;
    if (opts.all) cb(null, [{ address: addr, family: fam }]); else cb(null, addr, fam);
  }
  if (!host || host === 'localhost') return process.nextTick(reply, '127.0.0.1');
  if (net.isIP(host)) return process.nextTick(reply, host);
  resolver.resolve4(host, function (err, addrs) {
    if (!err && addrs && addrs.length) return reply(addrs[0]);
    origLookup.call(dns, host, opts, cb);
  });
};

var origIfaces = os.networkInterfaces;
os.networkInterfaces = function () { try { return origIfaces.call(os); } catch (e) { return {}; } };

process.on('uncaughtException', function (e) { console.log('uncaught: ' + (e && e.stack || e)); });

var root = path.join(__dirname, '..');
process.argv = [process.argv[0], path.join(root, 'tools', 'bridge.js'),
  '--host', '127.0.0.1', '--port', process.env.MYTCAM_PORT || '8723'];
console.log('myTcam Android launcher: node ' + process.version + ' ' + process.arch + ', dns ' + servers.join(','));
require(path.join(root, 'tools', 'bridge.js'));
