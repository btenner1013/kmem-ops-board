// Real browser replay with all requests intercepted and fulfilled from local files.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { chromium } from "playwright-core";
import weather from "./fixtures/weather-quebec-20261224.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");
const pages = "https://btenner1013.github.io/kmem-ops-board/";
const raw = "https://raw.githubusercontent.com/btenner1013/kmem-ops-board/main/";
const first = readFileSync(resolve(root, "radar.gif"));
// A second archive can be supplied. Otherwise add a legal GIF comment to exercise replacement.
const second = process.env.RADAR_SECOND ? readFileSync(process.env.RADAR_SECOND) :
  Buffer.concat([first.subarray(0,-1), Buffer.from([33,254,1,65,0,59])]);
assert.ok(!first.equals(second));
const corrupt = Buffer.from(second);
const tableSize=flag=>(flag&128)?3*(2<<(flag&7)):0;
const streams=[];
let pos=13+tableSize(corrupt[10]);
while(pos<corrupt.length&&corrupt[pos]!==59){
  if(corrupt[pos]===33)pos+=2;
  else{
    assert.equal(corrupt[pos],44);
    pos+=10+tableSize(corrupt[pos+9]);
    streams.push(pos++);
  }
  while(corrupt[pos])pos+=1+corrupt[pos];
  pos++;
}
assert.ok(streams.length>=2);
corrupt[streams.at(-1)]=15; // Bad late frame code size. First frame remains fully decodable.
const content = { first, second, corrupt, truncated: second.subarray(0,-24), missing: Buffer.alloc(0),
  html: Buffer.from("<html>upstream failure</html>".repeat(60)), delayed: second };
const executablePath = process.env.CHROME_PATH || process.env.CHROME_BIN || [
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
const browser = await chromium.launch({executablePath, headless: true,
  args:["--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND","--disable-sync","--disable-component-update"]});

async function replay(width,height) {
  const context = await browser.newContext({viewport:{width,height}, isMobile:width<900,
    hasTouch:width<900, timezoneId:"America/Chicago", serviceWorkers:"block"});
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [], requests = [];
  let served = "missing", modified = 1, weatherCalls = 0, release, published = weather;
  const delayed = new Promise(resolve=>release=resolve);
  page.on("pageerror", error=>errors.push(error.message));
  await context.addInitScript(()=>{
    const NativeDate=Date;
    window.Date=class extends NativeDate {
      constructor(...args){super(...(args.length?args:[Date.now()]));}
      static now(){return NativeDate.parse("2026-12-24T17:04:00Z");}
    };
    const realInterval = window.setInterval;
    window.ticks = {};
    window.setInterval = (fn,delay,...args)=>{
      if(fn.name==="updateRefreshCountdown" || delay===60000 && String(fn).includes("loadWeatherJson(")){
        window.ticks[delay]=fn;
        return -delay;
      }
      return realInterval(fn,delay,...args);
    };
  });
  await context.route("**/*",async route=>{
    const request=route.request(), url=new URL(request.url()), endpoint=url.origin+url.pathname;
    if (request.method()!=="GET")return route.abort();
    if (endpoint===pages+"radar.gif"){
      const version=served, stamp=modified;
      requests.push({url:url.href,version});
      if(version==="delayed")await delayed;
      try{
        return await route.fulfill({status:version==="missing"?404:200,body:content[version],contentType:"image/gif",
          headers:{"last-modified":new Date(Date.UTC(2026,11,24,16,stamp)).toUTCString()}});
      }catch(error){if(version!=="delayed")throw error;}
    }
    const send=json=>route.fulfill({json,headers:{"access-control-allow-origin":"*","cache-control":"no-store"}});
    if(endpoint===pages+"weather.json"||endpoint===raw+"weather.json"){weatherCalls++;return send(published);}
    if(endpoint.endsWith("/host_status.json"))return send({});
    if(endpoint.endsWith("/manual_alert.json"))return send({active:false});
    if(!endpoint.startsWith(pages))return route.abort();
    const path=resolve(root,decodeURIComponent(endpoint.slice(pages.length))||"index.html");
    if(path.startsWith(root+sep)&&/\.(?:html|css|js|svg|png|woff2)$/.test(path)&&existsSync(path))return route.fulfill({path});
    errors.push(endpoint);
    return route.abort();
  });
  const state=()=>page.evaluate(()=>{
    const img=document.getElementById("radar");
    return {width:img.naturalWidth,height:img.naturalHeight,src:img.currentSrc,
      visible:img.checkVisibility({visibilityProperty:true}),remaining:refreshRemaining,
      shown:window.kmemWeatherData?.allFeedsUpdatedZ};
  });
  const ready=()=>page.waitForFunction(()=>!radarLoad&&!weatherFetchInFlight&&window.kmemWeatherData);
  const event=name=>page.evaluate(name=>{
    if(name==="visible"||name==="hidden"){
      Object.defineProperty(document,"hidden",{configurable:true,value:name==="hidden"});
      document.dispatchEvent(new Event("visibilitychange"));
    }else window.dispatchEvent(new Event(name));
  },name);
  const request=async(version,why="focus")=>{
    const count=requests.length;
    served=version;
    await event(why);
    await ready();
    assert.equal(requests.length,count+1);
    return state();
  };
  try{
    await page.goto(pages,{waitUntil:"domcontentloaded"});
    await ready();
    const boot=await state();
    assert.equal(requests.length,1);
    assert.equal(boot.visible,false);
    assert.equal(boot.width,0);
    assert.equal(boot.remaining,300);
    assert.equal((await request("html")).visible,false);
    const a=await request("first");
    assert.deepEqual([a.width,a.height,a.visible],[600,550,true]);
    const count=requests.length, weatherBefore=weatherCalls;
    for(let i=0;i<5;i++){
      await page.evaluate(()=>{for(let i=0;i<60;i++)window.ticks[1000]();window.ticks[60000]();});
      await ready();
    }
    assert.equal(weatherCalls,weatherBefore+10);
    assert.equal(requests.length,count);
    assert.equal((await state()).remaining,0);
    served="second";modified=2;
    await page.evaluate(()=>window.ticks[1000]());
    await ready();
    const b=await state();
    assert.equal(requests.length,count+1);
    assert.equal(b.remaining,300);
    assert.notEqual(a.src,b.src);
    await event("hidden");
    assert.equal(requests.length,count+1);
    assert.equal((await request("second","visible")).src,b.src);
    published={...weather,allFeedsUpdatedZ:"2026-12-24T17:03:00Z"};
    for(const kind of ["missing","html","truncated","corrupt"]){
      const retained=await request(kind);
      assert.equal(retained.src,b.src,kind);
      assert.equal(retained.shown,published.allFeedsUpdatedZ);
      assert.equal(retained.width,600);
    }
    modified=1;
    assert.equal((await request("first")).src,b.src);
    const image=page.locator("#radar"), samples=new Set();
    await image.scrollIntoViewIfNeeded();
    for(let i=0;i<13;i++){
      samples.add((await image.screenshot()).toString("base64"));
      await page.waitForTimeout(145);
    }
    assert.ok(samples.size>1);
    const box=await image.boundingBox();
    assert.ok(box.x>=0&&box.width>0&&box.x+box.width<=width+1);
    if(process.env.RADAR_SCREENSHOTS)await page.screenshot({path:resolve(process.env.RADAR_SCREENSHOTS,"retained-"+width+".png")});
    modified=3;
    const c=await request("first");
    assert.notEqual(c.src,b.src);
    assert.equal(c.width,600);
    served="delayed";
    await event("focus");
    await page.waitForFunction(()=>radarLoad&&!weatherFetchInFlight);
    assert.equal((await state()).src,c.src);
    await request("missing");
    release();
    await page.waitForTimeout(120);
    assert.equal((await state()).src,c.src);
    const d=await request("second");
    assert.notEqual(d.src,c.src);
    assert.equal(d.width,600);
    assert.ok(requests.every(r=>r.url.startsWith(pages+"radar.gif?t=")));
    assert.deepEqual(errors,[]);
    console.log("PASS",width,height,"startup 404 + HTML, 301 ticks, five weather-only checks, retained 404/HTML/truncated/corrupt/regressed, recovery, race,",samples.size,"distinct screenshots,",requests.length,"radar requests");
  }finally{release();await context.close();}
}
try{await Promise.all([[1440,900],[390,844]].map(v=>replay(...v)));}
finally{await browser.close();}
