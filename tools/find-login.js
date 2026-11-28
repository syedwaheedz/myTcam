#!/usr/bin/env node
/* Offline login-formula finder for a Dahua/CP Plus DVR (InstaOn SDK login).
   Recovers how the DVR derives its 64-hex login hash from the password, using real
   login exchanges captured from gCMOB (see tools/pcap-trace.js). The password is used
   only locally and is never printed or sent; the output is the formula STRUCTURE only.

   The samples file (a JSON array of {user, realm, random, hash}) is produced from a
   capture and is NOT committed, because it is tied to one DVR. Default path:
     webos/service/lib/p2p/login-samples.json

   Run:  node tools/find-login.js [samples.json]
         MYTCAM_PASS=yourpassword node tools/find-login.js [samples.json]
*/
'use strict';
var crypto = require('crypto');
var fs = require('fs'), path = require('path'), readline = require('readline');

function mk(alg, up) { return function (s) { var h = crypto.createHash(alg).update(s, 'latin1').digest('hex'); return up ? h.toUpperCase() : h; }; }
var MD5U = mk('md5', 1), MD5L = mk('md5', 0), SHA256U = mk('sha256', 1), SHA256L = mk('sha256', 0), SHA1U = mk('sha1', 1), SHA1L = mk('sha1', 0);
function gen1(pass) { var m = crypto.createHash('md5').update(pass, 'latin1').digest(), o = ''; for (var i = 0; i < 8; i++) { var n = (m[2 * i] + m[2 * i + 1]) % 62; o += String.fromCharCode(n < 10 ? 48 + n : n < 36 ? 55 + n : 61 + n); } return o; }

// Candidate "inner" values derived from the password (+realm), in several hash flavours.
function innerBlocks(u, p, Rfull, Rhex) {
  var b = {};
  b['p'] = p;
  b['gen1'] = gen1(p);
  var realms = { Rfull: Rfull, Rhex: Rhex, Rempty: '' };
  [['MD5', MD5U], ['md5', MD5L], ['SHA256', SHA256U], ['sha256', SHA256L], ['SHA1', SHA1U], ['sha1', SHA1L]].forEach(function (hh) {
    var name = hh[0], H = hh[1];
    b[name + '(p)'] = H(p);
    b[name + '(u:p)'] = H(u + ':' + p);
    Object.keys(realms).forEach(function (rn) {
      b[name + '(u:' + rn + ':p)'] = H(u + ':' + realms[rn] + ':' + p);
      b[name + '(' + rn + ':p)'] = H(realms[rn] + ':' + p);
      b[name + '(p:' + rn + ')'] = H(p + ':' + realms[rn]);
    });
    b[name + '(' + name + '(p))'] = H(H(p));
  });
  return b;
}
// Outer building blocks available to the composition (u, random, realm forms, and each inner).
function allBlocks(s, p) {
  var Rhex = s.realm.replace(/^Login to /, '');
  var b = { u: s.user, N: s.random, Rfull: s.realm, Rhex: Rhex };
  var inner = innerBlocks(s.user, p, s.realm, Rhex);
  Object.keys(inner).forEach(function (k) { b['X:' + k] = inner[k]; });
  return b;
}
var SEPS = [':', '', '&&', '-'];
// Enumerate ordered tuples (length 2..maxLen) over a key list, optionally requiring a key.
function tuples(keys, maxLen, mustInclude) {
  var out = [];
  function rec(cur) {
    if (cur.length >= 2) { if (!mustInclude || cur.indexOf(mustInclude) >= 0) out.push(cur.slice()); }
    if (cur.length >= maxLen) return;
    for (var i = 0; i < keys.length; i++) { cur.push(keys[i]); rec(cur); cur.pop(); }
  }
  rec([]);
  return out;
}
// A "formula" is {hash, keys, sep}. Evaluate against a sample's block map.
function evalF(f, blocks) {
  var parts = f.keys.map(function (k) { return blocks[k]; });
  if (parts.some(function (x) { return x === undefined; })) return null;
  var s = parts.join(f.sep);
  return f.hash === 'MD5' ? MD5U(s) : f.hash === 'SHA256' ? SHA256U(s) : f.hash === 'SHA1' ? SHA1U(s) : null;
}
function search(user, pass, samples) {
  var keys0 = Object.keys(allBlocks(samples[0], pass));
  var outerKeys = keys0.filter(function (k) { return k === 'u' || k === 'N' || k === 'Rfull' || k === 'Rhex' || k.indexOf('X:') === 0; });
  // reduced set for the (larger) 4-part search: random, user, realms, and the likeliest inners
  var redKeys = outerKeys.filter(function (k) { return k === 'u' || k === 'N' || k === 'Rfull' || k === 'Rhex' || k === 'X:p' || k === 'X:gen1' || /^X:(MD5|SHA256)\((u:)?(R(full|hex):)?p\)$/.test(k); });
  var tups = tuples(outerKeys, 3).concat(tuples(redKeys, 4, 'N'));
  var blockMaps = samples.map(function (s) { return allBlocks(s, pass); });
  function findHalf(target, hashName) {
    for (var ti = 0; ti < tups.length; ti++) for (var si = 0; si < SEPS.length; si++) {
      var f = { hash: hashName, keys: tups[ti], sep: SEPS[si] };
      var ok = true;
      for (var m = 0; m < samples.length; m++) {
        var out = evalF(f, blockMaps[m]); if (out === null) { ok = false; break; }
        var want = hashName === 'SHA256' ? samples[m].hash : (target === 'first' ? samples[m].hash.slice(0, 32) : samples[m].hash.slice(32));
        if (out !== want) { ok = false; break; }
      }
      if (ok) return f;
    }
    return null;
  }
  var whole = findHalf('whole', 'SHA256');
  if (whole) return { kind: 'whole-SHA256', first: whole };
  var first = findHalf('first', 'MD5'), second = findHalf('second', 'MD5');
  if (first && second) return { kind: 'two-MD5', first: first, second: second };
  return { kind: 'none', first: first, second: second };
}
function describe(f) { return f ? f.hash + '( ' + f.keys.join(' + "' + f.sep + '" + ').replace(/X:/g, '') + ' )' : 'none'; }

// ---- CLI ----
var SAMPLES_PATH = process.argv[2] || path.join(__dirname, '..', 'webos', 'service', 'lib', 'p2p', 'login-samples.json');
var SAMPLES;
try { SAMPLES = JSON.parse(fs.readFileSync(SAMPLES_PATH, 'utf8')); }
catch (e) { console.log('Cannot read samples file: ' + SAMPLES_PATH + '\nPass the path as the first argument.'); process.exit(2); }
if (!SAMPLES.length) { console.log('No samples in ' + SAMPLES_PATH); process.exit(2); }

function run(pass) {
  if (!pass) { console.log('No password entered.'); process.exit(2); }
  process.stdout.write('Searching formulas (a few seconds)...\n');
  var t = Date.now(), r = search(SAMPLES[0].user, pass, SAMPLES), ms = Date.now() - t;
  console.log('\n==============================================');
  if (r.kind === 'none') {
    console.log('No standard formula matched (' + ms + ' ms).');
    console.log(r.first ? ('  first half: ' + describe(r.first)) : '  first half: no match');
    console.log(r.second ? ('  second half: ' + describe(r.second)) : '  second half: no match');
  } else {
    console.log('FOUND the login formula (' + ms + ' ms):');
    if (r.kind === 'whole-SHA256') console.log('  hash = ' + describe(r.first));
    else { console.log('  first 32 chars  = ' + describe(r.first)); console.log('  second 32 chars = ' + describe(r.second)); }
  }
  console.log('==============================================');
  process.exit(0);
}

if (process.env.MYTCAM_PASS) { run(process.env.MYTCAM_PASS); }
else {
  var rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  var o = rl.output; rl._writeToOutput = function (s) { if (/\n|\r/.test(s)) o.write(s); };
  rl.question('Enter the DVR password (typed locally, not shown): ', function (a) { rl.close(); run(a.replace(/\r?\n$/, '')); });
}
