'use strict';

/* ============================================================================
   The desktop app. Starts the viewer's server inside this process, reachable
   only from this machine, and shows it in its own window. Closing the window
   quits the app and the server with it.

     npm run app    run it from the source tree (parser via `dotnet`, like npm start)
     npm run dist   build the Windows installer into dist/ (parser bundled, no .NET needed)

   Desktop mode (FN2D_DESKTOP=1) has no sign-in: whoever opens the app is the
   one admin (src/auth.js). Data goes to %APPDATA%\2D Replay Viewer\data.
   ==========================================================================*/

const path = require('path');
const { once } = require('events');
const fs = require('node:fs');
const { app, BrowserWindow, dialog, Menu, shell } = require('electron');

const { applyPending, checkForUpdate } = require('./updates');

// Fixed, so the page's origin -- and the settings it keeps in localStorage -- stay the same between launches.
const PORT = 37319;
const ORIGIN = `http://127.0.0.1:${PORT}`;

if (!app.requestSingleInstanceLock()) {
  app.quit(); // already open -- the running copy brings its window forward (second-instance below)
} else if (applyPending()) {
  app.relaunch(app.isPackaged ? {} : {execPath:process.execPath,args:[path.resolve(__dirname,'..')]});
  app.exit(0);
} else {
  // Read by src/paths.js, src/auth.js and server.js when they load, so set before require('../server').
  Object.assign(process.env, {
    FN2D_DESKTOP: '1',
    HOST: '127.0.0.1',
    PORT: String(PORT),
    DATA_DIR: process.env.DATA_DIR || path.join(app.getPath('userData'), 'data'),
    FN2D_PREBUILT: '1', // source tree: run bridge.dll when built (src/bridge.js falls back to `dotnet run`)
  });
  // Not ELECTRON_RUN_AS_NODE here: Chromium's own helper processes inherit this env and die as Node.
  if (process.platform !== 'darwin') throw Error('This is the macOS update channel.');
  const parser = path.resolve(__dirname, '../../run-parser');
  if (!fs.existsSync(parser)) throw Error('Mac replay parser launcher is missing: '+parser);
  process.env.FN2D_BRIDGE = parser;

  const server = require('../server');
  // Ahead of server.js's own handler, which would just exit with nothing on screen.
  server.prependListener('error', (err) => {
    dialog.showErrorBox('2D Replay Viewer can\'t start',
      err.code === 'EADDRINUSE' ? `Another program is using port ${PORT}. Close it and open the viewer again.` : String(err.stack || err));
    app.exit(1);
  });

  let win = null;
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  Promise.all([app.whenReady(), once(server, 'listening')]).then(() => {
    win = new BrowserWindow({ width: 1600, height: 950, backgroundColor: '#0c0f14', autoHideMenuBar: false });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Vital Replay Viewer', submenu: [
        { label: 'About Vital Replay Viewer', click: () => dialog.showMessageBox(win,{message:'Vital Replay Viewer for macOS',detail:'Version '+require('../package.json').version}) },
        { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
      ] },
      { role: 'editMenu' },
      { label: 'Updates', submenu: [
        { label: 'Check for updates…', accelerator:'Command+Shift+U', click: () => checkForUpdate(win, true) },
        { label: 'Installed version: '+require('../package.json').version, enabled:false },
      ] },
      { label:'Replay', submenu:[{label:'Recent replays…',accelerator:'Command+Shift+R',click:()=>win.webContents.executeJavaScript('window.openRecentReplays?.()').catch(console.warn)}] },
      { role: 'viewMenu' }, { role: 'windowMenu' },
    ]));
    win.maximize();
    win.loadURL(ORIGIN).then(() => checkForUpdate(win)).catch(console.warn);

    // Other sites open in the normal browser, never inside the app (which is signed in as admin).
    const ours = (url) => url === ORIGIN || url.startsWith(`${ORIGIN}/`);
    const outside = (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); };
    win.webContents.setWindowOpenHandler(({ url }) => (ours(url) ? { action: 'allow' } : (outside(url), { action: 'deny' })));
    win.webContents.on('will-navigate', (e, url) => { if (!ours(url)) { e.preventDefault(); outside(url); } });
  });
}
