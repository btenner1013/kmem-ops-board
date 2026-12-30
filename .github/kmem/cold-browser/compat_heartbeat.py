"""Compile same-path Pages radar verification against the reviewed Board source."""
import hashlib,json,re
from datetime import datetime

def receipt(record, image, scan):
    """Bind an independently validated source time to its exact publication asset."""
    dig=hashlib.sha256(image).hexdigest()
    if record['bytes']!=len(image) or record['sha256']!=dig or scan['sha256']!=dig:
        raise ValueError('inconsistent bytes or observation')
    for stamp in (scan['observedUtc'],record['firstSeenUtc']):
        if not re.fullmatch(r"20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ",stamp):raise ValueError('bad UTC')
        datetime.strptime(stamp,"%Y-%m-%dT%H:%M:%SZ")
    if scan['observedUtc']>record['firstSeenUtc']:raise ValueError('future observation')
    return dict(sha256=dig,bytes=len(image),observedUtc=scan['observedUtc'],firstSeenUtc=record['firstSeenUtc'])

CODE=r"""
// Receipt belongs to the Pages response for this load. CDN headers never renew a scan.
let shownReceipt=null;
const receiptKey="kmem-radar-receipt-v1";
function radarStamp(s){
  if(typeof s!=="string"||!/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s))return NaN;
  const ms=Date.parse(s);
  return Number.isFinite(ms)&&new Date(ms).toISOString()===s.replace("Z",".000Z")?ms:NaN;
}
function radarRecord(v){
  if(!v||!Number.isInteger(v.bytes)||v.bytes<1000||v.bytes>NEXRAD_LIMIT||
     typeof v.sha256!=="string"||!/^[a-f0-9]{64}$/.test(v.sha256))return null;
  const scan=radarStamp(v.observedUtc);
  if(!Number.isFinite(scan))return null;
  if(v.source==="tracked-scan"){
    if(Object.keys(v).sort().join(",")!=="bytes,observedUtc,sha256,source"||scan%60000!==0)return null;
    return {...v,scan,received:null};
  }
  if("source" in v)return null;
  const received=radarStamp(v.firstSeenUtc);
  return scan<=received?{...v,scan,received}:null;
}
function radarInTime(r){
  const t=getBoardNowMs();
  return r && t>=r.scan && (r.received===null||t>=r.received) && t-r.scan<=900000;
}
function savedReceipt(){
  try{return radarRecord(JSON.parse(sessionStorage.getItem(receiptKey)));}catch{return null;}
}
function rememberReceipt(r){
  // Preserve any verified original receipt for these exact pixels across a tracked fallback.
  const prior=[shownReceipt,savedReceipt()].find(p=>p&&p.sha256===r.sha256&&p.received!==null);
  shownReceipt=r.received===null&&prior?prior:r;
  const {scan,received,...wire}=shownReceipt;
  try{sessionStorage.setItem(receiptKey,JSON.stringify(wire));}catch{}
}
function allowReceipt(r){
  if(!radarInTime(r))return false;
  for(const p of [shownReceipt,savedReceipt()]){
    if(!p)continue;
    const both=r.received!==null&&p.received!==null;
    if(r.sha256===p.sha256){
      if(r.scan!==p.scan || r.bytes!==p.bytes || !radarInTime(p) || (both&&r.received!==p.received))return false;
    }else if(r.scan<=p.scan || (both&&r.received<=p.received))return false;
  }
  return true;
}
function expireTvRadar(){
  // Use the existing guard's error path. Never force the guard into its visible state.
  if(shownReceipt && !radarInTime(shownReceipt) &&
     document.documentElement.hasAttribute("data-ops-radar")){
    document.getElementById("radar")?.dispatchEvent(new Event("error"));
  }
}
new MutationObserver(expireTvRadar).observe(document.documentElement,
  {attributes:true,attributeFilter:["data-ops-radar"]});
document.addEventListener("kmem:weather-snapshot",expireTvRadar);
window.addEventListener("pageshow",expireTvRadar);
document.addEventListener("visibilitychange",expireTvRadar);
"""
def build(original, *, same_path=False):
    text=original.decode('utf8')
    def sub(needle,new):
        nonlocal text
        if text.count(needle)!=1:raise ValueError('unexpected Board source '+needle)
        text=text.replace(needle,new)
    # Only the already-issued Pages heartbeat carries delivery metadata. Keep
    # raw host verification out of this decision. Retain the boolean API.
    sub('async function loadHostStatus(){\n  if(hostStatusRequest)return hostStatusRequest;',
        'async function loadHostStatus(forRadar=false){\n  if(hostStatusRequest)return forRadar?hostStatusRequest:Boolean(await hostStatusRequest);')
    sub('    return Boolean(pages);\n  })();\n  try{return await hostStatusRequest;}',
        '    return pages;\n  })();\n  try{const result=await hostStatusRequest;return forRadar?result:Boolean(result);}')
    if not same_path:
        sub('const NEXRAD_URL="radar.gif";','const NEXRAD_URL="radar-linked.gif";')
    sub('function updateClock(current){','function updateClock(current){\n  expireTvRadar();')
    sub('async function setRadarNexradOnly(){',CODE+'\nasync function setRadarNexradOnly(heartbeat=hostStatusRequest||window.kmemHostStatus){\n  expireTvRadar();')
    sub('  setRadarNexradOnly();\n  const results=await Promise.allSettled([loadWeatherJson(),loadHostStatus()]);',
        '  const heartbeat=loadHostStatus(true);\n  setRadarNexradOnly(heartbeat);\n  const results=await Promise.allSettled([loadWeatherJson(),heartbeat]);')
    sub('    const bytes=new Uint8Array(await res.arrayBuffer());\n    if(load.signal.aborted)return;',
        '''    const [payload,pages]=await Promise.all([res.arrayBuffer(),heartbeat]);
    const bytes=new Uint8Array(payload);
    const record=radarRecord(pages?.radarReceipt);
    if(load.signal.aborted||!allowReceipt(record)||record.bytes!==bytes.length)return;
    const hash=await crypto.subtle.digest("SHA-256",bytes);
    if(load.signal.aborted||Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,"0")).join("")!==record.sha256)return;''')
    sub('    if(bytes.length===radarBytes?.length&&bytes.every((v,i)=>v===radarBytes[i]))return;',
        '''    if(bytes.length===radarBytes?.length&&bytes.every((v,i)=>v===radarBytes[i])){
      if(!allowReceipt(record))return;
      rememberReceipt(record);
      if(document.getElementById("ops-tv-notice")&&!document.documentElement.hasAttribute("data-ops-radar"))
        current.dispatchEvent(new Event("load"));
      return;
    }''')
    sub('    current.replaceWith(candidate);\n    radarBytes=bytes;',
        '''    if(!allowReceipt(record))return;
    current.replaceWith(candidate);
    rememberReceipt(record);
    radarBytes=bytes;''')
    return text.encode('utf8')
