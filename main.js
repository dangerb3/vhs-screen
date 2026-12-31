'use strict';

/* =========================================================
   VHS-экран: видео (захват вкладки / файл / URL) → WebGL-шейдер
   ========================================================= */

const $ = (s) => document.querySelector(s);
const canvas = $('#screen');
const wrap = $('#screen-wrap');
const gl = canvas.getContext('webgl', { antialias: false, premultipliedAlpha: false });

if (!gl) {
  document.body.innerHTML = '<p style="color:#fff;padding:2em">WebGL недоступен в этом браузере.</p>';
  throw new Error('no webgl');
}

/* ---------------- шейдеры ---------------- */

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main(){ vUv = aPos * .5 + .5; gl_Position = vec4(aPos, 0., 1.); }`;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec2  uRes;
uniform float uTime;
uniform vec4  uCrop;
uniform float uHas;
uniform float uFx;
uniform float uNoise, uTrack, uChroma, uBlur, uJitter, uScan, uCurve, uWear, uGlitch;
uniform sampler2D uOsd;
uniform float uOsdOn;

float h12(vec2 p){
  vec3 p3 = fract(vec3(p.xyx) * .1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(float x){
  float i = floor(x), f = fract(x);
  return mix(h12(vec2(i, 1.7)), h12(vec2(i + 1., 1.7)), f * f * (3. - 2. * f));
}
vec3 toYIQ(vec3 c){
  return vec3(dot(c, vec3(.299, .587, .114)),
              dot(c, vec3(.596, -.274, -.322)),
              dot(c, vec3(.211, -.523, .312)));
}
vec3 toRGB(vec3 c){
  return vec3(c.x + .956 * c.y + .621 * c.z,
              c.x - .272 * c.y - .647 * c.z,
              c.x - 1.106 * c.y + 1.703 * c.z);
}
vec3 samp(vec2 uv){
  uv = clamp(uv, 0., 1.);
  return texture2D(uTex, uCrop.xy + uv * uCrop.zw).rgb;
}

void main(){
  vec2 uv = vUv;
  float t = uTime;

  // режим кадрирования: показываем сырой кадр
  if (uFx < .5) {
    gl_FragColor = vec4(uHas > .5 ? samp(uv) : vec3(0.), 1.);
    return;
  }

  // кривизна кинескопа
  vec2 cc = uv * 2. - 1.;
  float k = uCurve * .11;
  cc *= 1. + k * dot(cc, cc);
  cc /= 1. + k * .6;
  uv = cc * .5 + .5;
  if (uv.x < 0. || uv.x > 1. || uv.y < 0. || uv.y > 1.) { gl_FragColor = vec4(0., 0., 0., 1.); return; }

  float lines = 480.;
  float line  = floor(uv.y * lines);
  float frame = floor(t * 30.);
  float track = clamp(uTrack + uGlitch, 0., 2.);

  // ---- горизонтальные смещения строк ----
  float jit = (h12(vec2(line, frame)) - .5) * .0016 * uJitter;
  jit += (vnoise(uv.y * 9. + t * 1.3) - .5) * .005 * uJitter;
  jit += (vnoise(t * 2.1) - .5) * .003 * uJitter;
  float tvJit = jit; // дрожание самого телевизора, без сбоев плёнки

  // полоса сбитого трекинга, ползёт по кадру
  float bandPos = 1. - fract(t * .09 + vnoise(t * .2) * .3);
  float bandW   = .02 + .07 * track;
  float band    = smoothstep(bandW, 0., abs(uv.y - bandPos));
  band *= track * smoothstep(.25, .75, vnoise(t * .45)) + uGlitch;
  jit  += band * ((h12(vec2(line, frame)) - .5) * .06 + .015);

  // переключение головок внизу кадра
  float hs = smoothstep(.035, 0., uv.y);
  jit += hs * (.01 + .03 * h12(vec2(line, frame))) * (.4 + track);

  // глитч по всему кадру во время перемотки
  jit += uGlitch * (h12(vec2(floor(uv.y * 40.), frame)) - .5) * .08;

  vec3 col;

  if (uHas > .5) {
    vec2 suv = vec2(uv.x + jit, uv.y);

    // яркость: узкое размытие
    float bw = (.15 + uBlur * 1.4) / 480.;
    float y = 0., ws = 0.;
    for (int i = -3; i <= 3; i++) {
      float fi = float(i);
      float w = exp(-fi * fi / 4.5);
      y += toYIQ(samp(suv + vec2(fi * bw, 0.))).x * w;
      ws += w;
    }
    y /= ws;

    // ореолы на контрастных краях (luma peaking)
    float yl = toYIQ(samp(suv - vec2(bw * 5., 0.))).x;
    float yr = toYIQ(samp(suv + vec2(bw * 5., 0.))).x;
    y += (y - .5 * (yl + yr)) * .45 * uBlur;

    // цвет: широкое размытие и сдвиг вправо
    float cw = (.7 + uBlur * 2.6) / 140.;
    float shift = .007 * uChroma;
    vec2 iq = vec2(0.); ws = 0.;
    for (int i = -4; i <= 4; i++) {
      float fi = float(i);
      float w = exp(-fi * fi / 8.);
      iq += toYIQ(samp(suv + vec2(shift + fi * cw * .3, 0.))).yz * w;
      ws += w;
    }
    iq /= ws;

    // цвет плёнки
    iq *= mix(1.2, .65, uWear);
    iq.x += .015 + .02 * uWear;                       // тёплый сдвиг
    iq += (vec2(h12(vec2(floor(uv.x * 70.), line + frame)),
                h12(vec2(line - frame, floor(uv.x * 60.)))) - .5) * .07 * uNoise;
    y = mix(y, y * .88 + .07, .5 + .5 * uWear);       // серые чёрные

    // шум
    y += (h12(gl_FragCoord.xy + fract(t * 7.) * 500.) - .5) * .14 * uNoise;
    float bn = h12(vec2(uv.x * 300. + frame, line));
    y = mix(y, bn, clamp(band * .7, 0., .9));
    y = mix(y, bn * .8, hs * .6);

    // выпадения: короткие белые черточки
    float d = h12(vec2(line, frame));
    if (d > 1. - .0025 * (uWear * 2.5 + uNoise + uGlitch * 4.)) {
      float xs = h12(vec2(line * 1.3, frame));
      float ln = .02 + .12 * h12(vec2(frame, line));
      if (uv.x > xs && uv.x < xs + ln) y = mix(y, 1., .85 * (1. - (uv.x - xs) / ln));
    }

    col = toRGB(vec3(y, iq));
  } else {
    // нет сигнала: снег
    float n = h12(floor(gl_FragCoord.xy / vec2(1.5, 2.)) + fract(t) * 917.);
    n = mix(n, h12(vec2(line, frame)), .25);
    col = vec3(n * .85) * (.85 + .15 * sin(uv.y * 4. - t * 6.));
  }

  // экранное меню видика: идёт через телевизор вместе с картинкой
  if (uOsdOn > .5) {
    vec2 ouv = vec2(uv.x + tvJit * .6, uv.y);
    float px = 1. / uRes.x;
    float sh = 1.6 * px + .0012 * uChroma;            // цветная кайма
    float r = 0., g = 0., b = 0., glow = 0.;
    for (int i = -2; i <= 2; i++) {
      float fi = float(i);
      float w = exp(-fi * fi / 2.);
      r += texture2D(uOsd, ouv + vec2(fi * 1.2 * px - sh, 0.)).a * w;
      g += texture2D(uOsd, ouv + vec2(fi * 1.2 * px, 0.)).a * w;
      b += texture2D(uOsd, ouv + vec2(fi * 1.2 * px + sh, 0.)).a * w;
      glow += texture2D(uOsd, ouv + vec2(fi * 5. * px, 0.)).a * w;
    }
    // тёмная тень, чтобы меню читалось на светлом
    float shadow = texture2D(uOsd, ouv + vec2(-2.5 * px, 2.5 / uRes.y)).a;
    col *= 1. - shadow * .45;
    vec3 o = vec3(r, g, b) / 2.5;                    // сумма весов ≈ 2.5
    glow /= 2.5;
    float flick = .9 + .1 * h12(vec2(line, frame));  // строки текста чуть мерцают
    col = mix(col, vec3(.95, .96, .93), clamp(o * .92 * flick, 0., 1.));
    col += glow * .12;
  }

  // строки развёртки
  float L = min(288., uRes.y / 3.);
  float s = .5 + .5 * cos(uv.y * L * 6.28318);
  col *= 1. - uScan * .45 * s * s;

  // виньетка
  float vig = 16. * uv.x * uv.y * (1. - uv.x) * (1. - uv.y);
  col *= pow(vig, .12 + .2 * uCurve);

  // мягкий край кинескопа
  vec2 e = smoothstep(0., .008 + .01 * uCurve, uv) * smoothstep(0., .008 + .01 * uCurve, 1. - uv);
  col *= e.x * e.y;

  gl_FragColor = vec4(clamp(col, 0., 1.), 1.);
}`;

function compile(type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
  return sh;
}
const prog = gl.createProgram();
gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
gl.useProgram(prog);

const buf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, buf);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
const aPos = gl.getAttribLocation(prog, 'aPos');
gl.enableVertexAttribArray(aPos);
gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

const U = {};
for (const n of ['uTex', 'uOsd', 'uOsdOn', 'uRes', 'uTime', 'uCrop', 'uHas', 'uFx', 'uNoise', 'uTrack', 'uChroma',
  'uBlur', 'uJitter', 'uScan', 'uCurve', 'uWear', 'uGlitch']) U[n] = gl.getUniformLocation(prog, n);

const tex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, tex);
gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.uniform1i(U.uTex, 0);

// текстура экранного меню (блок 1)
const osdCanvas = document.createElement('canvas');
const osdCtx = osdCanvas.getContext('2d');
const osdTex = gl.createTexture();
gl.activeTexture(gl.TEXTURE1);
gl.bindTexture(gl.TEXTURE_2D, osdTex);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
gl.activeTexture(gl.TEXTURE0);
gl.uniform1i(U.uOsd, 1);
let osdKey = '';

// Рисует тексты меню на холст и отдаёт в шейдер, только когда что-то поменялось
function drawOsdTexture() {
  const H = 540;
  const W = Math.round(H * canvas.width / canvas.height);
  const texts = ['#osd-status', '#osd-counter', '#osd-clock', '#osd-date'].map((q) => $(q).textContent);
  const key = W + '|' + texts.join('|');
  if (key === osdKey) return;
  osdKey = key;
  if (osdCanvas.width !== W || osdCanvas.height !== H) { osdCanvas.width = W; osdCanvas.height = H; }
  const c = osdCtx;
  c.clearRect(0, 0, W, H);
  c.fillStyle = '#fff';
  c.font = `700 ${Math.round(H * 0.058)}px ui-monospace, "JetBrains Mono", "DejaVu Sans Mono", monospace`;
  if ('letterSpacing' in c) c.letterSpacing = Math.round(H * 0.005) + 'px';
  const [status, counter, clock, date] = texts;
  c.textBaseline = 'top';
  c.textAlign = 'left';  c.fillText(status, W * 0.09, H * 0.09);
  c.textAlign = 'right'; c.fillText(counter, W * 0.91, H * 0.09);
  c.textBaseline = 'bottom';
  c.textAlign = 'left';  c.fillText(clock, W * 0.09, H * 0.85);
  c.fillText(date, W * 0.09, H * 0.91);
  gl.activeTexture(gl.TEXTURE1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, osdCanvas);
  gl.activeTexture(gl.TEXTURE0);
}

/* ---------------- настройки ---------------- */

const PARAMS = [
  { key: 'noise', label: 'Шум' },
  { key: 'track', label: 'Трекинг' },
  { key: 'chroma', label: 'Сдвиг цвета' },
  { key: 'blur', label: 'Мыло' },
  { key: 'jitter', label: 'Дрожание' },
  { key: 'wear', label: 'Износ плёнки' },
  { key: 'scan', label: 'Строки' },
  { key: 'curve', label: 'Кривизна' },
  { key: 'hiss', label: 'Шипение (звук)' },
];

const PRESETS = {
  'Новая кассета': { noise: .25, track: .1, chroma: .35, blur: .2, jitter: .25, wear: .1, scan: .45, curve: .5 },
  'Прокат-94': { noise: .5, track: .4, chroma: .55, blur: .35, jitter: .45, wear: .4, scan: .5, curve: .55 },
  'Пятая перезапись': { noise: .85, track: .8, chroma: .85, blur: .7, jitter: .75, wear: .85, scan: .55, curve: .6 },
};

const STORE_KEY = 'vhs-screen-settings';
const settings = Object.assign(
  { ...PRESETS['Прокат-94'], aspect: '4:3', osd: true, hiss: 0, crop: [0, 0, 1, 1] },
  JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
);
const save = () => localStorage.setItem(STORE_KEY, JSON.stringify(settings));
// v2: размытие стало мягче, старое сохранённое «мыло» переносим на новую шкалу
if (typeof settings.hiss !== 'number') settings.hiss = settings.hiss ? 0.3 : 0;
if ((settings.v || 1) < 2) {
  settings.blur = Math.min(settings.blur, PRESETS['Прокат-94'].blur);
  settings.v = 2;
  save();
}

/* ---------------- источник видео ---------------- */

const video = document.createElement('video');
video.playsInline = true;
video.loop = false;

let source = null;        // 'capture' | 'file' | 'url' | null
let stream = null;
let captureStart = 0;
let texSize = [16, 9];
let glitch = 0;
let capturingBrowser = false; // захвачен встроенный браузер Electron: им можно управлять

function stopSource(silent) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  extStop();
  capturingBrowser = false;
  remoteState = null;
  video.pause();
  video.removeAttribute('src');
  video.srcObject = null;
  video.load();
  if (source && !silent) osdFlash('STOP ■');
  const was = source;
  source = null;
  if (was && was !== 'remote') window.castOnSourceChange?.();
  updateIdleState();
}

async function startVideo(kind) {
  source = kind;
  glitch = 1.2;
  try { await video.play(); } catch (e) {
    // браузер не дал играть со звуком без тапа: играем без звука
    if (!video.muted) {
      video.muted = true;
      try { await video.play(); toast('Звук выключен браузером, нажми 🔇 чтобы включить'); } catch {}
    }
  }
  osdFlash('PLAY ▶');
  updateIdleState();
  if (kind !== 'remote') window.castOnSourceChange?.();
}

// muted: звук захвата играет в исходном окне; для трансляции на планшете звук нужен
function useStream(s, kind = 'capture', muted = true) {
  stopSource(true);
  stream = s;
  s.getVideoTracks()[0]?.addEventListener('ended', () => { if (stream === s) stopSource(); });
  video.srcObject = s;
  video.muted = muted;
  if (!muted) video.volume = settings.volume ?? 1;
  captureStart = performance.now();
  return startVideo(kind);
}

async function captureTab() {
  if (!navigator.mediaDevices?.getDisplayMedia) { toast('Браузер не умеет захватывать экран'); return false; }
  try {
    const s = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30 }, width: { ideal: 1920 }, displaySurface: 'browser' },
      audio: true, // звук вкладки пригодится для трансляции на планшет
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
    await useStream(s);
    toast(window.vhs
      ? 'Захват пошёл. Если в кадре лишнее, нажми C и выдели фильм'
      : 'Захват пошёл. Разверни плеер в той вкладке на весь экран, если нужно кадрируй (C)');
    return true;
  } catch (e) {
    if (e.name !== 'NotAllowedError') toast('Не получилось захватить: ' + e.message);
    return false;
  }
}

async function openFile(file) {
  if (!file) return;
  stopSource(true);
  await extSetup(file).catch(() => false);
  video.crossOrigin = null;
  video.muted = false;
  video.volume = settings.volume ?? 1;
  video.src = URL.createObjectURL(file);
  await startVideo('file');
  if (ext) extRestart(0);
}

/* ---------------- звуковые дорожки ----------------
   Два пути. Если все дорожки файла браузер играет сам, переключаем video.audioTracks.
   Если есть AC3, DTS и прочее, что Chromium не умеет (в .mkv почти всегда), то в Electron
   звук идёт отдельно: ffmpeg перекодирует выбранную дорожку на лету (vhsaudio://),
   а <audio> держится в такт с видео. */

const audioSel = $('#audio-track');
const PLAYABLE = /^(aac|mp3|opus|vorbis|flac|pcm_\w+)$/;
let ext = null; // { path, tracks, cur, audio, base, gated, aligning }

function nativeTracks() {
  const at = video.audioTracks;
  return at && isLocal() ? Array.from({ length: at.length }, (_, i) => at[i]) : [];
}

function trackName(lang, title, i) {
  lang = lang && lang !== 'und' ? lang.toUpperCase() : '';
  // «AC3 5.1 @ 384 kbps - Многоголосый закадровый» → «Многоголосый закадровый»
  title = (title || '').replace(/^[\w.\s]+@\s*[\d.]+\s*kbps\s*[-–:]?\s*/i, '').trim();
  if (title.toUpperCase() === lang) title = '';
  return [String(i + 1), lang, title].filter(Boolean).join(' · ');
}

function trackChoices() {
  if (ext) return ext.tracks.map((t, i) => ({
    name: trackName(t.lang, t.title || (t.codec.toUpperCase() + (t.channels ? ' ' + t.channels + 'ch' : '')), i),
    on: i === ext.cur }));
  return nativeTracks().map((t, i) => ({ name: trackName(t.language, t.label, i), on: t.enabled }));
}

function refreshAudioTracks() {
  if (ext) for (const t of nativeTracks()) t.enabled = false; // свой звук видео глушим
  const list = trackChoices();
  $('#audio-row').hidden = list.length < 2;
  audioSel.innerHTML = '';
  list.forEach((t, i) => {
    const o = document.createElement('option');
    o.value = i; o.textContent = t.name; o.selected = t.on;
    audioSel.appendChild(o);
  });
}

function setAudioTrack(i) {
  const list = trackChoices();
  if (list.length < 2) return false;
  i = ((i % list.length) + list.length) % list.length;
  if (ext) { ext.cur = i; extRestart(video.currentTime); }
  else nativeTracks().forEach((t, j) => { t.enabled = j === i; });
  audioSel.value = i;
  const name = list[i].name.toUpperCase();
  osdFlash('AUDIO ' + (name.length > 30 ? name.slice(0, 29) + '…' : name), 2000);
  return true;
}

function cycleAudioTrack() {
  const list = trackChoices();
  if (list.length < 2) {
    if (!isLocal()) return;
    if (!video.audioTracks) toast('Этот браузер не умеет переключать звуковые дорожки. Работает в приложении (Electron) и Safari');
    else toast('В этом видео одна звуковая дорожка');
    return;
  }
  setAudioTrack(list.findIndex((t) => t.on) + 1);
}

audioSel.onchange = () => setAudioTrack(Number(audioSel.value));
video.addEventListener('loadedmetadata', refreshAudioTracks);
video.addEventListener('emptied', refreshAudioTracks);
if (video.audioTracks) {
  video.audioTracks.addEventListener('addtrack', refreshAudioTracks);
  video.audioTracks.addEventListener('removetrack', refreshAudioTracks);
}

// открыть внешний звук для файла (только Electron): true, если он нужен и включён
async function extSetup(file) {
  if (!window.vhs?.probeAudio) return false;
  const path = window.vhs.filePath(file);
  if (!path) return false;
  const info = await window.vhs.probeAudio(path);
  if (info.error === 'noffmpeg') {
    toast('Для звука AC3/DTS нужен ffmpeg: sudo dnf install ffmpeg');
    return false;
  }
  const tracks = info.tracks || [];
  if (!tracks.length || tracks.every((t) => PLAYABLE.test(t.codec))) return false;

  const audio = new Audio();
  audio.crossOrigin = 'anonymous'; // иначе captureStream для трансляции запрещён
  audio.preload = 'auto';
  const def = tracks.findIndex((t) => t.def);
  ext = { path, tracks, cur: def < 0 ? 0 : def, audio, base: 0, gated: false, aligning: false };
  audio.onerror = () => { if (ext?.audio === audio) toast('ffmpeg не смог отдать звук этой дорожки'); };
  return true;
}

function extLoad(t) {
  const tr = ext.tracks[ext.cur];
  ext.base = t;
  ext.audio.src = 'vhsaudio://track/?p=' + encodeURIComponent(ext.path) + '&i=' + tr.index + '&t=' + t.toFixed(3);
  ext.audio.load();
}

// звук с новой секунды; видео ждёт, пока звук будет готов
function extRestart(t) {
  if (!video.paused) { ext.gated = true; video.pause(); }
  extLoad(t);
}

function extStop() {
  if (!ext) return;
  ext.audio.pause();
  ext.audio.removeAttribute('src');
  ext.audio.load();
  ext = null;
}

function extSync() {
  if (!ext || !isLocal()) return;
  const a = ext.audio;
  a.volume = video.volume;
  a.muted = video.muted;
  if (ext.aligning) return;
  if (ext.gated) {
    if (a.readyState < 3) return; // HAVE_FUTURE_DATA: звук ещё не набрал буфер
    ext.gated = false;
    const t = ext.base + a.currentTime;
    if (Math.abs(video.currentTime - t) > 0.05) { ext.aligning = true; video.currentTime = t; }
    else { video.play().catch(() => {}); a.play().catch(() => {}); }
    return;
  }
  if (video.paused || video.ended) { if (!a.paused) a.pause(); a.playbackRate = 1; return; }
  if (a.readyState < 3) { ext.gated = true; video.pause(); return; } // звук не успевает: ждём
  if (a.paused) a.play().catch(() => {});
  // мелкий разбег подтягиваем скоростью звука, крупный перезапуском
  const diff = ext.base + a.currentTime - video.currentTime;
  if (Math.abs(diff) > 0.8) extRestart(video.currentTime);
  else a.playbackRate = Math.abs(diff) > 0.04 ? 1 - Math.sign(diff) * 0.03 : 1;
}
setInterval(extSync, 100);

video.addEventListener('seeking', () => {
  if (!ext || ext.aligning) return;
  extRestart(video.currentTime);
});
video.addEventListener('seeked', () => {
  if (!ext || !ext.aligning) return;
  ext.aligning = false;
  video.play().catch(() => {});
  ext.audio.play().catch(() => {});
});

// дорожка для трансляции: картинка из видео, звук из внешнего <audio>
window.extOutStream = function () {
  if (!ext) return null;
  const vs = video.captureStream();
  const as = ext.audio.captureStream();
  return new MediaStream([...vs.getVideoTracks(), ...as.getAudioTracks()]);
};

function openUrl(url) {
  if (!url) return;
  stopSource(true);
  video.crossOrigin = 'anonymous';
  video.muted = false;
  video.volume = settings.volume ?? 1;
  video.src = url;
  video.onerror = () => toast('Видео не загрузилось. Нужна прямая ссылка на файл (не страница, не .m3u8), и сервер должен разрешать CORS');
  startVideo('url');
}

/* ---------------- размеры ---------------- */

function sourceAspect(full) {
  const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
  if (full) return vw / vh;
  const c = settings.crop;
  return (vw * c[2]) / (vh * c[3]);
}

let cropMode = false;

function layout() {
  const W = innerWidth, H = innerHeight;
  let a;
  if (cropMode) a = sourceAspect(true);
  else if (settings.aspect === '4:3') a = 4 / 3;
  else if (settings.aspect === 'source') a = source ? sourceAspect(false) : 4 / 3;
  else a = W / H;

  let w = W, h = W / a;
  if (h > H) { h = H; w = H * a; }
  wrap.style.width = w + 'px';
  wrap.style.height = h + 'px';

  const dpr = Math.min(devicePixelRatio || 1, 2);
  let pw = Math.round(w * dpr), ph = Math.round(h * dpr);
  if (ph > 1080) { pw = Math.round(pw * 1080 / ph); ph = 1080; }
  if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
}

/* ---------------- рендер ---------------- */

function render(now) {
  layout();
  const t = (now / 1000) % 1000;

  let has = 0;
  if (source && video.readyState >= 2 && video.videoWidth) {
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, video);
      has = 1;
    } catch (e) {
      toast('Сервер не разрешает CORS, этот URL так не показать. Открой его во вкладке и захвати вкладку');
      stopSource(true);
    }
  }

  glitch = Math.max(0, glitch - 0.025);

  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.uniform2f(U.uRes, canvas.width, canvas.height);
  gl.uniform1f(U.uTime, t);
  const c = cropMode ? [0, 0, 1, 1] : settings.crop;
  gl.uniform4f(U.uCrop, c[0], c[1], c[2], c[3]);
  gl.uniform1f(U.uHas, has);
  gl.uniform1f(U.uFx, cropMode ? 0 : 1);
  gl.uniform1f(U.uNoise, settings.noise);
  gl.uniform1f(U.uTrack, settings.track);
  gl.uniform1f(U.uChroma, settings.chroma);
  gl.uniform1f(U.uBlur, settings.blur);
  gl.uniform1f(U.uJitter, settings.jitter);
  gl.uniform1f(U.uScan, settings.scan);
  gl.uniform1f(U.uCurve, settings.curve);
  gl.uniform1f(U.uWear, settings.wear);
  const st = mediaState();
  gl.uniform1f(U.uGlitch, glitch + (st && st.paused && has ? 0.15 : 0));
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  updateOsd(now);
  drawOsdTexture();
  gl.uniform1f(U.uOsdOn, settings.osd ? 1 : 0);
  updateControls(st);
  updateHiss(source ? st : null);
  requestAnimationFrame(render);
}

/* ---------------- OSD ---------------- */

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
let osdText = '', osdUntil = 0, infoUntil = 0;

function osdFlash(text, ms = 3000) {
  osdText = text;
  osdUntil = performance.now() + ms;
  // play и перемотка ненадолго показывают и счётчик с часами, как видик
  if (/^(PLAY|FF|REW|STOP)/.test(text)) infoUntil = osdUntil;
}

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function updateOsd(now) {
  let status = '';
  if (now < osdUntil) status = osdText;
  else if (!source) status = 'CH 03';
  else { const st = mediaState(); if (st && st.paused && !st.ended) status = 'PAUSE ❚❚'; }
  // мигание паузы
  const pausedNow = status.startsWith('PAUSE');
  if (pausedNow && Math.floor(now / 600) % 2) status = '';
  $('#osd-status').textContent = status;

  // во время просмотра экран чистый: счётчик и часы только без сигнала, на паузе и сразу после play
  const showInfo = !source || pausedNow || now < infoUntil;
  if (!showInfo) {
    $('#osd-counter').textContent = '';
    $('#osd-clock').textContent = '';
    $('#osd-date').textContent = '';
    return;
  }

  let counter = '';
  const ms = source && mediaState();
  if (ms && ms.duration) counter = fmtTime(ms.time);
  else if (source === 'capture' || source === 'remote') counter = fmtTime((now - captureStart) / 1000);
  else if (source) counter = fmtTime(video.currentTime);
  $('#osd-counter').textContent = counter ? 'SP  ' + counter : '';

  const d = new Date();
  let hh = d.getHours();
  const ampm = hh < 12 ? 'AM' : 'PM';
  hh = hh % 12 || 12;
  $('#osd-clock').textContent = `${ampm} ${String(hh).padStart(2, ' ')}:${String(d.getMinutes()).padStart(2, '0')}`;
  $('#osd-date').textContent = `${MONTHS[d.getMonth()]}.${String(d.getDate()).padStart(2, ' ')} 1996`;
}

/* ---------------- шипение ---------------- */

let audioCtx = null, hissGain = null;

// Звук создаётся только после действия пользователя: так требуют браузеры
function ensureHiss() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return;
  }
  audioCtx = new AudioContext();
  const len = audioCtx.sampleRate * 3;
  const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const src = audioCtx.createBufferSource();
  src.buffer = buf; src.loop = true;
  // плёночное шипение: высокие частоты, но без резкого верха
  const hp = audioCtx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1800;
  const lp = audioCtx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 9500;
  const peak = audioCtx.createBiquadFilter(); peak.type = 'peaking'; peak.frequency.value = 5000; peak.gain.value = 4;
  hissGain = audioCtx.createGain(); hissGain.gain.value = 0;
  src.connect(hp).connect(lp).connect(peak).connect(hissGain).connect(audioCtx.destination);
  src.start();
}

// Громкость шипения каждый кадр: плавает, усиливается на глюках, молчит на паузе
let hissDrift = 1;
function updateHiss(st) {
  if (!hissGain) return;
  const level = settings.hiss;
  if (level <= 0) { hissGain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05); return; }
  hissDrift += (0.85 + Math.random() * 0.3 - hissDrift) * 0.02;
  const paused = st && st.paused;                    // видик глушит звук на паузе
  const base = 0.07 * Math.pow(level, 1.6);
  const target = paused ? base * 0.15 : base * hissDrift * (1 + Math.min(glitch, 1.5) * 1.6);
  hissGain.gain.setTargetAtTime(target, audioCtx.currentTime, 0.05);
}

// если шипение было включено в прошлый раз, оно заведётся с первого клика или клавиши
const wakeHiss = () => { if (settings.hiss > 0) ensureHiss(); };
addEventListener('pointerdown', wakeHiss, { once: true });
addEventListener('keydown', wakeHiss, { once: true });

/* ---------------- кадрирование ---------------- */

const cropper = $('#cropper'), cropRect = $('#crop-rect');
let dragStart = null;

function setCropMode(on) {
  if (on && !source) return toast('Сначала выбери источник');
  cropMode = on;
  cropper.hidden = !on;
  cropRect.style.display = 'none';
  $('#btn-crop').classList.toggle('active', on);
}

function relPos(e) {
  const r = cropper.getBoundingClientRect();
  return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
}

cropper.addEventListener('pointerdown', (e) => {
  dragStart = relPos(e);
  cropper.setPointerCapture(e.pointerId);
  cropRect.style.display = 'block';
  drawRect(dragStart, dragStart);
});
cropper.addEventListener('pointermove', (e) => { if (dragStart) drawRect(dragStart, relPos(e)); });
cropper.addEventListener('pointerup', (e) => {
  if (!dragStart) return;
  const [a, b] = [dragStart, relPos(e)];
  dragStart = null;
  const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]);
  const w = Math.abs(a[0] - b[0]), h = Math.abs(a[1] - b[1]);
  if (w < 0.03 || h < 0.03) return;
  // текстура перевёрнута по Y: v=0 внизу
  settings.crop = [x, 1 - (y + h), w, h];
  save();
  setCropMode(false);
  glitch = 0.8;
});
function drawRect(a, b) {
  const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]);
  Object.assign(cropRect.style, {
    left: x * 100 + '%', top: y * 100 + '%',
    width: Math.abs(a[0] - b[0]) * 100 + '%', height: Math.abs(a[1] - b[1]) * 100 + '%',
  });
}

/* ---------------- UI ---------------- */

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), 4500);
}

const sliderInputs = {};
for (const p of PARAMS) {
  const div = document.createElement('div');
  div.className = 'slider';
  div.innerHTML = `<label><span>${p.label}</span><span class="v"></span></label><input type="range" min="0" max="1" step="0.01">`;
  const input = div.querySelector('input'), v = div.querySelector('.v');
  input.value = settings[p.key];
  v.textContent = Math.round(settings[p.key] * 100);
  input.addEventListener('input', () => {
    settings[p.key] = +input.value;
    v.textContent = Math.round(input.value * 100);
    if (p.key === 'hiss') ensureHiss();
    save();
  });
  sliderInputs[p.key] = { input, v };
  $('#sliders').appendChild(div);
}
function syncSliders() {
  for (const k in sliderInputs) {
    sliderInputs[k].input.value = settings[k];
    sliderInputs[k].v.textContent = Math.round(settings[k] * 100);
  }
}
for (const name in PRESETS) {
  const b = document.createElement('button');
  b.textContent = name;
  b.onclick = () => { Object.assign(settings, PRESETS[name]); syncSliders(); save(); glitch = 0.6; };
  $('#presets').appendChild(b);
}

$('#btn-capture').onclick = captureTab;
$('#file-input').onchange = (e) => openFile(e.target.files[0]);
$('#btn-url').onclick = () => openUrl($('#url-input').value.trim());
$('#url-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') openUrl(e.target.value.trim()); });
$('#btn-stop').onclick = () => stopSource();
$('#btn-crop').onclick = () => setCropMode(!cropMode);
$('#btn-crop-reset').onclick = () => { settings.crop = [0, 0, 1, 1]; save(); glitch = 0.5; };

const aspectSel = $('#aspect');
aspectSel.value = settings.aspect;
aspectSel.onchange = () => { settings.aspect = aspectSel.value; save(); };

const chkOsd = $('#chk-osd');
chkOsd.checked = settings.osd;
document.body.classList.toggle('no-osd', !settings.osd);
chkOsd.onchange = () => { settings.osd = chkOsd.checked; document.body.classList.toggle('no-osd', !settings.osd); save(); };

$('#panel-toggle').onclick = () => document.body.classList.remove('panel-hidden');
$('#btn-hide').onclick = () => document.body.classList.add('panel-hidden');

/* ---------------- полный экран ---------------- */

const de = document.documentElement;
const canFullscreen = !!(window.vhs || de.requestFullscreen || de.webkitRequestFullscreen);
document.body.classList.toggle('no-fullscreen', !canFullscreen);
function toggleFullscreen() {
  if (window.vhs) return window.vhs.toggleFullscreen();
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (fsEl) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  else (de.requestFullscreen || de.webkitRequestFullscreen).call(de);
}
$('#btn-fs').onclick = toggleFullscreen;
$('#c-fs').onclick = toggleFullscreen;

// захват экрана есть не везде (планшеты, телефоны)
if (!navigator.mediaDevices?.getDisplayMedia && !window.vhs) {
  $('#btn-capture').hidden = true;
  $('#no-capture').hidden = false;
}

// перетаскивание файла на экран
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (f && f.type.startsWith('video/')) openFile(f);
});

/* ---------------- клавиатура ---------------- */

// кнопки не держат фокус: иначе пробел нажимает последнюю кликнутую кнопку ещё раз
document.addEventListener('click', (e) => {
  const b = e.target.closest('button, label.btn');
  if (b) b.blur();
});
const isSpaceOnControl = (e) => e.key === ' ' && e.target.matches?.('button, select, input[type=checkbox], input[type=range], label');
addEventListener('keyup', (e) => { if (isSpaceOnControl(e)) e.preventDefault(); }, true);

addEventListener('keydown', (e) => {
  if (isSpaceOnControl(e)) { e.preventDefault(); e.target.blur(); }
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  const k = e.key.toLowerCase();
  if (k === 'f' || k === 'а') {
    toggleFullscreen();
  } else if (k === 'h' || k === 'р') {
    document.body.classList.toggle('panel-hidden');
  } else if (k === 'c' || k === 'с') {
    setCropMode(!cropMode);
  } else if (e.key === 'Escape' && cropMode) {
    setCropMode(false);
  } else if (e.key === ' ') {
    e.preventDefault();
    togglePlay();
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    seekBy(e.key === 'ArrowRight' ? 10 : -10);
  } else if (k === 'm' || k === 'ь') {
    toggleMute();
  } else if (k === 'a' || k === 'ф') {
    cycleAudioTrack();
  } else if (e.key === '-' || e.key === '_') {
    changeVolume(-0.1);
  } else if (e.key === '=' || e.key === '+') {
    changeVolume(0.1);
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    settings.track = Math.min(1, Math.max(0, settings.track + (e.key === 'ArrowUp' ? 0.05 : -0.05)));
    syncSliders(); save();
    osdFlash('TRACKING ' + '▮'.repeat(Math.round(settings.track * 10)).padEnd(10, '▯'), 1500);
  }
});

/* ---------------- авто-скрытие ---------------- */

let idleTimer;
function updateIdleState() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  if (source && !cropMode) {
    idleTimer = setTimeout(() => {
      const busy = document.activeElement && document.activeElement.matches('input[type=url], select');
      const hovered = matchMedia('(hover: hover)').matches &&
        ($('#panel').matches(':hover') || $('#controls').matches(':hover'));
      if (!busy && !hovered) document.body.classList.add('idle');
    }, matchMedia('(hover: none)').matches ? 4000 : 3000);
  }
}
function hideUi() {
  clearTimeout(idleTimer);
  if (source && !cropMode) document.body.classList.add('idle');
}
// мышь: движение показывает интерфейс; палец: тап по экрану показывает или прячет
addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') updateIdleState(); });
addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'mouse' && e.target.closest('#stage') && !cropMode &&
      !document.body.classList.contains('idle') && source) return hideUi();
  updateIdleState();
});
addEventListener('keydown', updateIdleState);


/* ---------------- управление проигрыванием ---------------- */

// Файл/ссылка управляются напрямую, встроенный браузер через Electron
let remoteState = null;
const isLocal = () => source === 'file' || source === 'url';
const isRemote = () => !!window.vhs && source === 'capture' && capturingBrowser;
const isViewer = () => source === 'remote'; // смотрим трансляцию с компьютера

function mediaState() {
  if (isLocal()) {
    return { paused: video.paused && !(ext && (ext.gated || ext.aligning)), ended: video.ended, time: video.currentTime,
      duration: isFinite(video.duration) ? video.duration : 0, volume: video.volume, muted: video.muted };
  }
  if (isRemote()) return remoteState;
  if (isViewer()) {
    // звук свой, а проигрывание (если им можно управлять) на компьютере
    const host = window.castRemoteState?.();
    return { paused: host ? host.paused : false, ended: false,
      time: host ? host.time : (performance.now() - captureStart) / 1000, duration: host ? host.duration : 0,
      volume: video.volume, muted: video.muted, noTransport: !host };
  }
  return null;
}

async function media(cmd, arg) {
  if (isLocal()) {
    if (cmd === 'toggle') {
      if (ext?.gated || ext?.aligning) { ext.gated = ext.aligning = false; video.pause(); } // ждали звук: остаёмся на паузе
      else video.paused ? video.play().catch(() => {}) : video.pause();
    }
    else if (cmd === 'seek') video.currentTime = Math.max(0, video.currentTime + arg);
    else if (cmd === 'seekTo') video.currentTime = arg;
    else if (cmd === 'volume') { video.volume = arg; if (arg > 0) video.muted = false; settings.volume = arg; save(); }
    else if (cmd === 'mute') video.muted = !video.muted;
  } else if (isRemote()) {
    remoteState = await window.vhs.mediaCommand(cmd, arg);
  } else if (isViewer()) {
    if (cmd === 'volume') { video.volume = arg; if (arg > 0) video.muted = false; settings.volume = arg; save(); }
    else if (cmd === 'mute') video.muted = !video.muted;
    else window.castSendCommand?.(cmd, arg);
  }
}

function togglePlay() {
  const st = mediaState();
  if (!st) {
    if (source === 'capture') {
      osdFlash('NO CONTROL', 1500);
      toast(window.vhs
        ? 'Этим окном отсюда не управлять. Пауза работает, если смотришь через встроенный браузер'
        : 'При захвате вкладки пауза ставится в самой вкладке с фильмом: страница не может управлять чужой вкладкой');
    }
    return;
  }
  if (st.paused) { osdFlash('PLAY ▶'); glitch = Math.max(glitch, 0.5); }
  else osdUntil = 0;
  media('toggle');
}

function seekBy(d) {
  if (!mediaState()) return;
  media('seek', d);
  osdFlash(d > 0 ? 'FF ▶▶' : 'REW ◀◀', 1200);
  glitch = 1.5;
}

function setVolume(v) {
  v = Math.min(1, Math.max(0, Math.round(v * 100) / 100));
  media('volume', v);
  osdFlash('VOLUME ' + '▮'.repeat(Math.round(v * 10)).padEnd(10, '▯'), 1500);
}

function changeVolume(d) {
  const st = mediaState();
  if (st) setVolume((st.muted ? 0 : st.volume) + d);
}

function toggleMute() {
  const st = mediaState();
  if (!st) return;
  media('mute');
  osdFlash(st.muted ? 'VOLUME ' + '▮'.repeat(Math.round(st.volume * 10)).padEnd(10, '▯') : 'MUTE', 1500);
}

// опрос состояния видео во встроенном браузере
let polling = false;
setInterval(async () => {
  if (!isRemote() || polling) { if (!isRemote()) remoteState = null; return; }
  polling = true;
  try { remoteState = await window.vhs.mediaState(); } finally { polling = false; }
}, 400);

const ctl = {
  bar: $('#controls'), play: $('#c-play'), time: $('#c-time'), dur: $('#c-dur'),
  seek: $('#c-seek'), mute: $('#c-mute'), vol: $('#c-vol'),
};
let seeking = false, volDrag = false;

function updateControls(st) {
  const show = !!st && !cropMode;
  if (ctl.bar.hidden === show) ctl.bar.hidden = !show;
  if (!show) return;
  const playIcon = st.paused ? '▶' : '❚❚';
  if (ctl.play.textContent !== playIcon) ctl.play.textContent = playIcon;
  ctl.bar.classList.toggle('no-seek', !st.duration);
  ctl.bar.classList.toggle('no-transport', !!st.noTransport);
  ctl.time.textContent = fmtTime(st.time);
  ctl.dur.textContent = fmtTime(st.duration);
  if (!seeking && st.duration) ctl.seek.value = Math.round((st.time / st.duration) * 1000);
  if (!volDrag) ctl.vol.value = st.muted ? 0 : st.volume;
  const muteIcon = st.muted || st.volume === 0 ? '🔇' : st.volume < 0.5 ? '🔉' : '🔊';
  if (ctl.mute.textContent !== muteIcon) ctl.mute.textContent = muteIcon;
}

ctl.play.onclick = togglePlay;
$('#c-back').onclick = () => seekBy(-10);
$('#c-fwd').onclick = () => seekBy(10);
ctl.mute.onclick = toggleMute;
ctl.seek.addEventListener('input', () => { seeking = true; });
ctl.seek.addEventListener('change', () => {
  const st = mediaState();
  if (st && st.duration) { media('seekTo', (ctl.seek.value / 1000) * st.duration); glitch = 1.2; }
  seeking = false;
});
ctl.vol.addEventListener('input', () => { volDrag = true; setVolume(+ctl.vol.value); });
ctl.vol.addEventListener('change', () => { volDrag = false; });
// чтобы пробел/стрелки после клика по контролам не дёргали кнопки и ползунки повторно
for (const el of ctl.bar.querySelectorAll('button, input')) el.addEventListener('keydown', (e) => {
  if ([' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); el.blur(); }
});
for (const el of ctl.bar.querySelectorAll('button')) el.addEventListener('click', () => el.blur());

/* ---------------- Electron ---------------- */

if (window.vhs) initElectron();

async function initElectron() {
  const vhs = window.vhs;
  const info = await vhs.info();
  document.body.classList.add('is-electron');
  $('#btn-capture').textContent = '🖥 Захватить окно или экран';
  document.querySelector('.help .muted').textContent =
    'Фильм удобнее всего смотреть во встроенном браузере: плеер на весь экран заполнит только его окно. ' +
    'Окно Chrome тоже можно захватить, лишнее обрежь через C. Сервисы с DRM (Netflix и т. п.) дают чёрный кадр.';

  // свой выбор окна (X11/Windows/macOS); на Wayland его заменяет системный диалог
  const picker = $('#picker'), grid = $('#picker-grid');
  vhs.onPickSource((list) => {
    grid.innerHTML = '';
    for (const src of list) {
      const b = document.createElement('button');
      b.innerHTML = '<img alt=""><span></span>';
      b.querySelector('img').src = src.thumb;
      b.querySelector('span').textContent = src.name;
      b.onclick = () => { picker.hidden = true; vhs.pickSource(src.id); };
      grid.appendChild(b);
    }
    picker.hidden = false;
  });
  $('#picker-cancel').onclick = () => { picker.hidden = true; vhs.pickSource(null); };

  async function captureBrowser() {
    if (capturingBrowser && source === 'capture') return;
    // на X11 и прочих можно захватить своё окно напрямую, без диалога
    if (!info.wayland) {
      const id = await vhs.browserSourceId();
      if (id) {
        try {
          const s = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxWidth: 1920, maxHeight: 1080, maxFrameRate: 30 } },
          });
          await useStream(s);
          capturingBrowser = true;
          s.getVideoTracks()[0].addEventListener('ended', () => { capturingBrowser = false; });
          return;
        } catch (e) { console.warn(e); }
      }
    }
    toast('В системном окне выбери «VHS — браузер»');
    if (await captureTab()) {
      capturingBrowser = true;
      stream.getVideoTracks()[0].addEventListener('ended', () => { capturingBrowser = false; });
    }
  }
  vhs.onCaptureBrowser(captureBrowser);

  const openBrowser = () => vhs.openBrowser($('#browser-url').value.trim());
  $('#btn-browser').onclick = openBrowser;
  $('#browser-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') openBrowser(); });
  $('#btn-browser-focus').onclick = () => vhs.focusBrowser();
  $('#btn-browser-capture').onclick = captureBrowser;
  $('#btn-quit').onclick = () => vhs.quit();

  addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' && e.target.type === 'url') return;
    if ((e.ctrlKey && (e.key === 'q' || e.key === 'й'))) vhs.quit();
    else if (!e.ctrlKey && (e.key === 'b' || e.key === 'и')) openBrowser();
    else if (e.key === 'Escape' && !picker.hidden) { picker.hidden = true; vhs.pickSource(null); }
  });
}

requestAnimationFrame(render);
