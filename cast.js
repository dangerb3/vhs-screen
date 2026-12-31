'use strict';

/* =========================================================
   Трансляция на другое устройство (планшет, телефон) по QR.
   Компьютер отдаёт захваченное видео по WebRTC (PeerJS),
   эффекты накладываются уже на принимающем устройстве.
   Через брокер PeerJS идёт только установка соединения,
   само видео идёт напрямую между устройствами.
   ========================================================= */

const PeerCtor = window.Peer || (window.peerjs && window.peerjs.Peer);
const ID_PREFIX = 'vhs-screen-';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // без похожих символов

const cast = {
  // отправитель
  peer: null,
  code: null,
  viewers: new Map(),   // peerId → { conn, call }
  lastCrop: '',
  // зритель
  viewerPeer: null,
  hostConn: null,
  remoteState: null,
};

function castCode() {
  let s = '';
  const rnd = crypto.getRandomValues(new Uint8Array(6));
  for (const b of rnd) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return s;
}

/* ---------------- отправитель ---------------- */

// Картинку файла зрителям отдаём через холст: video.captureStream() у H.264 в Electron
// даёт живую дорожку без единого кадра, а копия на холсте работает с любым форматом
let relay = null;

function relayDraw() {
  const w0 = video.videoWidth, h0 = video.videoHeight;
  if (!relay || !w0) return;
  const k = Math.min(1, 1280 / w0);
  const w = Math.round(w0 * k / 2) * 2, h = Math.round(h0 * k / 2) * 2;
  if (relay.canvas.width !== w || relay.canvas.height !== h) { relay.canvas.width = w; relay.canvas.height = h; }
  relay.ctx.drawImage(video, 0, 0, w, h);
}

function relayTrack() {
  if (!relay) {
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    relay = { canvas, ctx: canvas.getContext('2d', { alpha: false }) };
    relay.ctx.fillRect(0, 0, 640, 360);
    relay.track = canvas.captureStream(30).getVideoTracks()[0];
    // каждый новый кадр видео, а на паузе раз в полсекунды, чтобы новый зритель увидел стоп-кадр
    if (video.requestVideoFrameCallback) {
      const onFrame = () => { relayDraw(); video.requestVideoFrameCallback(onFrame); };
      video.requestVideoFrameCallback(onFrame);
      setInterval(() => { if (video.paused) relayDraw(); }, 500);
    } else setInterval(relayDraw, 1000 / 30);
  }
  return relay.track;
}

// поток, который отдаём зрителям
function castOutStream() {
  if (source === 'capture' && stream) return stream;
  if (isLocal()) {
    const ext = window.extOutStream?.(); // звук AC3/DTS через ffmpeg
    const cap = video.captureStream || video.mozCaptureStream;
    const audio = ext ? ext.getAudioTracks() : cap ? cap.call(video).getAudioTracks() : [];
    return new MediaStream([relayTrack(), ...audio]);
  }
  return null;
}

// страница открыта по публичному адресу: ссылку для планшета можно взять из неё
function castPageIsPublic() {
  const local = /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(location.hostname);
  return /^https?:$/.test(location.protocol) && !local;
}

// адрес выложенного сайта: им открываются ссылки для планшета из Electron и с localhost
const DEFAULT_CAST_BASE = 'https://vhs-screen.vercel.app/';

function castBaseUrl() {
  if (castPageIsPublic()) return location.origin + location.pathname;
  return settings.castBase || DEFAULT_CAST_BASE;
}

function castLink() {
  const base = castBaseUrl();
  if (!base) return '';
  const u = new URL(base);
  u.searchParams.set('watch', cast.code);
  return u.toString();
}

function castStart() {
  if (!PeerCtor) return toast('Не загрузилась библиотека PeerJS');
  if (!castOutStream()) return toast('Сначала выбери, что транслировать: захвати вкладку или открой файл');
  if (cast.peer && !cast.peer.destroyed) return castShowModal();

  cast.code = castCode();
  cast.peer = new PeerCtor(ID_PREFIX + cast.code, { debug: 1 });
  castStatus('Подключаюсь к брокеру…');
  castShowModal();

  cast.peer.on('open', () => { castStatus('Жду устройство…'); castRenderModal(); });
  cast.peer.on('connection', (conn) => {
    castStatus('Устройство подключается…');
    castWatchIce(conn.peerConnection, (st) => castStatus(st === 'failed'
      ? 'Не удалось соединиться с устройством: нет прямой связи по сети (VPN? разные сети Wi-Fi?)'
      : 'Связь с устройством: ' + st));
    conn.on('open', () => {
      cast.viewers.set(conn.peer, { conn, call: null });
      castCallViewer(conn.peer);
      conn.send({ type: 'crop', crop: settings.crop });
      castStatus('Смотрят: ' + cast.viewers.size);
      toast('Устройство подключилось');
      castRenderModal();
    });
    conn.on('data', (msg) => {
      if (msg && msg.type === 'cmd' && ['toggle', 'seek', 'seekTo'].includes(msg.cmd)) {
        if (msg.cmd === 'toggle') togglePlay();
        else if (msg.cmd === 'seek') seekBy(Number(msg.arg) || 0);
        else media('seekTo', Number(msg.arg) || 0);
      }
    });
    conn.on('close', () => castDropViewer(conn.peer));
    conn.on('error', () => castDropViewer(conn.peer));
  });
  cast.peer.on('error', (e) => {
    if (e.type === 'unavailable-id') { castStop(true); return castStart(); }
    if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error') {
      castStatus('Нет связи с брокером PeerJS');
    } else console.warn('cast', e);
  });
  cast.peer.on('disconnected', () => { if (cast.peer && !cast.peer.destroyed) cast.peer.reconnect(); });
}

// состояние ICE: на какой стадии застряло соединение
function castWatchIce(pc, report) {
  if (!pc) return;
  pc.addEventListener('iceconnectionstatechange', () => {
    const st = pc.iceConnectionState;
    console.info('cast ice', st);
    if (st === 'failed' || st === 'checking') report(st);
  });
}

function castCallViewer(peerId) {
  const v = cast.viewers.get(peerId);
  const out = castOutStream();
  if (!v || !out || !cast.peer) return;
  if (v.call) v.call.close();
  for (const t of out.getVideoTracks()) if ('contentHint' in t) t.contentHint = 'motion';
  v.call = cast.peer.call(peerId, out);
}

function castDropViewer(peerId) {
  const v = cast.viewers.get(peerId);
  if (!v) return;
  if (v.call) v.call.close();
  cast.viewers.delete(peerId);
  castStatus(cast.viewers.size ? 'Смотрят: ' + cast.viewers.size : 'Жду устройство…');
  castRenderModal();
}

function castStop(silent) {
  for (const v of cast.viewers.values()) {
    try { v.conn.send({ type: 'bye' }); } catch {}
    if (v.call) v.call.close();
    v.conn.close();
  }
  cast.viewers.clear();
  if (cast.peer) cast.peer.destroy();
  cast.peer = null;
  cast.code = null;
  $('#btn-cast').classList.remove('active');
  if (!silent) { castHideModal(); toast('Трансляция остановлена'); }
}

// main.js зовёт это при смене или остановке источника
window.castOnSourceChange = function () {
  if (!cast.peer) return;
  const out = castOutStream();
  for (const [id, v] of cast.viewers) {
    if (out) castCallViewer(id);
    else {
      if (v.call) { v.call.close(); v.call = null; }
      try { v.conn.send({ type: 'stop' }); } catch {}
    }
  }
};

// состояние проигрывания и кадр уходят зрителям
setInterval(() => {
  if (!cast.viewers.size) return;
  const crop = JSON.stringify(settings.crop);
  const msg = { type: 'state', state: mediaState() };
  for (const v of cast.viewers.values()) {
    try {
      v.conn.send(msg);
      if (crop !== cast.lastCrop) v.conn.send({ type: 'crop', crop: settings.crop });
    } catch {}
  }
  cast.lastCrop = crop;
}, 500);

/* ---------------- окно с QR ---------------- */

const castModal = $('#cast-modal');

function castStatus(text) {
  $('#cast-status').textContent = text;
}

function castShowModal() {
  castModal.hidden = false;
  $('#btn-cast').classList.add('active');
  castRenderModal();
}

function castHideModal() { castModal.hidden = true; }

function castRenderModal() {
  if (castModal.hidden) return;
  const link = cast.code ? castLink() : '';
  $('#cast-code').textContent = cast.code ? cast.code.replace(/(...)(...)/, '$1 $2') : '……';
  $('#cast-base-row').hidden = castPageIsPublic();
  $('#cast-base').value = castBaseUrl();
  const qrBox = $('#cast-qr');
  if (link && typeof qrcode === 'function') {
    const qr = qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    qrBox.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
    $('#cast-link').textContent = link;
    $('#cast-link').href = link;
  } else {
    qrBox.innerHTML = '<div class="qr-empty">Укажи адрес сайта ниже, чтобы появился QR-код</div>';
    $('#cast-link').textContent = '';
  }
}

$('#cast-base').addEventListener('change', (e) => {
  let v = e.target.value.trim();
  if (v && !/^https?:\/\//.test(v)) v = 'https://' + v;
  settings.castBase = v;
  save();
  castRenderModal();
});
$('#cast-close').onclick = castHideModal;
$('#cast-stop').onclick = () => castStop();
$('#btn-cast').onclick = castStart;

$('#cast-mute-local').onchange = async (e) => {
  const track = stream && stream.getAudioTracks()[0];
  if (!track) { toast('В захвате нет звука: перезахвати вкладку с галочкой «Поделиться звуком»'); e.target.checked = false; return; }
  try { await track.applyConstraints({ suppressLocalAudioPlayback: e.target.checked }); }
  catch { toast('Браузер не умеет выключать звук на ходу. Выключи звук во вкладке с фильмом'); e.target.checked = false; }
};

/* ---------------- зритель ---------------- */

function castJoin(code) {
  code = (code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length < 4) return toast('Введи код трансляции');
  if (!PeerCtor) return toast('Не загрузилась библиотека PeerJS');
  castLeave(true);
  $('#cast-join').hidden = true;
  document.body.classList.add('panel-hidden'); // на планшете картинка важнее панели
  unlockAudio();
  toast('Подключаюсь к трансляции ' + code + '…');

  const peer = new PeerCtor({ debug: 1 });
  cast.viewerPeer = peer;
  const fail = (msg) => {
    if (cast.viewerPeer !== peer) return;
    castLeave(true);
    toast(msg, 12000);
    castShowJoin(code);
  };
  const brokerTimer = setTimeout(() => fail('Нет связи с брокером PeerJS (0.peerjs.com). Проверь интернет на планшете'), 12000);
  peer.on('open', () => {
    clearTimeout(brokerTimer);
    toast('Нашёл брокер, соединяюсь с компьютером…', 15000);
    const conn = peer.connect(ID_PREFIX + code, { reliable: true });
    cast.hostConn = conn;
    const connTimer = setTimeout(() => fail('Компьютер не отвечает. Планшет и компьютер должны быть в одной сети Wi-Fi; VPN на любом из них может мешать'), 20000);
    castWatchIce(conn.peerConnection, (st) => {
      if (st === 'checking') toast('Ищу путь до компьютера по сети…', 15000);
      else fail('Нет прямой связи с компьютером по сети. Проверь, что оба в одной сети Wi-Fi, и попробуй выключить VPN');
    });
    conn.on('open', () => { clearTimeout(connTimer); toast('Подключено, жду картинку…'); });
    conn.on('data', (msg) => {
      if (!msg) return;
      if (msg.type === 'state') cast.remoteState = msg.state;
      else if (msg.type === 'crop' && Array.isArray(msg.crop)) { settings.crop = msg.crop; save(); }
      else if (msg.type === 'stop') { if (source === 'remote') stopSource(true); toast('На компьютере источник остановлен'); }
      else if (msg.type === 'bye') { castLeave(true); toast('Трансляция закончилась'); }
    });
    conn.on('close', () => {
      if (cast.viewerPeer === peer) { castLeave(true); toast('Связь с компьютером потеряна'); castShowJoin(code); }
    });
  });
  peer.on('call', (call) => {
    call.answer();
    // PeerJS шлёт 'stream' на каждую дорожку (видео и звук): тот же поток второй раз не перезапускаем,
    // иначе stopSource остановит его собственные дорожки и экран станет чёрным
    call.on('stream', (s) => { if (s !== stream) useStream(s, 'remote', false); });
  });
  peer.on('error', (e) => {
    clearTimeout(brokerTimer);
    if (cast.viewerPeer !== peer) return;
    if (e.type === 'peer-unavailable') toast('Трансляция ' + code + ' не найдена. Проверь код');
    else if (e.type === 'network' || e.type === 'server-error') toast('Нет связи с брокером PeerJS');
    else console.warn('cast', e);
    castLeave(true);
    castShowJoin(code);
  });
}

function castLeave(silent) {
  if (cast.viewerPeer) cast.viewerPeer.destroy();
  cast.viewerPeer = null;
  cast.hostConn = null;
  cast.remoteState = null;
  if (source === 'remote') stopSource(silent);
}

// команды зрителя уходят на компьютер
window.castSendCommand = function (cmd, arg) {
  if (cast.hostConn && cast.hostConn.open) cast.hostConn.send({ type: 'cmd', cmd, arg });
};
window.castRemoteState = () => cast.remoteState;

// iOS разрешает звук только если воспроизведение начато прямо из тапа
function unlockAudio() {
  video.muted = false;
  const p = video.play();
  if (p && p.catch) p.catch(() => {});
}

function castShowJoin(code) {
  $('#cast-join-code').textContent = code ? code.replace(/(...)(...)/, '$1 $2') : '';
  $('#cast-join').hidden = false;
  $('#cast-join-btn').onclick = () => castJoin(code);
}

$('#btn-cast-join').onclick = () => castJoin($('#cast-code-input').value);
$('#cast-code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') castJoin(e.target.value); });
$('#cast-join-cancel').onclick = () => { $('#cast-join').hidden = true; };

// открыли по ссылке из QR: ?watch=КОД
const watchCode = new URLSearchParams(location.search).get('watch');
if (watchCode) castShowJoin(watchCode.toUpperCase());
