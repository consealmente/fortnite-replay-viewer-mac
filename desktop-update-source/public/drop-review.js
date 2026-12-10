'use strict';
let dropShapes = [];
const outsideDropPlayers = new Set();
let dropRequest = 0;
function dropWorld([lat,lng]) {
  const b = MAP_BOUNDS;
  return [b.minX + lng / 256 * (b.maxX-b.minX), b.minY - lat / 256 * (b.maxY-b.minY)];
}
function containsLanding(poly,x,y) {
  let inside = false;
  for (let i=0,j=poly.length-1;i<poly.length;j=i++) {
    const [a,b]=poly[i], [c,d]=poly[j];
    if ((b>y)!==(d>y) && x<(c-a)*(y-b)/(d-b)+a) inside=!inside;
  }
  return inside;
}
function touchdownEvidence(p, start) {
 const track=Array.isArray(p.track)?p.track:[];
 const first=track.find(s=>Array.isArray(s)&&s.length>=4&&s.slice(0,4).every(Number.isFinite));
 if(!first)return {sample:null,quality:'unknown',reason:'No position samples'};
 const end=(Number.isFinite(start)?start:first[0])+150;
 let peak=-Infinity, air=-Infinity, lastFall=-Infinity, prev=null, stable=[], best=null;
 for(const s of track){
  if(!Array.isArray(s)||s.length<4||!s.slice(0,4).every(Number.isFinite)){prev=null;stable=[];continue;}
  if(s[0]>end)break;
  peak=Math.max(peak,s[3]); const flags=Number.isFinite(s[4])?s[4]:0;
  if(flags&6 && !(flags&16))air=s[0];
  if(!prev||s[0]<=prev[0]||s[0]-prev[0]>3){stable=[];prev=s;continue;}
  const dt=s[0]-prev[0],vz=(s[3]-prev[3])/dt;
  if(vz< -300)lastFall=s[0];
  const descent=peak>=15000&&peak-s[3]>=10000;
  const flagSupported=s[0]-air<=12;
  if(flags&22 || Math.abs(vz)>180 || (!descent&&!flagSupported))stable=[];
  else {
   if(stable.length && Math.abs(s[3]-stable[0][3])>250)stable=[];
   stable.push(s);
   if(stable.length>=3&&s[0]-stable[0][0]>=1.5){
    const sample=stable[0];const flagged=sample[0]-air<=10;
    if(flagged && (descent||sample[0]-lastFall<=10))return {sample,quality:'flagged',reason:'Glide transition and stable altitude'};
    if(descent&&sample[0]-lastFall<=12 && !best)best={sample,quality:'estimated',reason:'Large initial descent followed by stable altitude'};
    if(best && s[0]-best.sample[0]>6)return best;
   }
  }
  prev=s;
 }
 return best||{sample:null,quality:'unknown',reason:'No reliable initial descent and touchdown transition'};
}
let touchdownCache=new WeakMap();
function dropTouchdown(p) {
 if(!touchdownCache.has(p))touchdownCache.set(p,touchdownEvidence(p,model?.time?.start));
 return touchdownCache.get(p);
}
function touchdown(p){return dropTouchdown(p).sample;}
function normalizedEpicId(raw){const id=String(raw||"").trim().toLowerCase();return /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(id)?id.replaceAll("-",""):""}
function normalizedName(raw){return String(raw||"").normalize("NFKC").replace(/[\u200B-\u200D\uFEFF]/g,"").trim().replace(/\s+/g," ").toLowerCase()}
function dropTeamKey(p,solo){return !solo&&p.team!=null&&p.team>=0?"t:"+p.team:"p:"+p.id}
function resolveDropClaim(claim,roster,solo){
 const id=normalizedEpicId(claim.id),name=normalizedName(claim.name);
 const result=(matches,method)=>{const keys=[...new Set(matches.map(p=>dropTeamKey(p,solo)))];return keys.length===1?{key:keys[0],method,reason:null}: {key:null,method:null,reason:keys.length>1?"Ambiguous roster match":"No roster match"}};
 if(id){const matches=roster.filter(p=>normalizedEpicId(p.epicId)===id);if(matches.length)return result(matches,"Epic ID")}
 if(!name)return {key:null,method:null,reason:"No usable owner name or ID"};
 const matches=roster.filter(p=>normalizedName(p.name)===name);
 if(!matches.length)return {key:null,method:null,reason:"Owner not found in replay"};
 if(id&&matches.some(p=>normalizedEpicId(p.epicId)&&normalizedEpicId(p.epicId)!==id))return {key:null,method:null,reason:"Name matches, but Epic IDs conflict"};
 return result(matches,"Normalized name");
}
function matchRegisteredClaim(claim,roster,solo){
 const owner=resolveDropClaim(claim,roster,solo);
 const members=Array.isArray(claim.members)?claim.members:[];
 const evidence=[{...owner,name:claim.name||claim.id,role:'owner'},...members.map(m=>({...resolveDropClaim(m,roster,solo),name:m.name||m.id,role:'registered teammate'}))];
 const keys=[...new Set(evidence.filter(e=>e.key).map(e=>e.key))];
 const conflicts=evidence.filter(e=>e.reason&&/conflict|ambiguous/i.test(e.reason));
 if(keys.length>1)return {key:null,method:null,reason:'Registered players match different replay teams',evidence};
 if(conflicts.length)return {key:null,method:null,reason:conflicts[0].role+': '+conflicts[0].reason,evidence};
 if(keys.length===1){const hit=evidence.find(e=>e.key===keys[0]);return {key:keys[0],method:hit.role==='owner'?hit.method:'Registered teammate · '+hit.method,reason:null,evidence}}
 return {...owner,reason:owner.reason+(members.length?' · no registered teammate found':' · no teammate data supplied'),evidence};
}
function rankDropCandidates(claim,groups){
 const hits=new Map();
 for(const r of claim.occupants){
  if(!hits.has(r.key))hits.set(r.key,{key:r.key,count:0,exclusive:0,flagged:0,estimated:0,alreadyAssigned:false});
  const h=hits.get(r.key);h.count++;if(r.landed.length===1)h.exclusive++;if(r.quality==='flagged')h.flagged++;else h.estimated++;
 }
 for(const h of hits.values())h.alreadyAssigned=!!groups.get(h.key)?.claims.some(c=>c.index!==claim.index);
 return [...hits.values()].sort((a,b)=>Number(a.alreadyAssigned)-Number(b.alreadyAssigned)||b.exclusive-a.exclusive||b.flagged-a.flagged||b.count-a.count);
}
function classifyDrop(assigned,landed,sample){
 if(!sample)return "unknown";
 if(!assigned.length)return "unassigned";
 if(assigned.some(a=>landed.includes(a)))return "inside";
 return "outside";
}
let dropReview = null;
let dropData = null;
let dropManual = {};
function dropManualKey(data) {
  return 'vital-drop-manual:'+model.__code+':'+JSON.stringify([data.name,data.claims.map(c=>[c.id,c.name,c.shape])]);
}
function setManualDrop(index,key) {
  if (!dropData) return;
  if(key) dropManual[index]=key; else delete dropManual[index];
  try { localStorage.setItem(dropManualKey(dropData),JSON.stringify(dropManual)); } catch {}
  showDropMap(dropData);
}
function showDropMap(data) {
  dropData=data;
  dropShapes=[]; outsideDropPlayers.clear(); dropReview=null;
  if(!data) {
    dropManual={}; $('drop-status').textContent='Import a Vital lobby map to review assignments.';
    if($('land-dialog').open) openLandingMap();
    return;
  }
  try { dropManual=JSON.parse(localStorage.getItem(dropManualKey(data))||'{}'); } catch { dropManual={}; }
  const groups=new Map();
  for(const p of model.roster) {
    const key=dropTeamKey(p,model.isSolo);
    if(!groups.has(key)) groups.set(key,{key,team:p.team,players:[],claims:[]});
    groups.get(key).players.push(p);
  }
  const claims=data.claims.map((claim,index)=>{
    const valid=Array.isArray(claim.shape)&&claim.shape.length>=3&&claim.shape.every(pair=>Array.isArray(pair)&&pair.length===2&&pair.every(Number.isFinite));
    const poly=valid?claim.shape.map(dropWorld):null;
    const auto=matchRegisteredClaim(claim,model.roster,model.isSolo);
    const manual=groups.has(dropManual[index])?dropManual[index]:null;
    const key=manual||auto.key;
    const area={index,owner:claim.name||claim.id||'Unnamed claim',poly,key,method:manual?'Manual team assignment':auto.method,reason:!poly?'Missing or invalid boundary':!key?auto.reason:null,manual:!!manual,occupants:[],evidence:auto.evidence,memberCount:Array.isArray(claim.members)?claim.members.length:0,ownerId:normalizedEpicId(claim.id)};
    if(poly) dropShapes.push(poly);
    if(poly&&key) groups.get(key).claims.push(area);
    return area;
  });
  const players=new Map();
  for(const group of groups.values()) for(const p of group.players) {
    const detection=dropTouchdown(p),s=detection.sample;
    const landed=s?claims.filter(c=>c.poly&&containsLanding(c.poly,s[1],s[2])):[];
    const state=classifyDrop(group.claims,landed,s);
    const row={p,s,key:group.key,assigned:group.claims,landed,state,quality:detection.quality,landingReason:detection.reason,contested:false,overlap:landed.length>1};
    players.set(p.id,row);
    for(const c of landed)c.occupants.push(row);
    if(state==='outside'&&detection.quality==='flagged')outsideDropPlayers.add(p.id);
  }
  for(const c of claims){
    c.overlapCount=c.occupants.filter(r=>r.overlap).length;
    c.multiTeam=new Set(c.occupants.map(r=>r.key)).size>1;
    c.contested=new Set(c.occupants.filter(r=>!r.overlap&&r.quality==='flagged').map(r=>r.key)).size>1;
    c.candidates=rankDropCandidates(c,groups);
  }
  for(const r of players.values()){r.contested=r.landed.some(c=>c.contested);r.multiTeam=r.landed.some(c=>c.multiTeam);}
  dropReview={data,claims,groups,players};
  const matched=claims.filter(c=>c.poly&&c.key).length;
  $('drop-status').textContent=(data.name||'Vital lobby')+' · '+matched+'/'+claims.length+' claims matched · '+claims.filter(c=>c.memberCount).length+' with teammate data. Re-import to refresh registration.';
  if($('land-dialog').open)openLandingMap();
}
function restoreDropMap() {
  $('land-outside').checked=false;
  dropRequest++; touchdownCache=new WeakMap(); $('drop-url').value=''; showDropMap(null);
  try { const saved=JSON.parse(localStorage.getItem('vital-drops:'+model.__code)); if(saved){showDropMap(saved.data);$('drop-url').value=saved.url;} } catch {}
}
document.getElementById('drop-saved').onclick=async()=>{
  const version=++dropRequest;
  const url='https://vitalscrims.com/maps/961825b5-c7fc-5ee6-9201-f8a9b408028a';
  try {
    const response=await fetch('/saved-vital-lobby.json');
    if (!response.ok) throw Error('Could not open the saved lobby map.');
    const data=await response.json();
    if(version!==dropRequest)return;
    showDropMap(data);
    $('drop-url').value=url;
    try { localStorage.setItem('vital-drops:'+model.__code,JSON.stringify({url,data})); }
    catch { showToast('Map loaded for this session only.'); }
  } catch(err){ if(version===dropRequest) showToast(err.message); }
};
document.getElementById('drop-import').onclick=async()=>{
  const version=++dropRequest;
  try {
    const url=new URL($('drop-url').value.trim());
    const match=/^\/maps\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i.exec(url.pathname);
    if(url.origin!=='https://vitalscrims.com'||!match) throw Error('Paste a Vital /maps/ lobby link.');
    $('drop-status').textContent='Loading assignments…';
    const r=await fetch('/api/vital-drop/'+match[1]);const data=await r.json();
    if(version!==dropRequest)return;
    if(!r.ok) throw Error(data.error||'Import failed.');
    showDropMap(data);
    try{localStorage.setItem('vital-drops:'+model.__code,JSON.stringify({url:url.href,data}));}catch{showToast('Map loaded for this session only.');}
  }catch(err){if(version===dropRequest)showToast(err.message);if(version===dropRequest && $('drop-status').textContent==='Loading assignments…')$('drop-status').textContent='Import failed. Previous assignments retained.';}
};
function drawDropClaims() {
  if(!dropShapes.length||!$('drop-overlay').checked)return;
  ctx.save();ctx.strokeStyle='rgba(18, 23, 27, 0.92)';ctx.lineWidth=3;ctx.lineJoin='round';ctx.lineCap='round';ctx.fillStyle='rgba(15, 20, 25, 0.055)';
  for(const poly of dropShapes){ctx.beginPath();poly.forEach(([x,y],i)=>{const s=worldToScreen(x,y);if(i)ctx.lineTo(...s);else ctx.moveTo(...s);});ctx.closePath();ctx.fill();ctx.stroke();}
  ctx.restore();
}
