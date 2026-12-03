'use strict';

const path = require('path');
const fs = require('node:fs');
const express = require('express');
const routes = require('./src/routes');
const { attachUser, hasUsers, seedAdminFromEnv } = require('./src/auth');
const { DATA_DIR, PARSED_DIR } = require('./src/paths');

function extractVitalClaims(payload){
 const players=payload.players;
 const person=p=>{
  if(!p||typeof p!=='object')return null;
  const id=typeof p.epicId==='string'?p.epicId:typeof p.epicAccountId==='string'?p.epicAccountId:'';
  const name=typeof p.epicName==='string'?p.epicName:typeof p.displayName==='string'?p.displayName:'';
  return id||name?{id,name}:null;
 };
 const teamId=p=>{const v=p?.registeredTeamId??p?.teamId??p?.team?.id;return typeof v==='string'||typeof v==='number'?String(v):null};
 const memberLists=p=>[p?.teammates,p?.teamMembers,p?.team?.members,p?.team?.players].filter(Array.isArray);
 const teams=Array.isArray(payload.teams)?payload.teams:[];
 const claims=players.filter(p=>p.marked).map(p=>{
  const id=teamId(p);const people=[];
  for(const a of memberLists(p))people.push(...a);
  if(id!==null){
   people.push(...players.filter(q=>q!==p&&teamId(q)===id));
   for(const t of teams){if(String(t.id??t.teamId??'')===id){for(const a of [t.members,t.players])if(Array.isArray(a))people.push(...a)}}
  }
  const owner=person(p)||{id:'',name:''};const seen=new Set([JSON.stringify(owner)]);
  const members=people.map(person).filter(q=>{if(!q)return false;const k=JSON.stringify(q);if(seen.has(k))return false;seen.add(k);return true});
  return {...owner,shape:p.marker?.type==='SHAPE'?p.marker.coordinates:null,members,registrationTeamId:id};
 });
 return {name:payload.mapInfo?.name,claims,registration:{claimsWithMembers:claims.filter(c=>c.members.length).length,total:claims.length}};
}

const app = express();
const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');
// Behind a reverse proxy / Cloudflare, set TRUST_PROXY (e.g. 1) so req.ip is the
// real client -- the login rate limit keys on it.
if (process.env.TRUST_PROXY) {
  const tp = process.env.TRUST_PROXY;
  app.set('trust proxy', /^\d+$/.test(tp) ? Number(tp) : tp);
}

// Desktop app: everyone who reaches the server is the admin, so answer only the app's own window.
// The Host check stops DNS rebinding; the Origin check stops other websites posting to localhost.
if (process.env.FN2D_DESKTOP === '1') {
  app.use((req, res, next) => {
    const self = `127.0.0.1:${req.socket.localPort}`;
    const { host, origin } = req.headers;
    if (host !== self || (origin && origin !== `http://${self}`)) return res.status(403).end();
    next();
  });
}

// Before we listen, so the env-configured admin exists before the first request.
const seeded = seedAdminFromEnv();

app.use(express.json({ limit: '4mb' }));
if (process.env.FN2D_DESKTOP === '1') {
  app.get('/api/recent-cached', (_req,res) => {
    try {
      const rows = [];
      for(const entry of fs.readdirSync(PARSED_DIR,{withFileTypes:true})){
        if(!entry.isFile()||!/^([a-f0-9]{32})\.json$/.test(entry.name))continue;
        try {
          const stat=fs.lstatSync(path.join(PARSED_DIR,entry.name));
          if(stat.isFile()&&stat.size>0)rows.push({code:entry.name.slice(0,32),opened:stat.mtimeMs,label:'Previously cached replay',playlist:''});
        }catch{}
      }
      res.set('Cache-Control','no-store').json(rows.sort((a,b)=>b.opened-a.opened).slice(0,50));
    }catch{res.status(500).json({error:'Could not read the replay cache.'});}
  });
  app.get('/api/vital-drop/:id', async (req, res) => {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(req.params.id)) return res.sendStatus(400);
    try {
      const response = await fetch('https://vitalscrims.com/api/snapshot?lobbyId=' + req.params.id,
        { signal: AbortSignal.timeout(15000), redirect: 'error' });
      if (!response.ok) return res.status(502).json({error:'Vital could not provide this lobby.'});
      const {payload} = await response.json();
      if (!Array.isArray(payload?.players)) return res.status(422).json({error:'No assignment list available.'});
      res.json(extractVitalClaims(payload));
    } catch { res.status(502).json({error:'Could not load the Vital map. Check the link and try again.'}); }
  });
}
app.use('/api', attachUser, routes);
// Map tile pyramids, if any are in DATA_DIR/tiles/<build>/<z>/<x>/<y>.webp (serves nothing when the folder is absent).
// Mounted before the no-store header below because tiles never change once written, so the browser may keep them.
app.use('/tiles', express.static(path.join(DATA_DIR, 'tiles'), { etag: false, lastModified: false, maxAge: '7d' }));
// Never cache the static app assets -- this is a local dev tool and stale
// app.js after an edit is pure friction.
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { etag: false, lastModified: false }));

// Deep link: /<replay code>[/<epic id or name>] serves the app, which downloads that replay and
// (when an id/name follows) focuses that player at the moment they land. See "Deep link" in app.js.
app.get(/^\/[0-9a-f]{32}(?:\/[^/]+)?\/?$/i, (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// HOST unset = every interface (Railway); the desktop app sets 127.0.0.1 so the LAN can't reach it.
const server = app.listen(PORT, process.env.HOST, () => {
  const url = `http://localhost:${server.address().port}`;
  console.log(`\n  Ready  ->  ${url}`);
  console.log(`  Data   ->  ${DATA_DIR}`);
  if (seeded) console.log(`  Admin  ->  created "${seeded}" from ADMIN_USER / ADMIN_PASSWORD`);
  if (!hasUsers()) console.log('  No accounts yet -- create the admin:  npm run create-admin -- <username> <password>');
  // `npm start` builds the parser before we get here; a bare `node server.js`
  // (or `npm run serve`) leaves that to the first replay.
  if (!process.env.FN2D_PREBUILT) console.log('  The first replay you parse is slow (~30-60s) while the C# parser builds.');
  console.log();
});

// As PID 1 in a container Node ignores SIGTERM unless it has a handler, which
// turns every redeploy into a wait-then-SIGKILL. Board / user writes are atomic
// renames, so exiting straight away can't leave a half-written file.
process.on('SIGTERM', () => process.exit(0));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ✗ Port ${PORT} is already in use -- is the viewer already running?`);
    console.error('    Close the other one, or set the PORT environment variable to a different number.\n');
    process.exit(1);
  }
  throw err;
});

module.exports = server;
