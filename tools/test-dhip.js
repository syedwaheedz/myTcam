'use strict';
// Fake DHIP server implementing Dahua's 2-step challenge/response, to verify dhip.js framing + hashing.
var net = require('net');
var crypto = require('crypto');
var dhip = require('/home/claude/mytcam/webos/service/lib/p2p/dhip.js');

var USER = 'admin', PASS = 'secret123', REALM = 'Login to ARComplex', RANDOM = '123456789';
function md5U(s){return crypto.createHash('md5').update(s,'utf8').digest('hex').toUpperCase();}
var EXPECT = md5U(USER+':'+RANDOM+':'+md5U(USER+':'+REALM+':'+PASS));

function readFrames(onBody){ var buf=Buffer.alloc(0); return function(d){ buf=Buffer.concat([buf,d]);
  while(buf.length>=32){ if(!(buf[0]===0x20&&buf[4]===0x44&&buf[5]===0x48&&buf[6]===0x49&&buf[7]===0x50)){buf=buf.slice(1);continue;}
    var bl=buf.readUInt32LE(16); if(buf.length<32+bl)break; var body=buf.slice(32,32+bl); buf=buf.slice(32+bl); onBody(body);} };}
function frame(session,id,obj){ var b=Buffer.from(JSON.stringify(obj)); return Buffer.concat([dhip.header(session,id,b.length),b]); }

var srv = net.createServer(function(sock){
  var session=0;
  sock.on('data', readFrames(function(body){
    var m=JSON.parse(body.toString()); 
    if(m.method==='global.login'){
      if(!m.params.password){ session=0x55667788;
        sock.write(frame(session,m.id,{id:m.id,session:session,error:{code:268632079,message:'need challenge'},params:{realm:REALM,random:RANDOM,encryption:'Default'}}));
      } else {
        var ok = m.params.password===EXPECT;
        sock.write(frame(session,m.id,{id:m.id,session:session,result:ok,params:ok?{keepAliveInterval:30}:{}}));
      }
    } else if(m.method==='magicBox.getSystemInfo'){
      sock.write(frame(session,m.id,{id:m.id,session:session,result:true,params:{deviceType:'CP-UVR-1616',serialNumber:'FAKE123'}}));
    } else { sock.write(frame(session,m.id,{id:m.id,session:session,result:true})); }
  }));
});
srv.listen(0,'127.0.0.1',function(){
  var port=srv.address().port;
  var sock=net.connect(port,'127.0.0.1');
  var c=new dhip.DhipClient(sock,function(m){console.log('  [trace]',m);});
  sock.on('connect',function(){
    c.login(USER,PASS).then(function(r){
      console.log('LOGIN RESULT:',JSON.stringify(r));
      if(!r.ok){console.log('FAIL: login should have succeeded');process.exit(1);}
      return c.send('magicBox.getSystemInfo');
    }).then(function(si){
      console.log('SYSINFO:',JSON.stringify(si.params));
      // Now test wrong password rejects
      var s2=net.connect(port,'127.0.0.1'); var c2=new dhip.DhipClient(s2,function(){});
      s2.on('connect',function(){ c2.login(USER,'wrongpass').then(function(r2){
        console.log('WRONG-PASS RESULT:',JSON.stringify(r2));
        if(r2.ok){console.log('FAIL: wrong password should be rejected');process.exit(1);}
        console.log('\n=== ALL DHIP PROTOCOL CHECKS PASSED ===');
        process.exit(0);
      });});
    }).catch(function(e){console.log('ERROR',e.message);process.exit(1);});
  });
});
setTimeout(function(){console.log('TIMEOUT');process.exit(1);},8000);
