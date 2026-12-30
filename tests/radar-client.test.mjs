import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html=readFileSync(new URL("../index.html",import.meta.url),"utf8");
const source=html.slice(html.indexOf("const NEXRAD_URL="),html.indexOf("async function refreshActiveData"));
const valid=vm.runInNewContext(source+"\nvalidNexradLoop");

// Synthetic infinite 600x550 GIF with a two-entry palette and optimized one-pixel patches.
// The comment keeps the fixture above the minimum size without storing a real radar product.
const header=[...Buffer.from("GIF89a"),88,2,38,2,128,0,0, 0,0,0,255,255,255,
  33,255,11,...Buffer.from("NETSCAPE2.0"),3,1,0,0,0,
  33,254,...Array.from({length:4},()=>[255,...Array(255).fill(65)]).flat(),0];
const frame=i=>[33,249,4,4,20,0,0,0, 44,0,0,0,0,1,0,1,0,0, 2,2,68|((i&1)<<3),1,0];
const make=(n=2)=>Buffer.from([...header,...Array.from({length:n},(_,i)=>frame(i)).flat(),59]);
const mutate=(index,value)=>{const gif=make();gif[index]=value;return gif;};
const last=header.length+frame(0).length;

test("radar accepts valid shorter and longer animated loops and preserves their delays",()=>{
  for(const n of [2,6,10,64])assert.equal(valid(make(n)),true);
  assert.equal(valid(mutate(last+4,150)),true);
  assert.equal(valid(make(1)),false);
  assert.equal(valid(make(65)),false);
});

test("radar rejects HTML, truncated or incomplete GIF, wrong canvas, invalid animation and excess bytes",()=>{
  for(const candidate of [
    Buffer.from("<html>unavailable</html>".repeat(100)),make().subarray(0,-1),
    make().subarray(0,-6),Buffer.concat([make(),Buffer.of(0)]),Buffer.alloc(4194305),
    mutate(6,87),mutate(11,2),mutate(35,1),mutate(last+4,0),mutate(last+3,16),
    mutate(last+10,5),mutate(last+17,24),mutate(last+18,0),mutate(last+19,240),
  ])assert.equal(valid(candidate),false);
});

test("bad LZW references and wrong pixel counts in later frames cannot pass a good first frame",()=>{
  for(const byte of [64,84,116,124,4])assert.equal(valid(mutate(last+20,byte)),false);
  assert.equal(valid(mutate(last+13,2)),false);
  assert.equal(valid(mutate(last+21,0)),false);
  assert.equal(valid(mutate(last+22,1)),false);
});

function client(){
  const issued=[],released=[],requests=[],warnings=[];
  const env={decode:async()=>{},response:()=>new Response(make()),events:[]};
  class Image {
    constructor(){this.src="";this.className="radarimg";this.naturalWidth=600;this.naturalHeight=550;}
    async decode(){await env.decode();}
    replaceWith(next){assert.equal(this,env.current);env.current=next;}
    dispatchEvent(event){env.events.push({attached:env.current===this,type:event.type,bubbles:event.bubbles});}
  }
  env.current=new Image();
  env.load=vm.runInNewContext(source+"\nsetRadarNexradOnly",{
    document:{getElementById:()=>env.current},Image,Event,AbortController,Blob,setTimeout,clearTimeout,
    fetch:(url,options)=>{requests.push({url,options});return env.response();},
    URL:{createObjectURL(blob){issued.push(blob);return "blob:"+issued.length;},
      revokeObjectURL(url){released.push(url);}},
    console:{warn:(...args)=>warnings.push(args)}
  });
  return Object.assign(env,{issued,released,requests,warnings});
}

test("Fire TV receives one attached load per new decoded loop and none for retained radar",async()=>{
  const c=client();
  const event={attached:true,type:"load",bubbles:false};
  await c.load();
  assert.deepEqual(c.events,[event]);
  await c.load();
  c.response=()=>new Response(null,{status:404});
  await c.load();
  c.response=()=>new Response(make(3));
  c.decode=async()=>{throw Error("bad decode");};
  await c.load();
  assert.deepEqual(c.events,[event]);
  c.decode=async()=>{};
  await c.load();
  assert.deepEqual(c.events,[event,event]);
  assert.equal(c.requests.length,5);
  assert.deepEqual(c.warnings.length,2);
});

test("one fetch, no broken cold image, byte-identical swap only after successful decode",async()=>{
  const c=client();
  assert.match(html,/<img id="radar" class="radarimg" alt="" style="visibility:hidden">/);
  c.response=()=>new Response(null,{status:404});
  await c.load();
  assert.equal(c.current.src,"");
  assert.equal(c.issued.length,0);
  c.response=()=>new Response(make());
  await c.load();
  assert.equal(c.current.src,"blob:1");
  assert.deepEqual(Buffer.from(await c.issued[0].arrayBuffer()),make());
  await c.load();
  assert.equal(c.issued.length,1);
  assert.equal(c.requests.length,3);
  assert.ok(c.requests.every(r=>/^radar\.gif\?t=\d+$/.test(r.url)));
});

test("network, invalid frames, HTTP and decode failures preserve the loop until a good replacement",async()=>{
  const c=client();
  await c.load();
  const shown=c.current;
  for(const response of [()=>{throw Error("offline");},()=>new Response(null,{status:404}),
    ()=>new Response(mutate(last+20,124)),()=>new Response(make(4))]){
    c.response=response;
    c.decode=()=>{throw Error("decode failed");};
    await c.load();
    assert.equal(c.current,shown);
  }
  assert.deepEqual(c.released,["blob:2"]);
  c.decode=async()=>{};
  await c.load();
  assert.equal(c.current.src,"blob:3");
  assert.deepEqual(c.released,["blob:2","blob:1"]);
});

test("a superseded decode cannot overwrite a later successful delivery",async()=>{
  const c=client();
  await c.load();
  let release,started;
  const pending=new Promise(resolve=>started=resolve);
  c.response=()=>new Response(make(3));
  c.decode=()=>new Promise(done=>{release=done;started();});
  const slow=c.load();
  await pending;
  assert.equal(c.current.src,"blob:1");
  c.response=()=>new Response(make(4));
  c.decode=async()=>{};
  await c.load();
  release();
  await slow;
  assert.equal(c.current.src,"blob:3");
  assert.deepEqual(c.released,["blob:1","blob:2"]);
  assert.equal(c.requests[1].options.signal.aborted,true);
});
