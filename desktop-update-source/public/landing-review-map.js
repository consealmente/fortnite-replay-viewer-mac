'use strict';
let landingSides=null, landView=null, landSelection=null, landTab='teams', landDrag=null, landLastCode=null, landRenderPoints=[];
const landSVG=()=>document.getElementById('land-plot');
const landNode=(tag,attrs={},parent=landSVG())=>{const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);parent.append(n);return n};
function landEl(tag,cls,txt,parent){const n=document.createElement(tag);if(cls)n.className=cls;if(txt!=null)n.textContent=txt;if(parent)parent.append(n);return n}
function landBtn(parent,label,handler,cls=''){const n=landEl('button',cls,label,parent);n.type='button';n.onclick=handler;return n}
function landPoint(x,y){const b=MAP_BOUNDS;return [1000*(x-b.minX)/(b.maxX-b.minX),1000*(y-b.minY)/(b.maxY-b.minY)]}
function landSetView(x,y,w){w=Math.max(65,Math.min(1000,w));const margin=w*.22;landView={x:Math.max(-margin,Math.min(1000-w+margin,x)),y:Math.max(-margin,Math.min(1000-w+margin,y)),w};landSVG().setAttribute('viewBox',[landView.x,landView.y,w,w].join(' '));$('land-zoom-level').textContent=Math.round(1000/w*100)+'%'}
function landFit(){landSetView(0,0,1000)}
function landFocus(points){if(!points.length)return;const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);const x=(Math.min(...xs)+Math.max(...xs))/2,y=(Math.min(...ys)+Math.max(...ys))/2,w=Math.max(140,Math.max(...xs)-Math.min(...xs)+100,Math.max(...ys)-Math.min(...ys)+100);landSetView(x-w/2,y-w/2,w)}
function landZoom(factor,at){if(!landView)landFit();const v=landView;const w=Math.max(65,Math.min(1000,v.w*factor));const p=at||[v.x+v.w/2,v.y+v.w/2];landSetView(p[0]-(p[0]-v.x)*w/v.w,p[1]-(p[1]-v.y)*w/v.w,w)}
function landClient(e){const svg=landSVG(),matrix=svg.getScreenCTM();if(!matrix)return [0,0];const p=svg.createSVGPoint();p.x=e.clientX;p.y=e.clientY;const q=p.matrixTransform(matrix.inverse());return [q.x,q.y]}
function landRows(){return (dropReview?Array.from(dropReview.players.values()):model.roster.map(p=>{const d=dropTouchdown(p);return {p,s:d.sample,quality:d.quality,landingReason:d.reason,key:dropTeamKey(p,model.isSolo),assigned:[],landed:[],state:d.sample?'unassigned':'unknown',contested:false}}))}
function landGroupName(key){const group=dropReview?.groups.get(key);const p=group?.players[0]||model.roster.find(p=>dropTeamKey(p,model.isSolo)===key);return !p?'Unmatched':model.isSolo||p.team==null||p.team<0?p.name:teamName(p.team)}
const landState={inside:'Inside claim',outside:'Outside claim',unknown:'Touchdown unknown',unassigned:'No matched claim'};
function landStatus(parent,row){
 landEl('span','land-badge '+row.state,row.quality==='estimated'&&row.state==='outside'?'Possible outside':landState[row.state],parent);
 if(row.quality==='estimated')landEl('span','land-badge estimated','Estimated touchdown',parent);
 if(row.overlap)landEl('span','land-badge overlap','Overlapping boundaries',parent);
 if(row.contested)landEl('span','land-badge contested','Multiple teams · exclusive area',parent);
 else if(row.multiTeam)landEl('span','land-badge overlap','Shared area · review',parent);
}
function landJump(row){if(!row.s)return;$('land-dialog').close();selectPlayer(row.p);play.t=row.s[0];play.follow=row.p;syncFollowBtn();holdCam=true;camTween=null;framePending=false;cam.x=row.s[1];cam.y=row.s[2];cam.zoom=Math.max(cam.zoom,KILL_ZOOM)}
function landSelectPlayer(row,focus=true){landSelection={type:'player',id:row.p.id};if(focus&&row.s)landFocus([landPoint(row.s[1],row.s[2])]);landDraw();landRenderSelection()}
function landSelectClaim(c,focus=true){landSelection={type:'claim',id:c.index};if(focus&&c.poly)landFocus(c.poly.map(v=>landPoint(...v)));landDraw();landRenderSelection()}
function landPlayerCard(row,parent){
 const card=landEl('div','land-player',null,parent);const head=landBtn(card,row.p.name,()=>landSelectPlayer(row),'land-player-name');head.disabled=false;
 landEl('span','land-muted',row.s?fmtGriefTime(gameClock(row.s[0])):'No reliable touchdown',card);
 const badges=landEl('div','land-badges',null,card);landStatus(badges,row);
 if(row.s&&row.landed.length)landEl('small','land-muted','Landed in: '+row.landed.map(c=>c.owner).join(' / '),card);
 return card;
}
function landRenderSelection(){
 const box=$('land-selection');box.replaceChildren();box.hidden=!landSelection;if(!landSelection)return;
 const head=landEl('div','land-selection-head',null,box);landEl('strong','',landSelection.type==='claim'?'Selected drop':'Selected player',head);
 landBtn(head,'×',()=>{landSelection=null;landDraw();landRenderSelection()},'land-quiet');
 if(landSelection.type==='claim'){
   const c=dropReview?.claims[landSelection.id];if(!c){box.hidden=true;return}
   landEl('h3','',c.owner,box);landEl('p','land-muted',(c.key?landGroupName(c.key)+' · '+c.method:(c.reason||'Unmatched'))+' · '+c.occupants.length+' recorded landings',box);
   if(c.contested)landEl('span','land-badge contested','Multiple teams in exclusive area',box);
   else if(c.multiTeam)landEl('span','land-badge overlap','Multiple teams · overlap or estimated positions',box);
   if(c.overlapCount)landEl('p','land-muted',c.overlapCount+' touchdown(s) also inside another claim.',box);
   landCandidateDetails(c,box);
   for(const r of c.occupants){const line=landEl('div','land-occupant',null,box);landBtn(line,r.p.name,()=>landSelectPlayer(r));landEl('small','land-muted',landGroupName(r.key)+(r.quality==='estimated'?' · estimated':''),line)}
   if(!c.occupants.length)landEl('p','land-muted','No recorded touchdown within this boundary.',box);
 } else {
   const row=landRows().find(r=>r.p.id===landSelection.id);if(!row){box.hidden=true;return}
   landEl('h3','',row.p.name,box);landEl('p','land-muted',landGroupName(row.key)+(row.s?' · '+fmtGriefTime(gameClock(row.s[0])):''),box);
   const badges=landEl('div','land-badges',null,box);landStatus(badges,row);
   landEl('small','land-muted',row.landingReason||'',box);
   landEl('p','land-muted','Assigned: '+(row.assigned.map(c=>c.owner).join(' / ')||'No matched claim'),box);
   landEl('p','land-muted','Landed in: '+(row.s?(row.landed.map(c=>c.owner).join(' / ')||'Outside mapped claims'):'Unknown'),box);
   if(row.s){landBtn(box,row.quality==='estimated'?'Jump to estimated touchdown':'Jump to touchdown',()=>landJump(row),'land-primary');const near=landRows().filter(r=>r.s&&r.p.id!==row.p.id&&Math.hypot(r.s[1]-row.s[1],r.s[2]-row.s[2])<2500);if(near.length){landEl('small','land-muted','Nearby landings',box);for(const r of near)landBtn(box,r.p.name+' · '+landGroupName(r.key),()=>landSelectPlayer(r),'land-near')}}
 }
}
function landRenderSummary(){
 const box=$('land-summary');box.replaceChildren();const claims=dropReview?.claims||[],rows=landRows();
 const metrics=dropReview?[['Matched',claims.filter(c=>c.poly&&c.key).length+'/'+claims.length],['Issues',claims.filter(c=>c.reason).length],['Multi-team',claims.filter(c=>c.multiTeam).length],['Outside · flagged',rows.filter(r=>r.state==='outside'&&r.quality==='flagged').length],['Est. outside',rows.filter(r=>r.state==='outside'&&r.quality==='estimated').length],['Estimated',rows.filter(r=>r.quality==='estimated').length],['Unknown',rows.filter(r=>!r.s).length]]:[['Players',rows.length],['Recorded',rows.filter(r=>r.s).length],['Unknown',rows.filter(r=>!r.s).length]];
 for(const [label,value] of metrics){const n=landEl('div','land-stat',null,box);landEl('strong','',String(value),n);landEl('small','',label,n)}
}
function landVisibleRows(){
 const search=normalizedName($('land-search').value),keys=landingSides?new Set(landingSides.map(p=>dropTeamKey(p,model.isSolo))):null;
 return landRows().filter(r=>(!keys||keys.has(r.key))&&(!$('land-outside').checked||!dropReview||r.state==='outside')&&(!search||normalizedName(r.p.name+' '+landGroupName(r.key)+' '+r.assigned.map(c=>c.owner).join(' ')).includes(search)));
}
function landCandidateDetails(c,parent){
 if(c.key&&!c.manual)return;
 const details=landEl('div','land-candidate-details',null,parent);
 landEl('small','land-muted',c.memberCount?'Registration teammates supplied: '+c.memberCount:'No registered teammates supplied by imported data.',details);
 if(c.evidence?.length)for(const e of c.evidence)landEl('small','land-muted',e.role+' '+(e.name||'Unknown')+': '+(e.key?landGroupName(e.key)+' via '+e.method:e.reason),details);
 if(!c.candidates?.length){landEl('small','land-muted','No landing-based candidate.',details);return;}
 landEl('strong','land-muted','Observed landing candidates — not ownership proof',details);
 for(const h of c.candidates){
   const line=landEl('div','land-candidate',null,details);
   landEl('strong','',landGroupName(h.key),line);
   landEl('small','land-muted',h.count+' landed · '+h.exclusive+' exclusive · '+h.estimated+' estimated'+(h.alreadyAssigned?' · already assigned elsewhere':''),line);
 }
}
function landRenderList(){
 const list=$('land-roster');list.replaceChildren();for(const tab of document.querySelectorAll('[data-land-tab]')){tab.classList.toggle('active',tab.dataset.landTab===landTab);tab.setAttribute('aria-selected',String(tab.dataset.landTab===landTab))}
 if(landTab==='claims'||landTab==='issues'){
   if(!dropReview){landEl('p','land-empty','Import a Vital map to see claims and matching diagnostics.',list);return}
   const q=normalizedName($('land-search').value);
   const claims=dropReview.claims.filter(c=>(landTab!=='issues'||c.reason||c.manual)&&(!q||normalizedName(c.owner+' '+(c.reason||'')).includes(q)));
   for(const c of claims){
     const card=landEl('div','land-team-card',null,list);const name=landBtn(card,c.owner,()=>landSelectClaim(c),'land-player-name');name.disabled=!c.poly;
     landEl('small','land-muted',c.reason||landGroupName(c.key)+' · '+c.method,card);
     if(c.poly){landEl('small','land-muted',c.occupants.length+' landings'+(c.contested?' · Multiple teams':c.multiTeam?' · Shared area':'')+(c.overlapCount?' · '+c.overlapCount+' overlap':''),card)}
     if(c.poly&&(!c.key||c.manual)){
       landCandidateDetails(c,card);
       const sel=landEl('select','land-assign',null,card);sel.setAttribute('aria-label','Manually assign '+c.owner);const auto=landEl('option','','Automatic / unresolved',sel);auto.value='';
       const ranked=new Map((c.candidates||[]).map((h,i)=>[h.key,i]));const order=[...dropReview.groups].sort((a,b)=>(ranked.get(a[0])??999)-(ranked.get(b[0])??999));
       for(const [key,group] of order){const h=c.candidates?.find(x=>x.key===key);const opt=landEl('option','',(h?'Observed '+h.count+' · ':'')+landGroupName(key)+' — '+group.players.map(p=>p.name).join(', '),sel);opt.value=key}
       sel.value=c.manual?c.key:'';sel.onchange=()=>{if(!sel.value||confirm('Assign '+c.owner+' to '+landGroupName(sel.value)+'? This is a manual override, not proof of ownership.'))setManualDrop(c.index,sel.value);else sel.value=c.manual?c.key:''}
     }
   }
   if(!claims.length)landEl('p','land-empty','No matching claims or issues.',list);
   return;
 }
 const groups=new Map();for(const row of landVisibleRows()){if(!groups.has(row.key))groups.set(row.key,[]);groups.get(row.key).push(row)}
 for(const [key,rows] of groups){const card=landEl('div','land-team-card',null,list);const head=landEl('div','land-team-head',null,card);const title=landEl('strong','',landGroupName(key),head);title.style.color=teamColor(rows[0].p.team);landEl('small','land-muted',rows[0].assigned.map(c=>c.owner).join(' / ')||'No matched claim',card);for(const row of rows)landPlayerCard(row,card)}
 if(!groups.size)landEl('p','land-empty','No players match the current filters.',list);
}
function landDraw(){
 const svg=landSVG();svg.replaceChildren();landNode('image',{href:mapImg.src||MAP_SRC,width:1000,height:1000,preserveAspectRatio:'none'});
 if($('drop-overlay').checked&&dropReview)for(const c of dropReview.claims){if(!c.poly)continue;const selected=landSelection?.type==='claim'&&landSelection.id===c.index;const n=landNode('polygon',{points:c.poly.map(v=>landPoint(...v).join(',')).join(' '),fill:selected?'#f4c660':c.multiTeam?'#ff875d':'#f4c660','fill-opacity':selected?.25:.075,stroke:selected?'#ffffff':c.multiTeam?'#ff916c':c.key?'#f4c660':'#a9b6c8','stroke-width':selected?3:1.5,'vector-effect':'non-scaling-stroke',class:'land-claim-shape',tabindex:0,role:'button','aria-label':c.owner});if(!c.key)n.setAttribute('stroke-dasharray','5 4');n.dataset.claim=c.index;landNode('title',{},n).textContent=c.owner+' · '+c.occupants.length+' landings'+(c.contested?' · Contested':'');n.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();landSelectClaim(c)}}}
 landRenderPoints=[];
 for(const row of landVisibleRows()){
  if(!row.s)continue;const [x,y]=landPoint(row.s[1],row.s[2]);const selected=landSelection?.type==='player'&&landSelection.id===row.p.id;
  const g=landNode('g',{class:'land-dot',tabindex:0,role:'button','aria-label':row.p.name});g.dataset.player=String(row.p.id);
  landNode('circle',{cx:x,cy:y,r:selected?8:5.5,fill:teamColor(row.p.team),stroke:row.state==='outside'?(row.quality==='estimated'?'#eeb66e':'#ff7777'):selected?'#fff':'#101520','stroke-width':selected?3:1.4,'vector-effect':'non-scaling-stroke','stroke-dasharray':row.quality==='estimated'?'3 2':'none'},g);
  landNode('circle',{cx:x,cy:y,r:10,fill:'transparent'},g);
  landNode('title',{},g).textContent=row.p.name+' · '+landGroupName(row.key)+' · '+fmtGriefTime(gameClock(row.s[0]))+' · '+(row.landed.map(c=>c.owner).join(' / ')||'No mapped drop');
  if(selected||landingSides||$('land-labels').checked){const t=landNode('text',{x:x+7,y:y-7,fill:'#fff',stroke:'#101520','stroke-width':2,'paint-order':'stroke','font-size':11,'pointer-events':'none'},g);t.textContent=row.p.name}
  g.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();landSelectPlayer(row)}};landRenderPoints.push({row,x,y});
 }
}
function openWkeyLandings(w){jumpToKill(w.e,w.tc-4,w.A);$('land-outside').checked=false;landingSides=[w.A,w.B];landSelection=null;landView=null;landTab='teams';openLandingMap()}
function openLandingMap(){
 if(!model?.roster){showToast('Open a replay before using the landing map.');return;}const dialog=$('land-dialog');const fresh=!dialog.open||landLastCode!==model.__code;
 if(fresh){landLastCode=model.__code;landView=null;landSelection=null;$('land-search').value='';if(!dialog.open){setPlaying(false);dialog.showModal()}}
 $('land-title').textContent=landingSides?'W-key · team landings':'Landing review';$('land-outside').disabled=!dropReview;
 if(!dropReview)$('land-outside').checked=false;
 landRenderSummary();landRenderList();landRenderSelection();landDraw();
 if(!landView){landFit();if(landingSides&&landRenderPoints.length)landFocus(landRenderPoints.map(({x,y})=>[x,y]));}
}
function initializeLandingReview() {
const ls=landSVG();
ls.addEventListener('wheel',e=>{e.preventDefault();landZoom(Math.exp(Math.max(-350,Math.min(350,e.deltaY))*.0025),landClient(e))},{passive:false});
ls.addEventListener('pointerdown',e=>{if(e.button!==0)return;landDrag={x:e.clientX,y:e.clientY,v:{...landView},target:e.target,moved:false,id:e.pointerId};ls.setPointerCapture(e.pointerId)});
ls.addEventListener('pointermove',e=>{if(!landDrag||e.pointerId!==landDrag.id)return;const d=landDrag,dx=e.clientX-d.x,dy=e.clientY-d.y;if(Math.hypot(dx,dy)>4)d.moved=true;if(d.moved){const scale=Math.min(ls.clientWidth,ls.clientHeight)/d.v.w;ls.classList.add('dragging');landSetView(d.v.x-dx/scale,d.v.y-dy/scale,d.v.w)}});
ls.addEventListener('pointerup',e=>{const d=landDrag;if(!d||e.pointerId!==d.id)return;landDrag=null;ls.classList.remove('dragging');if(d.moved)return;const target=d.target.closest('[data-player],[data-claim]');if(target?.dataset.player!=null){const row=landRows().find(r=>String(r.p.id)===target.dataset.player);if(row)landSelectPlayer(row,false)}else if(target?.dataset.claim!=null){const c=dropReview?.claims[Number(target.dataset.claim)];if(c)landSelectClaim(c,false)}else{landSelection=null;landDraw();landRenderSelection()}});
ls.addEventListener('pointercancel',()=>{landDrag=null;ls.classList.remove('dragging')});
$('land-plus').onclick=()=>landZoom(.72);$('land-minus').onclick=()=>landZoom(1.39);$('land-fit').onclick=landFit;
$('btn-landmap').onclick=$('land-all').onclick=()=>{landingSides=null;landView=null;landSelection=null;landTab='teams';$('land-search').value='';$('land-outside').checked=false;openLandingMap()};
$('land-close').onclick=()=>$('land-dialog').close();
$('drop-overlay').onchange=() => {if($('land-dialog').open)landDraw()};
$('land-outside').onchange=()=>{landRenderList();landDraw()};
$('land-labels').onchange=landDraw;
$('land-search').oninput=()=>{landRenderList();landDraw()};
for(const tab of document.querySelectorAll('[data-land-tab]'))tab.onclick=()=>{landTab=tab.dataset.landTab;landRenderList()};

}
// app.js defines the shared DOM helper and replay state after this script loads.
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initializeLandingReview, {once:true});
else initializeLandingReview();
