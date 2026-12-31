'use strict';

const { app, BrowserWindow, session, desktopCapturer, ipcMain, protocol } = require('electron');
const path = require('path');
const { spawn, execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const isWayland = process.platform === 'linux' &&
  (process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY);

app.setName('vhs-screen');
// video.audioTracks: выбор звуковой дорожки в файлах с несколькими дорожками
app.commandLine.appendSwitch('enable-blink-features', 'AudioVideoTracks');
if (process.platform === 'linux') app.setDesktopName('vhs-screen.desktop');

// vhsaudio://: звуковая дорожка файла, перекодированная ffmpeg на лету
protocol.registerSchemesAsPrivileged([{
  scheme: 'vhsaudio',
  privileges: { standard: true, secure: true, stream: true, corsEnabled: true, supportFetchAPI: true },
}]);

// Сайты охотнее работают с обычным Chrome UA, без токена Electron
app.userAgentFallback = app.userAgentFallback.replace(/\s?(Electron|vhs-screen)\/\S+/g, '');

let win = null;        // VHS-экран
let browserWin = null; // встроенный браузер

function createMain() {
  win = new BrowserWindow({
    title: 'VHS-экран',
    fullscreen: true,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    icon: path.join(ROOT, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.setMenu(null);
  win.loadFile(path.join(ROOT, 'index.html'));
  win.on('closed', () => {
    win = null;
    if (browserWin) browserWin.destroy();
  });
}

function createBrowser(url) {
  browserWin = new BrowserWindow({
    title: 'VHS — браузер',
    width: 1280,
    height: 800,
    backgroundColor: '#111111',
    autoHideMenuBar: true,
    icon: path.join(ROOT, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'browser-preload.js'),
      webviewTag: true,
      // фуллскрин видео растягивается только внутри окна, а не на весь монитор
      disableHtmlFullscreenWindowResize: true,
      backgroundThrottling: false,
    },
  });
  browserWin.setMenu(null);
  browserWin.loadFile(path.join(__dirname, 'browser.html'), { query: { url } });
  // постоянное название, чтобы окно легко найти в системном выборе окна
  browserWin.on('page-title-updated', (e) => e.preventDefault());
  browserWin.on('closed', () => { browserWin = null; });
}

/* ---------- getDisplayMedia → выбор окна/экрана ---------- */

let pickResolve = null;

function askRendererToPick(list) {
  return new Promise((resolve) => {
    if (pickResolve) pickResolve(null);
    pickResolve = resolve;
    win.webContents.send('pick-source', list);
  });
}

ipcMain.on('source-picked', (_e, id) => {
  if (pickResolve) { pickResolve(id); pickResolve = null; }
});

function setupDisplayMedia() {
  // Electron по умолчанию отвечает «разрешено» на любую проверку, и Chromium считает, что у страницы
  // есть камера и микрофон. С таким доступом WebRTC отдаёт голые адреса 192.168.x.x вместо имени .local,
  // а планшетный браузер к ним не соединяется: трансляция висит на checking. Сам захват это не трогает:
  // он идёт через запросы (setDisplayMediaRequestHandler), а не через проверки.
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission !== 'media');
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      // На Wayland это само открывает системный диалог и возвращает один выбранный источник
      const sources = await desktopCapturer.getSources({
        types: ['window', 'screen'],
        thumbnailSize: { width: 320, height: 200 },
      });
      if (!sources.length) return callback({});
      if (sources.length === 1) return callback({ video: sources[0] });

      const own = new Set([win?.getMediaSourceId()]);
      const list = sources
        .filter((s) => !own.has(s.id))
        .map((s) => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL() }));
      const id = await askRendererToPick(list);
      const chosen = sources.find((s) => s.id === id);
      callback(chosen ? { video: chosen } : {});
    } catch (e) {
      console.error(e);
      callback({});
    }
  });
}

/* ---------- IPC ---------- */

ipcMain.handle('info', () => ({ wayland: isWayland, platform: process.platform }));

ipcMain.handle('open-browser', (_e, url) => {
  if (!browserWin) return createBrowser(url || 'https://www.youtube.com');
  if (url) browserWin.webContents.send('navigate', url);
  browserWin.show();
  browserWin.focus();
});

ipcMain.handle('browser-source-id', () => (browserWin ? browserWin.getMediaSourceId() : null));

ipcMain.on('focus-browser', () => {
  if (browserWin) { browserWin.show(); browserWin.focus(); }
});

// из окна браузера: «Смотреть в VHS»
ipcMain.on('watch-in-vhs', () => {
  if (!win) return;
  win.show();
  win.focus();
  win.webContents.send('capture-browser');
});

ipcMain.on('toggle-fullscreen', () => { if (win) win.setFullScreen(!win.isFullScreen()); });
ipcMain.on('quit', () => app.quit());

/* ---------- управление видео во встроенном браузере ---------- */

let guest = null;      // webContents страницы во встроенном браузере
let mediaFrame = null; // фрейм, где нашлось главное видео

// Ищет главное <video> во фрейме: играющее и самое большое
const FIND_VIDEO = `(() => {
  const vs = [...document.querySelectorAll('video')].filter(v => v.readyState > 0 || v.currentSrc);
  if (!vs.length) return null;
  const score = v => { const r = v.getBoundingClientRect(); return (v.paused ? 0 : 1e9) + r.width * r.height; };
  vs.sort((a, b) => score(b) - score(a));
  window.__vhsVideo = vs[0];
  return vs[0];
})()`;

const STATE = `(() => { const v = ${FIND_VIDEO}; if (!v) return null;
  const r = v.getBoundingClientRect();
  return { paused: v.paused, ended: v.ended, time: v.currentTime, duration: isFinite(v.duration) ? v.duration : 0,
           volume: v.volume, muted: v.muted, score: (v.paused ? 0 : 1e9) + r.width * r.height }; })()`;

const COMMANDS = {
  toggle: () => `v.paused ? v.play() : v.pause()`,
  play: () => `v.play()`,
  pause: () => `v.pause()`,
  seek: (d) => `v.currentTime = Math.max(0, v.currentTime + ${Number(d) || 0})`,
  seekTo: (t) => `v.currentTime = ${Number(t) || 0}`,
  volume: (x) => { const n = Math.min(1, Math.max(0, Number(x) || 0)); return `(v.volume = ${n}, v.muted = ${n === 0 ? 'v.muted' : 'false'})`; },
  mute: () => `v.muted = !v.muted`,
};

async function findMedia() {
  if (!guest || guest.isDestroyed()) return null;
  let best = null;
  for (const frame of guest.mainFrame.framesInSubtree) {
    try {
      const st = await frame.executeJavaScript(STATE);
      if (st && (!best || st.score > best.st.score)) best = { frame, st };
    } catch { /* фрейм ещё грузится или уже закрыт */ }
  }
  mediaFrame = best ? best.frame : null;
  return best ? best.st : null;
}

ipcMain.handle('media-state', () => findMedia());

ipcMain.handle('media-command', async (_e, cmd, arg) => {
  if (!COMMANDS[cmd]) return null;
  if (!mediaFrame || mediaFrame.isDestroyed?.()) await findMedia();
  if (!mediaFrame) return null;
  try {
    await mediaFrame.executeJavaScript(
      `(() => { const v = window.__vhsVideo && window.__vhsVideo.isConnected ? window.__vhsVideo : ${FIND_VIDEO};
        if (v) { const p = (${COMMANDS[cmd](arg)}); if (p && p.catch) p.catch(() => {}); } })()`, true);
  } catch (e) { mediaFrame = null; }
  return findMedia();
});

// ссылки «в новом окне» внутри встроенного браузера открываем в нём же
app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() === 'webview') {
    guest = contents;
    mediaFrame = null;
    contents.on('did-navigate', () => { mediaFrame = null; });
    contents.on('destroyed', () => { if (guest === contents) { guest = null; mediaFrame = null; } });
    contents.setWindowOpenHandler(({ url }) => {
      contents.loadURL(url);
      return { action: 'deny' };
    });
  }
});

/* ---------------- звуковые дорожки через ffmpeg ----------------
   Chromium не играет AC3, DTS, TrueHD и т. п., а в фильмах .mkv они почти всегда.
   ffprobe перечисляет дорожки, ffmpeg отдаёт выбранную в Opus с нужной секунды. */

const probedFiles = new Set(); // отдаём только файлы, которые открыл сам пользователь
const audioProcs = new Set();

ipcMain.handle('probe-audio', (_e, file) => new Promise((resolve) => {
  if (typeof file !== 'string' || !file) return resolve({ error: 'nopath' });
  execFile('ffprobe', ['-v', 'error', '-select_streams', 'a',
    '-show_entries', 'stream=index,codec_name,channels:stream_tags=language,title:stream_disposition=default',
    '-of', 'json', file], { maxBuffer: 4 << 20 }, (err, out) => {
    if (err) return resolve({ error: err.code === 'ENOENT' ? 'noffmpeg' : 'probe' });
    try {
      const tracks = (JSON.parse(out).streams || []).map((s) => ({
        index: s.index, codec: s.codec_name || '', channels: s.channels || 0,
        lang: s.tags?.language || '', title: s.tags?.title || '', def: !!s.disposition?.default,
      }));
      probedFiles.add(file);
      resolve({ tracks });
    } catch { resolve({ error: 'probe' }); }
  });
}));

function audioResponse(req) {
  const u = new URL(req.url);
  const file = u.searchParams.get('p') || '';
  const index = parseInt(u.searchParams.get('i'), 10);
  const t = Math.max(0, parseFloat(u.searchParams.get('t')) || 0);
  if (!probedFiles.has(file) || !(index >= 0)) return new Response('forbidden', { status: 403 });

  const proc = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-ss', t.toFixed(3), '-i', file,
    '-map', '0:' + index, '-vn', '-sn', '-dn', '-ac', '2', '-c:a', 'libopus', '-b:a', '160k',
    '-f', 'webm', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
  audioProcs.add(proc);
  const done = () => { audioProcs.delete(proc); if (proc.exitCode === null) proc.kill('SIGKILL'); };
  proc.on('exit', () => audioProcs.delete(proc));

  // с обратным давлением: ffmpeg быстрее реального времени, не копим весь фильм в памяти
  const body = new ReadableStream({
    start(c) {
      proc.stdout.on('data', (d) => {
        try { c.enqueue(new Uint8Array(d)); } catch { return done(); }
        if (c.desiredSize <= 0) proc.stdout.pause();
      });
      proc.stdout.on('end', () => { try { c.close(); } catch {} });
      proc.on('error', (e) => { try { c.error(e); } catch {} });
    },
    pull() { proc.stdout.resume(); },
    cancel: done,
  }, { highWaterMark: 1 << 20, size: (ch) => ch.byteLength });
  return new Response(body, { headers: { 'Content-Type': 'audio/webm', 'Access-Control-Allow-Origin': '*' } });
}

app.on('will-quit', () => { for (const p of audioProcs) p.kill('SIGKILL'); });

app.whenReady().then(() => {
  protocol.handle('vhsaudio', audioResponse);
  setupDisplayMedia();
  createMain();
});

app.on('window-all-closed', () => app.quit());
