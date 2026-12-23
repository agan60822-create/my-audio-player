'use strict';
const VERSION = '1.3.0';
const $ = (id) => document.getElementById(id);
const audio = $('audio');
let tracks = [];           // metadata only, blobs stay in IndexedDB
let currentId = null;
let currentUrl = null;
let seeking = false;
let lastSave = 0;
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
let speedIdx = 1;
let playGen = 0;
const deletedIds = new Set(); // 已删条目：防在途加载/保存把元数据写回成幽灵条目
// 循环方式：列表循环（播完按当前排序接下一首，末尾回第一首）/ 单曲循环（播完重播本首）
const LOOP_KEY = 'ting-yinpin-loop-mode';
const LOOP_MODES = ['list', 'single'];
let loopMode = 'list';
try {
  const savedLoop = localStorage.getItem(LOOP_KEY);
  if (LOOP_MODES.includes(savedLoop)) loopMode = savedLoop;
} catch (e) { /* storage unavailable: keep default list loop */ }

/* ---------- IndexedDB ---------- */
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('ting-yinpin', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('tracks', { keyPath: 'id' });
      db.createObjectStore('blobs', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => { db.close(); resolve(req && req.result); };
    t.onerror = () => { db.close(); reject(t.error); };
    t.onabort = () => { db.close(); reject(t.error); };
  });
}
const dbAll = () => tx('tracks', 'readonly', (s) => s.getAll());
const dbPutTrack = (t) => tx('tracks', 'readwrite', (s) => s.put(t));
function txBoth(fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(['tracks', 'blobs'], 'readwrite');
    fn(t.objectStore('tracks'), t.objectStore('blobs'));
    t.oncomplete = () => { db.close(); resolve(); };
    t.onerror = () => { db.close(); reject(t.error); };
    t.onabort = () => { db.close(); reject(t.error); };
  }));
}
const dbDelTrack = (id) => tx('tracks', 'readwrite', (s) => s.delete(id));
const dbPutBlob = (id, blob) => tx('blobs', 'readwrite', (s) => s.put({ id, blob }));
const dbGetBlob = (id) => tx('blobs', 'readonly', (s) => s.get(id));
const dbDelBlob = (id) => tx('blobs', 'readwrite', (s) => s.delete(id));

/* ---------- helpers ---------- */
function fmt(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
}
function fmtSize(bytes) {
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}
function setStatus(msg) { $('status').textContent = msg; }
function probeDuration(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = new Audio();
    a.preload = 'metadata';
    a.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve(isFinite(a.duration) ? a.duration : 0); };
    a.onerror = () => { URL.revokeObjectURL(url); resolve(0); };
    setTimeout(() => { URL.revokeObjectURL(url); resolve(0); }, 15000);
    a.src = url;
  });
}

/* ---------- import ---------- */
async function importFiles(files) {
  const list = [...files];
  if (!list.length || importFiles.busy) return;
  importFiles.busy = true;
  let ok = 0, skip = 0, bad = 0, quota = false;
  try {
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      setStatus('正在导入 ' + (i + 1) + '/' + list.length + '：' + f.name);
      const isAudio = f.type.startsWith('audio/') || /\.(mp3|m4a|aac|ogg|opus|wav|flac)$/i.test(f.name);
      if (!isAudio || f.size === 0) { skip++; continue; }
      const duration = await probeDuration(f);
      if (!duration) { bad++; continue; }
      try {
        const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        await txBoth((tracksStore, blobsStore) => {
          blobsStore.put({ id, blob: f });
          tracksStore.put({
            id, title: f.name.replace(/\.[^.]+$/, ''),
            size: f.size, duration, position: 0, addedAt: Date.now(), lastPlayedAt: 0,
          });
        });
        ok++;
      } catch (e) {
        if (e && e.name === 'QuotaExceededError') { quota = true; break; }
        bad++;
      }
    }
  } finally { importFiles.busy = false; }
  await refresh();
  const parts = ['成功 ' + ok + ' 个'];
  if (skip) parts.push('跳过 ' + skip + ' 个（不是音频或文件为空）');
  if (bad) parts.push(bad + ' 个播不了或已损坏，没有导入');
  if (quota) parts.push('手机存储空间不够，剩下的没导入，删掉一些音频再试');
  setStatus('导入完成：' + parts.join('，') + '。');
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

/* ---------- list ---------- */
const SORT_KEY = 'ting-yinpin-sort';
const SORT_MODES = ['numAsc', 'numDesc', 'recent', 'name'];
let sortMode = 'numAsc';
try {
  const saved = localStorage.getItem(SORT_KEY);
  if (SORT_MODES.includes(saved)) sortMode = saved;
} catch (e) { /* storage unavailable: keep default */ }
// 标题开头的编号，如「001 《见证逆潮》」「第12集」「【第3集】」「（03）…」
// 返回分段数组，1.10 排在 1.2 后面（章节式编号）
function leadingNumber(title) {
  const s = String(title || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const m = s.match(/^\s*[（(【\[]?\s*(?:第\s*)?(\d+(?:\.\d+)*)/);
  return m ? m[1].split('.').map(Number) : null;
}
function compareNumberKey(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}
function compareName(a, b) {
  return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN', { numeric: true });
}
function sortTracks() {
  if (sortMode === 'recent') {
    tracks.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0) || compareName(a, b));
  } else if (sortMode === 'name') {
    tracks.sort(compareName);
  } else {
    const dir = sortMode === 'numDesc' ? -1 : 1;
    tracks.sort((a, b) => {
      const na = leadingNumber(a.title), nb = leadingNumber(b.title);
      if (na != null && nb != null) { const d = compareNumberKey(na, nb); if (d) return d * dir; }
      if (na != null && nb == null) return -1; // 有编号的排前面
      if (na == null && nb != null) return 1;
      return compareName(a, b);
    });
  }
}
async function refresh() {
  tracks = (await dbAll()) || [];
  sortTracks();
  render();
  renderContinue();
}
function render() {
  const q = $('search').value.trim().toLowerCase();
  const shown = q ? tracks.filter((t) => t.title.toLowerCase().includes(q)) : tracks;
  $('empty').classList.toggle('hidden', tracks.length > 0);
  const ul = $('list');
  ul.innerHTML = '';
  for (const t of shown) {
    const li = document.createElement('li');
    li.className = 'item' + (t.id === currentId ? ' playing' : '');
    const pct = t.duration > 0 && t.position > 0 ? Math.min(100, t.position / t.duration * 100) : 0;
    li.innerHTML =
      '<div class="item-main"><div class="item-title"></div>' +
      '<div class="item-meta">' + (t.duration ? fmt(t.duration) + ' · ' : '') + fmtSize(t.size) +
      (t.position > 5 && pct < 99 ? ' · 听到 ' + fmt(t.position) : '') + '</div>' +
      (pct > 0 ? '<div class="progress-track"><div class="progress-bar" style="width:' + pct + '%"></div></div>' : '') +
      '</div><button class="del" aria-label="删除">🗑</button>';
    li.querySelector('.item-title').textContent = (t.id === currentId && !audio.paused ? '▶ ' : '') + t.title;
    li.addEventListener('click', () => playTrack(t.id));
    li.querySelector('.del').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm('删除「' + t.title + '」？只删这个应用里的副本，手机里的原文件不受影响。')) return;
      try {
        deletedIds.add(t.id);
        playGen++; // 取消在途加载，别让已删音频加载完又播出来
        if (t.id === currentId) stopPlayback();
        await txBoth((tracksStore, blobsStore) => { tracksStore.delete(t.id); blobsStore.delete(t.id); });
        await refresh();
        setStatus('已删除「' + t.title + '」。');
      } catch (err) { setStatus('删除失败，再试一次。'); }
    });
    ul.appendChild(li);
  }
  if (q && tracks.length && !shown.length) setStatus('没有搜到「' + $('search').value.trim() + '」。');
  else if ($('status').textContent.startsWith('没有搜到')) setStatus('');
}
function renderContinue() {
  const t = [...tracks].sort((a,b)=>(b.lastPlayedAt||0)-(a.lastPlayedAt||0)).find((x) => x.position > 5 && (!x.duration || x.position < x.duration - 5));
  const card = $('continueCard');
  if (!t || t.id === currentId) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  $('continueTitle').textContent = t.title;
  $('continueMeta').textContent = '听到 ' + fmt(t.position) + (t.duration ? ' / ' + fmt(t.duration) : '');
  $('continueBtn').onclick = () => playTrack(t.id);
}

/* ---------- playback ---------- */
// fromStart=true 只用于播完自动接续：下一首从头听；手动点开仍续听上次位置
async function playTrack(id, fromStart, shouldContinue) {
  const t = tracks.find((x) => x.id === id);
  if (!t) return;
  if (id === currentId && audio.src) { audio.paused ? audio.play() : audio.pause(); return; }
  const gen = ++playGen;
  const rec = await dbGetBlob(id);
  if (gen !== playGen || deletedIds.has(id)) return 'aborted';
  // 自动接续传入守卫：取文件期间使用者重播/拖回本首，就以他的选择为准，不抢播
  if (shouldContinue && !shouldContinue()) return 'aborted';
  if (!rec || !rec.blob) { setStatus('这个音频文件找不到了，可能已被系统清理。删掉它重新导入。'); return 'missing'; }
  if (currentUrl) URL.revokeObjectURL(currentUrl);
  currentUrl = URL.createObjectURL(rec.blob);
  currentId = id;
  audio.src = currentUrl;
  audio.playbackRate = SPEEDS[speedIdx];
  const resumeAt = !fromStart && t.position > 5 && (!t.duration || t.position < t.duration - 5) ? t.position : 0;
  audio.addEventListener('loadedmetadata', function once() {
    audio.removeEventListener('loadedmetadata', once);
    if (gen !== playGen) return;
    audio.currentTime = resumeAt; // resumeAt=0 即从头播，不靠换 src 时浏览器重置位置
  });
  $('player').classList.remove('hidden');
  $('nowTitle').textContent = t.title;
  if (fromStart) t.position = 0;
  t.lastPlayedAt = Date.now();
  dbPutTrack(t).catch(() => {});
  try { setupMediaSession(t); } catch (e) { /* lock-screen controls are best-effort */ }
  try { await audio.play(); } catch (e) {
    if (gen === playGen) $('playBtn').textContent = '▶';
    setStatus(e && e.name === 'NotSupportedError' ? '这个音频格式手机播不了。' : '播放被浏览器拦住了，再点一次播放。');
  }
  render(); renderContinue();
  return 'played';
}
function stopPlayback() {
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (currentUrl) URL.revokeObjectURL(currentUrl);
  currentUrl = null; currentId = null;
  $('player').classList.add('hidden');
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
}
async function savePosition(force) {
  if (!currentId) return;
  const now = Date.now();
  if (!force && now - lastSave < 3000) return;
  lastSave = now;
  const t = tracks.find((x) => x.id === currentId);
  if (!t || deletedIds.has(currentId)) return;
  t.position = audio.currentTime || 0;
  if (isFinite(audio.duration) && audio.duration > 0) t.duration = audio.duration;
  try { await dbPutTrack(t); } catch (e) { /* keep playing; next save retries */ }
}
function setupMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title, artist: '听音频',
    artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => audio.play());
  ms.setActionHandler('pause', () => audio.pause());
  ms.setActionHandler('seekbackward', () => { audio.currentTime = Math.max(0, audio.currentTime - 15); });
  ms.setActionHandler('seekforward', () => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 15); });
  ms.setActionHandler('seekto', (d) => { if (d.seekTime != null) audio.currentTime = d.seekTime; });
  ms.setActionHandler('previoustrack', () => stepTrack(-1));
  ms.setActionHandler('nexttrack', () => stepTrack(1));
}
function stepTrack(dir) {
  if (!tracks.length) return;
  const i = tracks.findIndex((x) => x.id === currentId);
  const next = tracks[(i + dir + tracks.length) % tracks.length];
  if (next) playTrack(next.id);
}

/* ---------- events ---------- */
$('fileInput').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });
$('search').addEventListener('input', render);
$('sortSelect').value = sortMode;
$('sortSelect').addEventListener('change', () => {
  if (!SORT_MODES.includes($('sortSelect').value)) return;
  sortMode = $('sortSelect').value;
  try { localStorage.setItem(SORT_KEY, sortMode); } catch (e) { /* keep for this session */ }
  sortTracks();
  render();
});
function renderLoopMode() {
  $('loopListBtn').classList.toggle('active', loopMode === 'list');
  $('loopSingleBtn').classList.toggle('active', loopMode === 'single');
  $('loopListBtn').setAttribute('aria-pressed', String(loopMode === 'list'));
  $('loopSingleBtn').setAttribute('aria-pressed', String(loopMode === 'single'));
}
function setLoopMode(mode) {
  if (!LOOP_MODES.includes(mode)) return;
  loopMode = mode;
  try { localStorage.setItem(LOOP_KEY, loopMode); } catch (e) { /* keep for this session */ }
  renderLoopMode();
}
$('loopListBtn').addEventListener('click', () => setLoopMode('list'));
$('loopSingleBtn').addEventListener('click', () => setLoopMode('single'));
renderLoopMode();
$('playBtn').addEventListener('click', () => { audio.paused ? audio.play() : audio.pause(); });
$('backBtn').addEventListener('click', () => { audio.currentTime = Math.max(0, audio.currentTime - 15); });
$('fwdBtn').addEventListener('click', () => { audio.currentTime = Math.min(Math.max(0, (audio.duration || 0) - 0.1), audio.currentTime + 15); });
$('speedBtn').addEventListener('click', () => {
  speedIdx = (speedIdx + 1) % SPEEDS.length;
  audio.playbackRate = SPEEDS[speedIdx];
  $('speedBtn').textContent = SPEEDS[speedIdx].toFixed(2).replace(/0$/, '') + '×';
});
$('seek').addEventListener('input', () => {
  seeking = true;
  if (isFinite(audio.duration)) $('curTime').textContent = fmt($('seek').value / 1000 * audio.duration);
});
$('seek').addEventListener('change', () => {
  if (isFinite(audio.duration)) audio.currentTime = Math.min($('seek').value / 1000 * audio.duration, Math.max(0, audio.duration - 0.1));
  seeking = false;
  savePosition(true);
});
audio.addEventListener('play', () => { $('playBtn').textContent = '⏸'; render(); });
audio.addEventListener('pause', () => { $('playBtn').textContent = '▶'; savePosition(true); render(); renderContinue(); });
audio.addEventListener('timeupdate', () => {
  if (!seeking && isFinite(audio.duration) && audio.duration > 0) {
    $('seek').value = Math.round(audio.currentTime / audio.duration * 1000);
  }
  $('curTime').textContent = fmt(audio.currentTime);
  savePosition(false);
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && isFinite(audio.duration)) {
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration, position: audio.currentTime, playbackRate: audio.playbackRate,
      });
    } catch (e) { /* position state is best-effort */ }
  }
});
audio.addEventListener('loadedmetadata', () => { $('durTime').textContent = fmt(audio.duration); });
audio.addEventListener('error', () => { if (currentId) setStatus('这个音频播不了，格式不支持或文件已损坏。'); });
audio.addEventListener('ended', async () => {
  const endedId = currentId;
  const gen = playGen;
  const t = tracks.find((x) => x.id === endedId);
  if (t && !deletedIds.has(endedId)) { t.position = 0; await dbPutTrack(t).catch(() => {}); }
  // 等待期间使用者自己点了别的音频、或重播/拖回本首（audio.ended 变 false），就以他的选择为准，不抢播
  const stillEnded = () => gen === playGen && currentId === endedId && audio.ended;
  if (stillEnded() && tracks.length) {
    if (loopMode === 'single' || tracks.length === 1) {
      // 单曲循环（或列表里只有一首，绕回自己）：从头重播本首
      audio.currentTime = 0;
      if (t) { t.lastPlayedAt = Date.now(); dbPutTrack(t).catch(() => {}); }
      try { await audio.play(); render(); renderContinue(); return; } catch (e) { /* fall through to reset below */ }
    } else {
      // 列表循环：按当前排序的完整列表接下一首（搜索过滤不影响顺序），最后一首绕回第一首
      const i = tracks.findIndex((x) => x.id === endedId);
      const next = i >= 0 ? tracks[(i + 1) % tracks.length] : null;
      if (next && stillEnded()) {
        const result = await playTrack(next.id, true, () => currentId === endedId && audio.ended);
        if (result === 'played') return;
        if (result === 'aborted') { // 使用者已干预：重播/切歌图标由事件维护；拖回/删别的停在本首暂停态则复位图标
          if (currentId === endedId && audio.paused) $('playBtn').textContent = '▶';
          render(); return;
        }
        // 下一首文件丢失没接上：落到下面复位播放键并刷新，不留假状态
      }
    }
  }
  // 使用者已干预（切歌/重播/拖回）：不碰播放键图标，图标由 play/pause 事件维护
  if (currentId !== endedId || !audio.paused) { render(); return; }
  $('playBtn').textContent = '▶';
  await refresh();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) savePosition(true); });
window.addEventListener('pagehide', () => savePosition(true));

/* ---------- install + service worker ---------- */
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('installBtn').classList.remove('hidden');
});
$('installBtn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => {});
  installPrompt = null;
  $('installBtn').classList.add('hidden');
});
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return; reloading = true; location.reload();
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
}

$('version').textContent = 'v' + VERSION;
refresh().catch(() => setStatus('读取本地音频失败，请重新打开。'));
