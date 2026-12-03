'use strict';

const { app, dialog, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const repo = 'consealmente/fortnite-replay-viewer-mac';
const root = path.resolve(__dirname, '..');
const assetName = 'Vital-Viewer-Mac-Update.json';
const allowedFiles = new Set([
  'package.json', 'server.js', 'desktop/main.js', 'desktop/updates.js',
  'public/app.js', 'public/index.html', 'public/style.css', 'public/grief-review.js',
  'public/drop-review.js', 'public/landing-review-map.js', 'public/saved-vital-lobby.json',
]);
const limit = 8 * 1024 * 1024;
let busy = false;

function newer(tag, current) {
  const parse = value => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value)?.slice(1).map(Number);
  const a = parse(tag), b = parse(current);
  return !!(a && b && a.map((n, i) => n - b[i]).find(Boolean) > 0);
}

function validate(bundle, current) {
  if (process.platform !== 'darwin' || bundle.platform !== 'darwin' || !newer(bundle.version, current) || !bundle.files || Object.keys(bundle.files).length !== allowedFiles.size) {
    throw Error('The update package is incomplete or uses an invalid version.');
  }
  const files = {};
  for (const [name, content] of Object.entries(bundle.files)) {
    if (!allowedFiles.has(name) || typeof content !== 'string' || !content.length) {
      throw Error('The package contains an unsupported file.');
    }
    files[name] = Buffer.from(content, 'base64');
  }
  const pkg = JSON.parse(files['package.json']);
  if (pkg.version !== bundle.version || pkg.main !== 'desktop/main.js') throw Error('Invalid app metadata.');
  return files;
}

const pendingPath = () => path.join(app.getPath('userData'), 'pending-viewer-mac-update.json');

function applyPending() {
  const pending = pendingPath();
  const work = path.join(root, '.update-staging');
  if (!fs.existsSync(pending)) {
    if (fs.existsSync(work)) fs.rmSync(work, { recursive: true, force: true });
    return false;
  }
  const journal = path.join(work, 'journal.json');
  try {
    if (fs.existsSync(journal)) {
      const saved = JSON.parse(fs.readFileSync(journal));
      for (const name of saved) {
        if (!allowedFiles.has(name)) throw Error('Invalid update journal.');
        fs.copyFileSync(path.join(work, 'backup', name), path.join(root, name));
      }
    }
    fs.rmSync(work, { recursive: true, force: true });
    const bundle = JSON.parse(fs.readFileSync(pending));
    const files = validate(bundle, require('../package.json').version);
    const names = Object.keys(files);
    for (const name of names) {
      const backup = path.join(work, 'backup', name);
      const staged = path.join(work, 'new', name);
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.copyFileSync(path.join(root, name), backup);
      fs.writeFileSync(staged, files[name]);
    }
    fs.writeFileSync(journal, JSON.stringify(names));
    try {
      // Keep startup code intact until the rest of the update is in place.
      for (const name of [...names.filter(n => !n.startsWith('desktop/')), 'desktop/main.js', 'desktop/updates.js']) {
        fs.renameSync(path.join(work, 'new', name), path.join(root, name));
      }
      fs.unlinkSync(pending);
    } catch (error) {
      for (const name of names) fs.copyFileSync(path.join(work, 'backup', name), path.join(root, name));
      fs.rmSync(work, { recursive: true, force: true });
      throw error;
    }
    fs.rmSync(work, { recursive: true, force: true });
    return true;
  } catch (error) {
    dialog.showErrorBox('Replay Viewer update failed', error.message);
    // Keep the journal and pending update if recovery itself could not complete.
    if (fs.existsSync(journal)) throw error;
    fs.rmSync(pending, { force: true });
    return false;
  }
}

async function checkForUpdate(win, manual = false) {
  if (busy || win.isDestroyed()) return;
  busy = true;
  const current = require('../package.json').version;
  const message = (text, detail) => dialog.showMessageBox(win, { message: text, detail });
  try {
    const response = await net.fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404) {
      if (manual) await message('No update published yet', `Installed version: ${current}`);
      return;
    }
    if (!response.ok) throw Error(`GitHub returned HTTP ${response.status}.`);
    const release = await response.json();
    if (!newer(release.tag_name, current)) {
      if (manual) await message('Replay Viewer is up to date', `Installed version: ${current}`);
      return;
    }
    const asset = release.assets?.find(item => item.name === assetName);
    if (!asset || !/^sha256:[0-9a-f]{64}$/.test(asset.digest) || !asset.size || asset.size > limit) {
      if (manual) await message('Update package unavailable', 'This release needs a verified app update asset.');
      return;
    }
    const { response: choice } = await dialog.showMessageBox(win, {
      type: 'info', message: `Replay Viewer ${release.tag_name} is available`,
      detail: `Installed version: ${current}\n\n${String(release.body ?? '').slice(0, 1800)}`,
      buttons: ['Download & restart', 'Later'], cancelId: 1,
    });
    if (choice !== 0) return;
    const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(release.tag_name)}/${assetName}`;
    const download = await net.fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!download.ok) throw Error('GitHub could not provide the update file.');
    const chunks = [];
    let size = 0;
    for await (const chunk of download.body) {
      size += chunk.length;
      if (size > asset.size) throw Error('The update exceeded its expected size.');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (size !== asset.size || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== asset.digest) {
      throw Error('The update failed its integrity check.');
    }
    const bundle = JSON.parse(bytes);
    if ('v' + bundle.version !== release.tag_name) throw Error('Package version does not match the GitHub tag.');
    validate(bundle, current);
    fs.accessSync(root, fs.constants.W_OK);
    const pending = pendingPath();
    fs.writeFileSync(pending + '.tmp', bytes);
    fs.renameSync(pending + '.tmp', pending);
    app.relaunch(app.isPackaged ? {} : {execPath:process.execPath,args:[root]});
    app.quit();
  } catch (error) {
    if (!win.isDestroyed()) await message('Could not complete the update check', error.message);
  } finally {
    busy = false;
  }
}

module.exports = { applyPending, checkForUpdate };
