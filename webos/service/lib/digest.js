'use strict';
// HTTP/RTSP Digest + Basic authentication helper.
// Dahua / CP Plus devices use Digest (MD5, qop=auth) for both RTSP and CGI.

var crypto = require('crypto');

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

function parseChallenge(header) {
  if (!header) return null;
  // A response may carry several WWW-Authenticate headers; prefer Digest.
  var headers = Array.isArray(header) ? header : [header];
  var chosen = null;
  for (var i = 0; i < headers.length; i++) {
    if (/^\s*digest/i.test(headers[i])) { chosen = headers[i]; break; }
  }
  if (!chosen) chosen = headers[0];
  var m = /^\s*(\w+)\s*(.*)$/.exec(chosen);
  if (!m) return null;
  var scheme = m[1].toLowerCase();
  var params = {};
  var re = /(\w+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/g;
  var p;
  while ((p = re.exec(m[2])) !== null) {
    params[p[1].toLowerCase()] = p[2] !== undefined ? p[2] : p[3];
  }
  return { scheme: scheme, params: params };
}

function Auth(user, pass) {
  this.user = user || '';
  this.pass = pass || '';
  this.challenge = null;
  this.nc = 0;
}

Auth.prototype.setChallenge = function (header) {
  var c = parseChallenge(header);
  if (!c) return false;
  this.challenge = c;
  this.nc = 0;
  return true;
};

Auth.prototype.hasChallenge = function () {
  return !!this.challenge;
};

// method: "GET", "DESCRIBE"...; uri: request-uri as sent on the request line
Auth.prototype.header = function (method, uri) {
  var c = this.challenge;
  if (!c) return null;
  if (c.scheme === 'basic') {
    return 'Basic ' + Buffer.from(this.user + ':' + this.pass).toString('base64');
  }
  var p = c.params;
  var algorithm = (p.algorithm || 'MD5');
  var ha1 = md5(this.user + ':' + p.realm + ':' + this.pass);
  var cnonce = crypto.randomBytes(8).toString('hex');
  if (/md5-sess/i.test(algorithm)) ha1 = md5(ha1 + ':' + p.nonce + ':' + cnonce);
  var ha2 = md5(method + ':' + uri);
  var qop = null;
  if (p.qop) {
    var opts = p.qop.split(',').map(function (s) { return s.trim(); });
    qop = opts.indexOf('auth') >= 0 ? 'auth' : opts[0];
  }
  var parts = [
    'username="' + this.user + '"',
    'realm="' + p.realm + '"',
    'nonce="' + p.nonce + '"',
    'uri="' + uri + '"'
  ];
  var response;
  if (qop) {
    this.nc += 1;
    var nc = ('00000000' + this.nc.toString(16)).slice(-8);
    response = md5(ha1 + ':' + p.nonce + ':' + nc + ':' + cnonce + ':' + qop + ':' + ha2);
    parts.push('qop=' + qop, 'nc=' + nc, 'cnonce="' + cnonce + '"');
  } else {
    response = md5(ha1 + ':' + p.nonce + ':' + ha2);
  }
  parts.push('response="' + response + '"');
  if (p.opaque) parts.push('opaque="' + p.opaque + '"');
  if (p.algorithm) parts.push('algorithm=' + p.algorithm);
  return 'Digest ' + parts.join(', ');
};

module.exports = { Auth: Auth, parseChallenge: parseChallenge, md5: md5 };
