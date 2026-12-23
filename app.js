'use strict';
const VERSION = '1.4.0';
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
let userPaused = true;      // 使用者主动暂停：看门狗不许自作主张续播
let recovering = false;     // 断播自动恢复进行中，防重入
let recoverTries = 0;       // 本首连续恢复次数，成功播放后清零
let lastProgressAt = 0;     // 最近一次播放位置推进时刻（卡死检测）
let lastProgressPos = -1;
let updatePending = false;  // 新版已就绪但播放中不刷新，暂停后再更新
let recoverExhausted = false; // 终局失败闩锁：放弃/格式不支持/文件丢失后看门狗不再刷日志
let retryTimer = null;
let playingSince = 0;
let loadingId = null;
let updateReloading = false;
const deletedIds = new Set(); // 已删条目：防在途加载/保存把元数据写回成幽灵条目
// 循环方式：列表循环（播完按当前排序接下一首，末尾回第一首）/ 单曲循环（播完重播本首）
const LOOP_KEY = 'ting-yinpin-loop-mode';
const LOOP_MODES = ['list', 'single'];
let loopMode = 'list';
try {
  const savedLoop = localStorage.getItem(LOOP_KEY);
  if (LOOP_MODES.includes(savedLoop)) loopMode = savedLoop;
} catch (e) { /* storage unavailable: keep default list loop */ }

/* ---------- 诊断日志（只存本机 localStorage，页面里可看可复制） ---------- */
const LOG_KEY = 'ting-yinpin-diag-log';
const LOG_MAX = 200;
function diag(event, extra) {
  try {
    const t = tracks.find((x) => x.id === currentId);
    const entry = {
      time: new Date().toLocaleString('zh-CN', { hour12: false }), event,
      title: t ? t.title : null,
      pos: audio && isFinite(audio.currentTime) ? Math.round(audio.currentTime) : null,
      dur: audio && isFinite(audio.duration) ? Math.round(audio.duration) : null,
      paused: audio ? audio.paused : null, ended: audio ? audio.ended : null,
      ready: audio ? audio.readyState : null, net: audio ? audio.networkState : null,
      err: audio && audio.error ? audio.error.code : null,
      vis: document.visibilityState, ver: VERSION,
    };
    if (extra) Object.assign(entry, extra);
    const arr = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    arr.push(entry);
    while (arr.length > LOG_MAX) arr.shift();
    localStorage.setItem(LOG_KEY, JSON.stringify(arr));
  } catch (e) { /* 日志失败绝不影响播放 */ }
}
function diagText() {
  try {
    const arr = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    if (!arr.length) return '（还没有日志）';
    return arr.map((e) => [e.time, e.event,
      e.title ? '「' + e.title + '」' : '',
      e.pos != null ? e.pos + '/' + (e.dur != null ? e.dur : '?') + 's' : '',
      'paused=' + e.paused, 'ended=' + e.ended, 'ready=' + e.ready, 'net=' + e.net,
      e.err ? 'err=' + e.err : '', e.vis, 'v' + e.ver,
      e.note || ''].filter(Boolean).join(' ')).join('\n');
  } catch (e) { return '（日志读取失败）'; }
}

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
let writeQueue = Promise.resolve();
function enqueueWrite(fn) { const run = writeQueue.then(fn, fn); writeQueue = run.catch(() => {}); return run; }
const dbPutTrack = (t) => enqueueWrite(() => deletedIds.has(t.id) ? undefined : tx('tracks', 'readwrite', (s) => s.put(t)));
function txBoth(fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(['tracks', 'blobs'], 'readwrite');
    fn(t.objectStore('tracks'), t.objectStore('blobs'));
    t.oncomplete = () => { db.close(); resolve(); };
    t.onerror = () => { db.close(); reject(t.error); };
    t.onabort = () => { db.close(); reject(t.error); };
  }));
}
const dbGetBlob = (id) => tx('blobs', 'readonly', (s) => s.get(id));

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
function setStatus(msg) { $('status').textContent = msg; const ps = $('playerStatus'); if (ps) ps.textContent = msg; }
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
  maybeApplyUpdate();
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
        if (t.id === currentId || t.id === loadingId) playGen++; // 取消在途加载，别让已删音频加载完又播出来
        if (t.id === currentId) stopPlayback();
        await enqueueWrite(() => txBoth((tracksStore, blobsStore) => { tracksStore.delete(t.id); blobsStore.delete(t.id); }));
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
  if (id === currentId && audio.src) { togglePlay(); return; }
  userPaused = false; recoverTries = 0; recoverExhausted = false; clearRetry(); loadingId = id;
  const gen = ++playGen;
  let rec;
  try { rec = await dbGetBlob(id); } catch (e) {
    if (loadingId === id) loadingId = null;
    diag('load-fail', { note: (e && e.name) || String(e) });
    if (gen === playGen) { userPaused = true; setStatus('读取这个音频失败，再点一次试试。'); maybeApplyUpdate(); }
    return 'missing';
  }
  if (gen !== playGen || deletedIds.has(id) || userPaused) { if (loadingId === id) loadingId = null; return 'aborted'; }
  // 自动接续传入守卫：取文件期间使用者重播/拖回本首，就以他的选择为准，不抢播
  if (shouldContinue && !shouldContinue()) { if (loadingId === id) loadingId = null; return 'aborted'; }
  if (!rec || !rec.blob) { loadingId = null; userPaused = true; recoverExhausted = true; setStatus('这个音频文件找不到了，可能已被系统清理。删掉它重新导入。'); maybeApplyUpdate(); return 'missing'; }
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
  loadingId = null;
  diag('play-request', { note: fromStart ? 'auto-next' : 'manual' });
  try { await audio.play(); } catch (e) { diag('play-rejected', { note: e && e.name });
    if (gen === playGen) { $('playBtn').textContent = '▶'; userPaused = true; recoverExhausted = true;
      setStatus(e && e.name === 'NotSupportedError' ? '这个音频格式手机播不了。' : '播放被浏览器拦住了，再点一次播放。'); maybeApplyUpdate(); }
  }
  render(); renderContinue();
  return 'played';
}
function stopPlayback() {
  userPaused = true;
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
  ms.setActionHandler('play', () => { userPaused = false; recoverTries = 0; recoverExhausted = false; clearRetry(); audio.play().catch(() => {}); });
  ms.setActionHandler('pause', () => { userPaused = true; playGen++; loadingId = null; clearRetry(); audio.pause(); });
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

/* ---------- 断播自动恢复 ---------- */
function clearRetry() { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } }
function togglePlay() {
  if (audio.paused && !loadingId && !recovering && !retryTimer) { userPaused = false; recoverTries = 0; recoverExhausted = false; clearRetry(); audio.play().catch(() => {}); }
  else { userPaused = true; playGen++; loadingId = null; clearRetry(); audio.pause(); $('playBtn').textContent = '▶'; maybeApplyUpdate(); }
}
async function maybeApplyUpdate() {
  if (!updatePending || importFiles.busy) return;
  if (currentId && !userPaused) return;
  await savePosition(true);
  if (updatePending && userPaused && !importFiles.busy && !updateReloading) { updateReloading = true; diag('sw-reload-after-pause'); location.reload(); }
}
// 播放中自己断了（系统回收/解码错误/blob 失效）：从 IndexedDB 重新取文件，回到断点续播
async function recoverPlayback(reason) {
  if (recovering || userPaused || recoverExhausted || !currentId || deletedIds.has(currentId)) return;
  if (recoverTries >= 3) {
    recoverExhausted = true; userPaused = true;
    diag('recover-giveup', { note: reason });
    setStatus('播放中断，自动恢复了 3 次没成功。点播放键再试，或点右上角「诊断日志」复制日志发给我。');
    maybeApplyUpdate();
    return;
  }
  recovering = true; recoverTries++;
  const id = currentId, pos = audio.currentTime || 0, gen = ++playGen;
  diag('recover-start', { note: reason + ' try=' + recoverTries });
  $('playBtn').textContent = '⏸';
  setStatus('播放中断，正在自动恢复…');
  try {
    const rec = await dbGetBlob(id);
    if (gen !== playGen || userPaused || currentId !== id) return;
    if (!rec || !rec.blob) { recoverExhausted = true; userPaused = true; diag('recover-missing'); maybeApplyUpdate(); setStatus('这个音频文件找不到了，可能已被系统清理。删掉它重新导入。'); return; }
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    currentUrl = URL.createObjectURL(rec.blob);
    audio.src = currentUrl;
    audio.playbackRate = SPEEDS[speedIdx];
    await new Promise((resolve) => {
      const done = () => { audio.removeEventListener('loadedmetadata', done); audio.removeEventListener('error', done); resolve(); };
      audio.addEventListener('loadedmetadata', done);
      audio.addEventListener('error', done);
      setTimeout(done, 8000);
    });
    if (gen !== playGen || userPaused || currentId !== id) return;
    try { audio.currentTime = pos; } catch (e) { /* seek best-effort */ }
    await audio.play();
    diag('recover-ok', { note: reason });
    setStatus('已自动恢复播放。');
  } catch (e) {
    diag('recover-fail', { note: (e && e.name) || String(e) });
    const retryId = id, retryGen = gen;
    clearRetry();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (currentId === retryId && playGen === retryGen && !userPaused) recoverPlayback(reason);
    }, 1500 * recoverTries);
  } finally { recovering = false; }
}
// 看门狗：本该在播却停了/卡死不动，就自动恢复；使用者主动暂停绝不打扰
setInterval(() => {
  if (!currentId || userPaused || recovering || recoverExhausted || audio.ended) return;
  // 系统暂停（别的App抢音频/来电）要让位，不抢回；只记日志，靠 error/卡死恢复
  if (audio.paused) return;
  if (audio.currentTime !== lastProgressPos) {
    lastProgressPos = audio.currentTime; lastProgressAt = Date.now();
    // 位置真推进且稳定播满10秒才清零；恢复后位置不动不清零，次数累积到3次闩锁放弃
    if (playingSince && Date.now() - playingSince > 10000) recoverTries = 0;
    return;
  }
  if (lastProgressAt && Date.now() - lastProgressAt > 15000) {
    diag('watchdog-stalled');
    lastProgressAt = Date.now();
    recoverPlayback('stalled');
  }
}, 5000);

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
$('playBtn').addEventListener('click', togglePlay);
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
audio.addEventListener('play', () => { $('playBtn').textContent = '⏸'; lastProgressAt = Date.now(); lastProgressPos = audio.currentTime; diag('play'); render(); });
audio.addEventListener('playing', () => { playingSince = Date.now(); diag('playing'); const ps = $('playerStatus'); if (ps) ps.textContent = ''; });
audio.addEventListener('waiting', () => diag('waiting'));
audio.addEventListener('stalled', () => diag('stalled'));
audio.addEventListener('pause', async () => {
  $('playBtn').textContent = '▶'; diag('pause', { note: userPaused ? 'user' : 'system' });
  if (!userPaused && !audio.ended) { clearRetry(); playGen++; } // 系统暂停让位：取消在途恢复/重试，不抢回
  render(); renderContinue();
  await savePosition(true);
  maybeApplyUpdate();
});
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
audio.addEventListener('error', () => {
  if (!currentId) return;
  const code = audio.error ? audio.error.code : 0;
  diag('error', { note: 'code=' + code });
  if (code === 4) { recoverExhausted = true; userPaused = true; setStatus('这个音频格式手机播不了。'); maybeApplyUpdate(); return; } // 不重试
  if (!userPaused && !audio.ended) recoverPlayback('error-' + code);
  else setStatus('播放出错（代码 ' + code + '），点播放键再试。');
});
audio.addEventListener('ended', async () => {
  diag('ended');
  const endedId = currentId;
  const gen = playGen;
  const t = tracks.find((x) => x.id === endedId);
  if (t && !deletedIds.has(endedId)) { t.position = 0; await dbPutTrack(t).catch(() => {}); }
  // 等待期间使用者自己点了别的音频、或重播/拖回本首（audio.ended 变 false），就以他的选择为准，不抢播
  const stillEnded = () => gen === playGen && currentId === endedId && audio.ended && !userPaused;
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
document.addEventListener('visibilitychange', () => { diag('visibility'); if (document.hidden) savePosition(true); });
window.addEventListener('online', () => diag('online'));
window.addEventListener('offline', () => diag('offline'));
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
    if (!hadController || reloading) return;
    diag('sw-controllerchange');
    // 播放中绝不刷新打断：等使用者暂停后再更新
    if ((currentId && !userPaused) || loadingId || recovering || retryTimer || importFiles.busy) {
      updatePending = true;
      setStatus('新版已就绪，暂停后自动更新，不打断播放。');
      return;
    }
    reloading = true; location.reload();
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
}

$('logBtn').addEventListener('click', () => {
  const panel = $('logPanel');
  const show = panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !show);
  if (show) { $('logText').textContent = diagText(); panel.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
});
$('logCopyBtn').addEventListener('click', async () => {
  const text = diagText();
  try { await navigator.clipboard.writeText(text); setStatus('日志已复制，粘贴发给我就行。'); }
  catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (e2) { copied = false; }
    setStatus(copied ? '日志已复制，粘贴发给我就行。' : '复制不了，长按日志文字手动复制。');
    ta.remove();
  }
});
$('logClearBtn').addEventListener('click', () => {
  try { localStorage.removeItem(LOG_KEY); } catch (e) { /* ignore */ }
  $('logText').textContent = diagText();
});
diag('app-start');
$('version').textContent = 'v' + VERSION;
refresh().catch(() => setStatus('读取本地音频失败，请重新打开。'));
