// Run from the project root after compiling scheduler. No access to hardware.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import assert from 'node:assert/strict';
for (const scenario of ["stall", "startup", "manual"]) {
const dir = await mkdtemp(join(tmpdir(), 'r2t2-device-'));
const fake = join(dir,'capture');
const port = 47838;
await writeFile(fake, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a.includes('--list-devices')) {
  console.log(JSON.stringify({devices:[{name:'Card',kind:'input',id:'card',channels:8},{name:'Backup',kind:'input',id:'backup',builtIn:true,channels:1}]}));
} else if (a.includes('card') && a[a.indexOf('--channel')+1]==='8') {
  if (process.env.TEST_ROUTE !== "stall") {
    console.error(JSON.stringify({lvl:"error",code:"DEVICE_UNAVAILABLE",msg:"测试输入格式不匹配"}));
    process.exitCode=4;
  } else {
  process.stdout.write(Buffer.alloc(5120*5,1));
  setInterval(()=>{},1000);
  }
} else if (a.includes('backup') && !a.includes('--channel')) {
  setInterval(()=>process.stdout.write(Buffer.alloc(5120,2)),160);
} else process.exit(2);
`,{mode:0o700});
const proc=spawn(process.execPath,['scheduler/dist/main.js','--port',String(port),'--engine','mock'],{
  env:{...process.env, CAPTURE_PATH:fake, TEST_ROUTE:scenario, DATA_DIR:dir},stdio:['ignore','ignore','pipe']});
const closed=once(proc,'close');
let ws;
const timeout = setTimeout(()=>proc.kill('SIGTERM'),15000);
try {
  // Knowledge loading also logs to stderr before the socket is listening.
  await new Promise((resolve, reject) => {
    let log = "";
    const onExit = () => reject(new Error("scheduler exited before listening"));
    proc.once("close", onExit);
    proc.stderr.on("data", chunk => {
      process.stderr.write(chunk);
      log = (log + chunk).slice(-2048);
      if (log.includes("listening on port " + port)) {
        proc.off("close", onExit);
        resolve();
      }
    });
  });
  ws = new WebSocket('ws://127.0.0.1:'+port+'/ws');
  const send = obj=>ws.send(JSON.stringify(obj));
  const events=[];
  await new Promise((resolve,reject)=>{
    ws.onopen=()=>send({type:'hello',v:1});
    ws.onerror=()=>reject(new Error('connection failed'));
    ws.onclose=()=>reject(new Error('unexpected close'));
    ws.onmessage=({data})=>{
      const m=JSON.parse(data);
      events.push(m);
      if(m.type==='hello.ok') send({type:'devices.list'});
      if(m.type==='devices') send({type:'session.start',source:'mic',deviceId:'card',channel:8,fallback:scenario!=="manual",frameMs:160});
      if(m.type==='error' && scenario==="manual") {resolve();return}
      if(m.type==='error') reject(new Error(m.msg));
      if(m.code==='BACKUP_MIC') setTimeout(()=>send({type:'session.stop'}),900);
      if(m.type==='state' && m.state==='idle' && events.some(e=>e.code==='BACKUP_MIC')) resolve();
    };
  });
  const files=await readdir(join(dir,'sessions'));
  const recording=await readFile(join(dir,'sessions',files.find(f=>f.endsWith('.pcm'))));
  if (scenario === "manual") {
    assert.equal(recording.length,0);
    assert(events.some(m=>m.type==='error' && m.msg.includes('测试输入格式不匹配')));
    assert(!events.some(m=>m.code==='BACKUP_MIC'||m.code==='CAPTURE_RESTARTING'));
    console.log('PASS startup failure reported, no automatic fallback');
    continue;
  }
  if (scenario === "startup") {
    assert(recording.length>0 && recording.every(b=>b===2));
    assert(events.some(m=>m.code==="BACKUP_MIC"));
    console.log('PASS startup failure -> built-in fallback');
    continue;
  }
  assert(recording.subarray(0,5120*5).equals(Buffer.alloc(5120*5,1)));
  assert(recording.length>5120*5 && recording.subarray(5120*5).every(b=>b===2));
  assert(!files.some(f=>f.endsWith('.pending')));
  assert(events.some(m=>m.code==='NO_FRAMES'));
  console.log('PASS simulated 8-channel stall -> built-in fallback, bytes:',recording.length);
} finally {
  clearTimeout(timeout);
  ws?.close();
  proc.kill('SIGTERM');
  await closed;
  await rm(dir,{recursive:true,force:true});
}
}
