// 字幕編輯器前端：播放清單＋字幕面板並排編輯。
// 資料夾模式走本機 API（/api/*），存檔直接寫回媒體同路徑的字幕檔（不跳存檔視窗），
// 並還原上次資料夾/曲目/播放位置。拖放真檔案進來也能播（object URL），但瀏覽器
// 不知道原路徑、無法寫回；存檔/自動存檔/拖放時會先「認領」：用路徑輸入框或上次
// 資料夾掃描對應到同名媒體＋配對字幕，就切回資料夾模式直接寫回。認領不到時
// 存檔不跳 Windows 下載視窗，而是引導輸入資料夾路徑；下載是次要按鈕，且狀態
// 明確標示「未寫回原檔」。沒有可還原的資料夾時顯示空狀態引導，不放示範資料。
'use strict';

import {
  claimFolderCandidates,
  findClaimCandidate,
  findTrackIndexByFileName,
  pairDroppedFiles,
} from './drop-pairing.mjs';
import { applyPositionPatch, decideResumePosition, savedPosition } from './resume.mjs';
import { estimateTextareaRows, findActiveCueIndex, invalidateCueIndex } from './cue-layout.mjs';
import { friendlyApiErrorMessage } from './api-error.mjs';

const $ = (id) => document.getElementById(id);
const media = $('media');
const playerWrap = $('playerWrap');
const cueList = $('cueList');
const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.ogg'];
const MEDIA_EXTS = ['.mp3', '.mp4', '.wav', '.m4a', '.webm', '.ogg', '.mov'];

/* ---------------- 狀態 ---------------- */
let mode = 'empty'; // 'empty' | 'folder' | 'files'
let folder = null;
let playlist = [];
let currentIndex = -1;
let cues = [];
let subtitleRelPath = null;   // folder 模式的字幕相對路徑
let subtitleFileName = null;
let subtitleRaw = null;       // 字幕原文（ASS 產生時保留非 Dialogue 內容用）
let baseHash = null;     // 目前字幕內容對應的檔案 hash（存檔衝突檢查用）
let dirty = false;
let conflict = null;     // {text, hash} 外部版，衝突未解時自動存檔暫停
let settings = { autosaveSec: 10, follow: true, backup: true, subtitleFormat: 'srt' };
let droppedFiles = [];   // 拖放模式的原始檔案，切換格式時重新配對用
let lastKnownFolder = null; // 上次載入成功的資料夾（認領拖放檔案的候選路徑）
let lastSavedAt = null;     // 真的寫回原檔的時間（下載不算存檔）
let lastDownloadedAt = null;
let saveWarning = null;     // 拖放模式自動存檔寫不回去時的常駐警告
let failedClaimKey = null;  // 自動存檔認領失敗的快取鍵，避免每 10 秒重掃資料夾

const SUBTITLE_FORMATS = {
  srt: { label: 'SRT', exts: ['.srt'] },
  vtt: { label: 'VTT', exts: ['.vtt'] },
  ass: { label: 'ASS', exts: ['.ass', '.ssa'] },
};
function currentFormat() {
  return SUBTITLE_FORMATS[settings.subtitleFormat] ? settings.subtitleFormat : 'srt';
}
function formatLabel() { return SUBTITLE_FORMATS[currentFormat()].label; }
let speed = 1.0;
let activeCue = -1;
let focusPanel = 'player';
let watchSource = null;
let autosaveTimer = null;
let saving = false;

let mediaLoaded = false; // 目前是否有曲目載入媒體元素（空狀態為 false）
let positions = {};      // 保存的播放位置 {folder: {relPath: 秒數}}，來自 /api/state
let pendingResume = null; // {seq, folder, relPath, seconds, autoplay} 等 metadata 後還原
let loadSeq = 0;          // 曲目載入序號，避免舊曲目的 metadata 事件誤套還原
let transcoding = false;  // ffmpeg 轉檔串流中（時間軸不對應原檔，不保存位置）

/* ---------------- 工具 ---------------- */
const pad = (n, l = 2) => String(n).padStart(l, '0');
function fmtClock(sec) {
  // 與字幕區時間欄位一致的 HH:MM:SS（例 01:32:11），不用 92:13 這種總分鐘數
  sec = Math.max(0, sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}
function fmtSrt(sec) {
  sec = Math.max(0, sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.round((sec - Math.floor(sec)) * 1000);
  if (ms === 1000) return fmtSrt(Math.floor(sec) + 1);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}
function parseSrtTime(str) {
  const m = String(str).trim().match(/(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})/);
  if (!m) return null;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) +
    Number(m[4].padEnd(3, '0')) / 1000;
}
function parseSrt(text) {
  const out = [];
  const normalized = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  for (const block of normalized.split(/\n\n+/)) {
    const lines = block.split('\n');
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const [a, b] = lines[ti].split('-->');
    const start = parseSrtTime(a);
    const end = parseSrtTime(b);
    if (start == null || end == null) continue;
    out.push({ start, end, text: lines.slice(ti + 1).join('\n').replace(/\n+$/, '') });
  }
  return out.sort((x, y) => x.start - y.start);
}
function buildSrt() {
  return cues.map((c, i) => `${i + 1}\n${fmtSrt(c.start)} --> ${fmtSrt(c.end)}\n${c.text}`).join('\n\n') + '\n';
}
/* VTT：cue 識別行與 settings 保留；NOTE/STYLE 區塊不保留 */
function fmtVtt(sec) { return fmtSrt(sec).replace(',', '.'); }
function parseVtt(text) {
  const out = [];
  const normalized = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  for (const block of normalized.split(/\n\n+/)) {
    const lines = block.split('\n');
    if (!lines.length || /^WEBVTT/.test(lines[0])) continue;
    if (/^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const arrow = lines[ti].indexOf('-->');
    const start = parseSrtTime(lines[ti].slice(0, arrow).replace('.', ','));
    const rest = lines[ti].slice(arrow + 3).trim().split(/\s+/);
    const end = parseSrtTime(rest[0].replace('.', ','));
    if (start == null || end == null) continue;
    out.push({
      start, end,
      text: lines.slice(ti + 1).join('\n').replace(/\n+$/, ''),
      id: ti > 0 ? lines.slice(0, ti).join('\n') : null,
      settings: rest.slice(1).join(' ') || null,
    });
  }
  return out.sort((x, y) => x.start - y.start);
}
function buildVtt() {
  const parts = cues.map((c) => {
    const lines = [];
    if (c.id) lines.push(c.id);
    lines.push(`${fmtVtt(c.start)} --> ${fmtVtt(c.end)}` + (c.settings ? ` ${c.settings}` : ''));
    lines.push(c.text);
    return lines.join('\n');
  });
  return 'WEBVTT\n\n' + parts.join('\n\n') + '\n';
}
/* ASS：只編輯 [Events] Dialogue 的 Start/End/Text，其餘原樣保留 */
const ASS_DEFAULT_FIELDS = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
function fmtAss(sec) {
  sec = Math.max(0, sec || 0);
  const cs = Math.round((sec - Math.floor(sec)) * 100);
  if (cs === 100) return fmtAss(Math.floor(sec) + 1);
  return `${Math.floor(sec / 3600)}:${pad(Math.floor(sec % 3600 / 60))}:${pad(Math.floor(sec % 60))}.${pad(cs)}`;
}
function parseAssTime(str) {
  const m = String(str).trim().match(/(\d+):(\d{1,2}):(\d{1,2})\.(\d{1,2})/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(2, '0')) / 100;
}
function parseAss(text) {
  const lines = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  let inEvents = false;
  let fields = ASS_DEFAULT_FIELDS;
  const out = [];
  for (const line of lines) {
    const section = line.trim().match(/^\[(.+)\]$/);
    if (section) { inEvents = section[1].trim().toLowerCase() === 'events'; continue; }
    if (!inEvents) continue;
    if (/^Format:/i.test(line)) {
      fields = line.replace(/^Format:\s?/i, '').split(',').map((f) => f.trim());
      continue;
    }
    if (/^Dialogue:/i.test(line)) {
      let rest = line.replace(/^Dialogue:\s?/i, '');
      const map = {};
      fields.forEach((f, i) => {
        if (i === fields.length - 1) { map[f] = rest; return; }
        const comma = rest.indexOf(',');
        if (comma < 0) { map[f] = rest; rest = ''; }
        else { map[f] = rest.slice(0, comma); rest = rest.slice(comma + 1); }
      });
      const start = parseAssTime(map.Start);
      const end = parseAssTime(map.End);
      if (start == null || end == null) continue;
      out.push({
        start, end,
        text: String(map.Text ?? '').replace(/\\N/g, '\n').replace(/\\n/g, '\n'),
        fields: map,
        formatFields: fields,
      });
    }
  }
  return out.sort((x, y) => x.start - y.start);
}
function buildAssDialogue(cue) {
  const fields = cue.formatFields || ASS_DEFAULT_FIELDS;
  const defaults = { Layer: '0', Style: 'Default', Name: '', MarginL: '0', MarginR: '0', MarginV: '0', Effect: '' };
  const values = fields.map((f) => {
    if (f === 'Start') return fmtAss(cue.start);
    if (f === 'End') return fmtAss(cue.end);
    if (f === 'Text') return String(cue.text).replace(/\n/g, '\\N');
    return cue.fields?.[f] ?? defaults[f] ?? '';
  });
  return 'Dialogue: ' + values.join(',');
}
function buildAss() {
  if (!subtitleRaw) {
    const head = [
      '[Script Info]', 'Title: Subtitle Editor', 'ScriptType: v4.00+', '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Default,Arial,20,&H00FFFFFF,&H0000FFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1',
      '', '[Events]', 'Format: ' + ASS_DEFAULT_FIELDS.join(', '),
    ];
    return head.concat(cues.map(buildAssDialogue)).join('\n') + '\n';
  }
  const lines = String(subtitleRaw).replace(/\r\n?/g, '\n').split('\n');
  let inEvents = false;
  let idx = 0;
  const out = lines.map((line) => {
    const section = line.trim().match(/^\[(.+)\]$/);
    if (section) { inEvents = section[1].trim().toLowerCase() === 'events'; return line; }
    if (inEvents && /^Dialogue:/i.test(line) && idx < cues.length) {
      return buildAssDialogue(cues[idx++]);
    }
    return line;
  });
  while (idx < cues.length) out.push(buildAssDialogue(cues[idx++]));
  return out.join('\n').replace(/\n*$/, '\n');
}
function parseSubtitleText(text) {
  if (currentFormat() === 'vtt') return parseVtt(text);
  if (currentFormat() === 'ass') return parseAss(text);
  return parseSrt(text);
}
function buildSubtitleText() {
  if (currentFormat() === 'vtt') return buildVtt();
  if (currentFormat() === 'ass') return buildAss();
  return buildSrt();
}
function extOf(name) {
  const i = String(name).lastIndexOf('.');
  return i >= 0 ? String(name).slice(i).toLowerCase() : '';
}
function baseName(name) {
  const ext = extOf(name);
  return ext ? String(name).slice(0, -ext.length) : String(name);
}
let toastTimer = null;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/*
 * 全域處理中指示：播放區中央轉圈＋文字，不擋操作。
 * 多個任務同時進行時顯示最新一個的文字；延遲 150ms 才顯示，
 * 極短操作不會閃一下。一般播放/打字不觸發。
 */
const loadingTasks = new Map();
let loadingSeq = 0;
let loadingShowTimer = null;
function renderLoading() {
  const el = $('loadingIndicator');
  if (!loadingTasks.size) {
    clearTimeout(loadingShowTimer);
    loadingShowTimer = null;
    el.hidden = true;
    return;
  }
  const text = [...loadingTasks.values()].at(-1);
  $('loadingText').textContent = text;
  if (el.hidden && !loadingShowTimer) {
    loadingShowTimer = setTimeout(() => {
      loadingShowTimer = null;
      if (loadingTasks.size) el.hidden = false;
    }, 150);
  }
}
function beginLoading(text) {
  const id = ++loadingSeq;
  loadingTasks.set(id, text);
  renderLoading();
  return id;
}
function setLoadingText(id, text) {
  if (!loadingTasks.has(id)) return;
  loadingTasks.set(id, text);
  renderLoading();
}
function endLoading(id) {
  if (id == null) return;
  loadingTasks.delete(id);
  renderLoading();
}
async function withLoading(text, fn) {
  const id = beginLoading(text);
  try {
    return await fn();
  } finally {
    endLoading(id);
  }
}

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      headers: { 'content-type': 'application/json' },
      ...options,
    });
  } catch {
    throw new Error('連不上本機 API，請確認 start-web 視窗還開著、網址是 127.0.0.1:5176');
  }
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON：多半是舊後端回 HTML */ }
  if (!res.ok || data === null) {
    // 錯誤訊息白話化：版本不一致/非 JSON/技術字眼都轉成可行動的下一步
    const err = new Error(friendlyApiErrorMessage(res.status, data, data !== null));
    err.status = res.status;
    err.data = data ?? {};
    throw err;
  }
  return data;
}

/* ---------------- 播放核心 ---------------- */
function now() { return mediaLoaded ? media.currentTime : 0; }
function duration() {
  if (!mediaLoaded) return 0;
  return Number.isFinite(media.duration) ? media.duration : 0; // 轉檔串流可能是 Infinity
}
function isPlaying() { return mediaLoaded && !media.paused; }
function hasTrack() { return mediaLoaded && currentIndex >= 0 && playlist[currentIndex]; }
function play() {
  if (!hasTrack()) {
    toast('尚未載入檔案，請先輸入資料夾路徑載入，或拖放檔案進視窗');
    return;
  }
  media.playbackRate = speed;
  media.play().catch(() => toast('播放失敗，可能是瀏覽器不支援這個檔案的編碼'));
  $('btnPlay').textContent = '⏸';
}
function pause() {
  saveCurrentPosition(); // 暫停點就是下次還原點
  if (mediaLoaded) media.pause();
  $('btnPlay').textContent = '▶';
}
function togglePlay() { isPlaying() ? pause() : play(); }
function seekTo(t) {
  if (!hasTrack()) return;
  const d = duration();
  t = Math.max(0, d ? Math.min(t, d) : t);
  media.currentTime = t;
  refresh(true);
  saveCurrentPosition();
}
function seekBy(d) {
  if (!hasTrack()) {
    toast('尚未載入檔案，請先輸入資料夾路徑載入，或拖放檔案進視窗');
    return;
  }
  seekTo(now() + d);
}

/* ---------------- 播放位置保存 / 還原 ----------------
 * 只保存資料夾模式（有穩定路徑）；拖放模式不保存。
 * 保存時機：播放中每 5 秒、暫停、seek 後、切換曲目前、關閉/隱藏頁面前。
 * 還原時機：曲目 metadata 載入後，位置未接近結尾才 seek 過去並保持暫停
 * （autoplay 載入的曲目 seek 後繼續播放）。
 */
function currentTrackPositionTarget() {
  if (mode !== 'folder' || !folder || transcoding) return null;
  const item = playlist[currentIndex];
  if (!item?.relPath || !mediaLoaded) return null;
  return { folder, relPath: item.relPath };
}
function sendPositionPatch(patch, { beacon = false } = {}) {
  const body = JSON.stringify({ position: patch });
  if (beacon && navigator.sendBeacon) {
    const ok = navigator.sendBeacon('/api/state', new Blob([body], { type: 'application/json' }));
    if (ok) return;
  }
  fetch('/api/state', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    keepalive: true,
  }).catch(() => { /* 保存位置失敗不打擾使用者，下次保存會再試 */ });
}
function saveCurrentPosition({ clear = false, beacon = false } = {}) {
  const target = currentTrackPositionTarget();
  if (!target) return;
  // 還原還沒套用（metadata 未到）時 currentTime 是 0，不能覆蓋保存的位置；
  // 已播完的曲目位置已清除，也不能再把片尾時間寫回去。
  if (!clear && pendingResume) return;
  if (!clear && media.ended) return;
  const seconds = clear ? null : media.currentTime;
  if (!clear && !Number.isFinite(seconds)) return;
  const next = applyPositionPatch(positions, { ...target, seconds });
  if (next) positions = next;
  sendPositionPatch({ ...target, seconds }, { beacon });
}
function clearSavedPosition(folderPath, relPath) {
  const next = applyPositionPatch(positions, { folder: folderPath, relPath, seconds: null });
  if (next) positions = next;
  sendPositionPatch({ folder: folderPath, relPath, seconds: null });
}
/** 取消待還原定位並收掉「定位中…」指示（切曲/空狀態/轉檔時）。 */
function cancelPendingResume() {
  if (pendingResume) endLoading(pendingResume.loadingId);
  pendingResume = null;
}
/** metadata 到達後套用還原：seek 到保存位置，或清除太靠頭/尾的保存。 */
function applyPendingResume() {
  if (!pendingResume) return;
  const pending = pendingResume;
  pendingResume = null;
  const item = playlist[currentIndex];
  if (pending.seq !== loadSeq || mode !== 'folder' || folder !== pending.folder ||
      item?.relPath !== pending.relPath) {
    endLoading(pending.loadingId);
    return; // 已切到別首，舊曲目的還原作廢
  }
  const decision = decideResumePosition(pending.seconds, media.duration);
  if (decision.action === 'resume') {
    // 「定位中…」顯示到 seeked 完成；逾時也要收掉並提示，不要無限轉
    let finished = false;
    const finish = (timedOut) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      media.removeEventListener('seeked', onSeeked);
      endLoading(pending.loadingId);
      refresh(true);
      if (!timedOut || Math.abs(media.currentTime - decision.seconds) < 2) {
        toast(`已還原到 ${fmtClock(decision.seconds)}`);
      } else {
        toast('定位花了比較久，已停止等待；可按空白鍵播放確認位置', 5000);
      }
    };
    const onSeeked = () => finish(false);
    const timer = setTimeout(() => finish(true), 8000);
    media.addEventListener('seeked', onSeeked);
    media.currentTime = decision.seconds;
    if (!pending.autoplay) {
      media.pause();
      $('btnPlay').textContent = '▶';
    }
    refresh(true); // 先把進度條/目前句移到目標，seeked 後再校正一次
  } else {
    endLoading(pending.loadingId);
    if (decision.action === 'clear') {
      clearSavedPosition(pending.folder, pending.relPath);
    }
  }
  // action 'none'（總長未知等）：保留保存位置，不 seek 也不清除
}
setInterval(() => {
  if (isPlaying()) saveCurrentPosition();
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveCurrentPosition({ beacon: true });
});

function setSpeed(v, showBadge = true) {
  speed = Math.round(Math.max(0.25, Math.min(3, v)) * 10) / 10;
  if (mediaLoaded) media.playbackRate = speed;
  $('speedLabel').textContent = speed.toFixed(1) + 'x';
  const b = $('speedBadge');
  b.textContent = speed.toFixed(1) + 'x';
  if (showBadge) {
    b.classList.add('show');
    clearTimeout(b._t);
    b._t = setTimeout(() => b.classList.remove('show'), 900);
  }
}
media.addEventListener('timeupdate', () => refresh());
media.addEventListener('loadedmetadata', () => {
  applyPendingResume();
  refresh(true);
});
media.addEventListener('ended', () => {
  saveCurrentPosition({ clear: true }); // 播完清除保存位置，下次從頭
  $('btnPlay').textContent = '▶';
  nextTrack();
});
media.addEventListener('error', () => {
  if (!mediaLoaded || !media.src) return;
  cancelPendingResume(); // 定位失敗也要收掉「定位中…」
  pause();
  if (mode === 'folder') {
    $('btnTranscode').style.display = 'block';
    toast('這個檔案瀏覽器播不了（可能是編碼不支援），可以按下方按鈕用 ffmpeg 轉檔播放', 5000);
  } else {
    toast('這個檔案瀏覽器播不了，可能是編碼不支援', 5000);
  }
});

/* ---------------- 畫面刷新 ---------------- */
/**
 * 把字幕列捲到面板中央。列有 content-visibility:auto，畫面外列用估計高度，
 * 第一次跳遠處定位可能差一點；instant 跳轉在下一幀目標列實際渲染後再校正一次。
 * 播放跟隨（smooth）目標就在附近，不校正避免跟使用者捲動打架。
 */
function scrollCueIntoView(el, behavior = 'smooth') {
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior });
  if (behavior !== 'smooth') {
    requestAnimationFrame(() => el.scrollIntoView({ block: 'center', behavior: 'auto' }));
  }
}
function refresh(forceScroll = false) {
  const t = now();
  const d = duration();
  $('curTime').textContent = fmtClock(t);
  $('durTime').textContent = fmtClock(d);
  const pct = d ? (t / d * 100) : 0;
  $('seekFill').style.width = pct + '%';
  $('seekKnob').style.left = pct + '%';
  const idx = findActiveCueIndex(cues, t);
  const line = $('overlayLine');
  if (idx !== activeCue || forceScroll) {
    if (activeCue >= 0 && cueList.children[activeCue]) {
      cueList.children[activeCue].classList.remove('active');
    }
    activeCue = idx;
    if (idx >= 0) {
      line.textContent = cues[idx].text;
      line.style.display = 'inline-block';
      const el = cueList.children[idx];
      if (el) {
        el.classList.add('active');
        const editing = document.activeElement?.tagName === 'TEXTAREA';
        if (settings.follow && !editing) {
          // forceScroll 是還原/跳轉定位：instant＋校正；播放跟隨用 smooth
          scrollCueIntoView(el, forceScroll ? 'auto' : 'smooth');
        }
      }
    } else {
      line.style.display = 'none';
    }
  } else if (idx >= 0) {
    line.textContent = cues[idx].text; // 編輯即時預覽
  }
}

/* ---------------- 字幕面板 ---------------- */
function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = (ta.scrollHeight + 2) + 'px';
}
function escapeTextareaText(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
/*
 * 字幕列事件用委派（只註冊一次）：數千句時逐列掛 5 個 listener
 * 會拖慢建構與佔記憶體；委派後 renderCues 只負責組 HTML 字串一次插入。
 */
cueList.addEventListener('input', (e) => {
  const ta = e.target.closest?.('textarea');
  const row = e.target.closest?.('.cue');
  if (!ta || !row) return;
  const cue = cues[Number(row.dataset.index)];
  if (!cue) return;
  cue.text = ta.value;
  autoGrow(ta);
  markDirty();
  refresh();
});
cueList.addEventListener('change', (e) => {
  const input = e.target.closest?.('.t-start, .t-end');
  const row = e.target.closest?.('.cue');
  if (!input || !row) return;
  const cue = cues[Number(row.dataset.index)];
  if (!cue) return;
  const key = input.classList.contains('t-start') ? 'start' : 'end';
  const v = parseSrtTime(input.value);
  if (v == null) {
    input.value = fmtSrt(cue[key]);
    toast('時間格式不對（要像 00:01:23,456），已還原');
    return;
  }
  cue[key] = v;
  invalidateCueIndex(cues); // 起訖時間改了，二分搜尋索引重建
  input.value = fmtSrt(v);
  markDirty();
  refresh(true);
});
cueList.addEventListener('click', (e) => {
  const row = e.target.closest?.('.cue');
  const cue = row && cues[Number(row.dataset.index)];
  if (!cue) return;
  if (e.target.closest?.('.seek')) {
    seekTo(cue.start + 0.01);
    play();
    return;
  }
  // 點句子區塊（非文字框/時間欄位）：進入區塊模式並定位到這一句，
  // 之後↑↓跳上/下一句、Enter 進入編輯
  if (!e.target.closest?.('textarea, input')) {
    setFocusPanel('sub');
    document.activeElement?.blur();
    lastJumpCue = Number(row.dataset.index);
    lastJumpAt = Date.now();
    seekTo(cue.start + 0.01);
  }
});
cueList.addEventListener('focusin', (e) => {
  if (!e.target.closest?.('.cue')) return;
  setFocusPanel('sub');
  // 初始高度用估算 rows；focus 到該列才精確量測修正
  if (e.target.tagName === 'TEXTAREA') autoGrow(e.target);
});
function renderCues() {
  cueList.innerHTML = '';
  if (!cues.length) {
    const exts = SUBTITLE_FORMATS[currentFormat()].exts.join(' / ');
    // 拖放模式要講清楚瀏覽器限制：只拿到被拖的檔案，看不到同資料夾的字幕，
    // 不能寫「把字幕放同資料夾」誤導使用者以為放了就會自動偵測到。
    cueList.innerHTML = (mode === 'empty' || currentIndex < 0)
      ? '<div class="cue-empty">尚未載入檔案<br>' +
        '在上方貼上資料夾路徑載入，<br>' +
        '或把整個資料夾、媒體＋同名字幕拖進視窗。</div>'
      : mode === 'files'
        ? `<div class="cue-empty">沒有配對到 ${formatLabel()} 字幕。<br>` +
          '瀏覽器拖放只拿到你拖進來的檔案，看不到同資料夾裡的字幕。<br>' +
          `請把媒體＋同名 ${exts} 一起拖入、拖整個資料夾，<br>` +
          '或在上方輸入資料夾路徑載入（推薦，存檔會寫回原檔）。</div>'
        : `<div class="cue-empty">這個檔案沒有配對到 ${formatLabel()} 字幕檔<br>` +
          `把同名的 ${exts} 放到同一個資料夾，重新載入資料夾就會自動配對</div>`;
  }
  if (cues.length) {
    // 批次建構：組完整 HTML 字串一次插入。舊版逐列 appendChild 後立刻
    // autoGrow 讀 scrollHeight，數千句等於數千次強制同步 layout，
    // 是大字幕檔載入/還原定位卡幾秒的主因。高度改估算 rows，
    // 畫面外列再靠 CSS content-visibility 跳過渲染。
    const parts = new Array(cues.length);
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      parts[i] =
        `<div class="cue" data-index="${i}">` +
        `<div class="idx">${i + 1}</div><div class="body">` +
        `<div class="times"><span class="seek" title="跳到這一句並播放">▶</span>` +
        `<input class="t-start" value="${fmtSrt(c.start)}" title="開始時間">` +
        `<span class="arrow">→</span>` +
        `<input class="t-end" value="${fmtSrt(c.end)}" title="結束時間"></div>` +
        `<textarea rows="${estimateTextareaRows(c.text)}" spellcheck="false">` +
        `${escapeTextareaText(c.text)}</textarea></div></div>`;
    }
    cueList.innerHTML = parts.join('');
  }
  $('cueCount').textContent = cues.length ? `共 ${cues.length} 句` : '';
  renderSubtitlePath();
  renderSaveStatus();
  activeCue = -1;
  refresh(true);
}
function fmtTimeOfDay(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** folder（絕對路徑）＋relPath（/ 分隔）拼成顯示用完整路徑，依 folder 的分隔符風格。 */
function joinDisplayPath(folderPath, relPath) {
  if (!folderPath) return relPath || '';
  const sep = folderPath.includes('\\') ? '\\' : '/';
  const base = folderPath.replace(/[\\/]+$/, '');
  return relPath ? base + sep + relPath.split('/').join(sep) : base;
}
/**
 * 字幕面板標頭的完整路徑與模式：存檔到底會寫到哪裡，一眼看得出來。
 * folder 模式顯示字幕絕對路徑；拖放模式明說路徑未知、尚未寫回原檔。
 */
function renderSubtitlePath() {
  const el = $('subtitlePath');
  $('subtitleName').textContent = subtitleFileName || '（無字幕檔）';
  if (mode === 'folder' && folder) {
    el.classList.remove('warn');
    el.textContent = subtitleRelPath
      ? joinDisplayPath(folder, subtitleRelPath)
      : `資料夾模式：${folder}（此媒體沒有配對到 ${formatLabel()} 字幕）`;
  } else if (mode === 'files') {
    el.classList.add('warn');
    el.textContent = '拖放模式：原路徑未知，尚未寫回原檔（存檔時會嘗試對應上方資料夾路徑）';
  } else {
    el.classList.remove('warn');
    el.textContent = '';
  }
  el.title = el.textContent;
}
/**
 * 存檔狀態要誠實：只有真的寫回原檔才顯示「上次存檔」；
 * 下載顯示「已下載（未寫回原檔）」；拖放模式寫不回去時常駐警告。
 */
function renderSaveStatus() {
  const el = $('saveStatus');
  el.classList.remove('warn');
  if (dirty && saveWarning) {
    el.textContent = saveWarning;
    el.classList.add('warn');
  } else if (dirty && lastDownloadedAt) {
    el.textContent = `已下載 ${fmtTimeOfDay(lastDownloadedAt)}（未寫回原檔，修改仍未存）`;
    el.classList.add('warn');
  } else if (dirty && mode === 'files') {
    el.textContent = '有未存修改（拖放模式尚未寫回原檔）';
    el.classList.add('warn');
  } else if (lastSavedAt) {
    el.textContent = `上次存檔 ${fmtTimeOfDay(lastSavedAt)}` + (dirty ? '（之後又有修改）' : '');
  } else if (mode === 'files' && cues.length) {
    el.textContent = '尚未寫回原檔（拖放模式）';
    el.classList.add('warn');
  } else {
    el.textContent = '尚未存檔';
  }
}
function markDirty() {
  dirty = true;
  $('dirtyDot').classList.add('on');
  renderPlaylistDirty();
  renderSaveStatus();
}
/** 清除未存狀態。savedAt 有值代表真的寫回原檔；無值是載入/重置，存檔時間一併歸零。 */
function clearDirty(savedAt) {
  dirty = false;
  $('dirtyDot').classList.remove('on');
  renderPlaylistDirty();
  if (savedAt) {
    lastSavedAt = savedAt;
    lastDownloadedAt = null;
    saveWarning = null;
    failedClaimKey = null;
  } else {
    lastSavedAt = null;
    lastDownloadedAt = null;
    saveWarning = null;
  }
  renderSaveStatus();
}
function renderPlaylistDirty() {
  const el = $('playlistItems').children[currentIndex];
  if (!el) return;
  const nameEl = el.querySelector('.name');
  const track = playlist[currentIndex];
  if (nameEl && track) nameEl.textContent = (dirty ? '● ' : '▶ ') + track.name;
}

/* ---------------- 播放清單 ---------------- */
function orderKey(folderPath = folder) { return `subtitle-editor:order:${folderPath}`; }
function removedKey(folderPath = folder) { return `subtitle-editor:removed:${folderPath}`; }
function persistOrder() {
  if (mode !== 'folder') return;
  try {
    localStorage.setItem(orderKey(), JSON.stringify(playlist.map((t) => t.relPath)));
  } catch { /* 忽略 */ }
}
function applySavedOrder(tracks, folderPath = folder) {
  let removed = [];
  let order = [];
  try {
    removed = JSON.parse(localStorage.getItem(removedKey(folderPath)) || '[]');
    order = JSON.parse(localStorage.getItem(orderKey(folderPath)) || '[]');
  } catch { /* 忽略 */ }
  const visible = tracks.filter((t) => !removed.includes(t.relPath));
  visible.sort((a, b) => {
    const ia = order.indexOf(a.relPath);
    const ib = order.indexOf(b.relPath);
    if (ia < 0 && ib < 0) return a.relPath.localeCompare(b.relPath);
    if (ia < 0) return 1;
    if (ib < 0) return -1;
    return ia - ib;
  });
  return visible;
}
function renderPlaylist() {
  const box = $('playlistItems');
  box.innerHTML = '';
  if (!playlist.length) {
    box.innerHTML = '<div class="pl-empty">清單是空的<br>' +
      '在上方貼上資料夾路徑載入，<br>或把整個資料夾、媒體＋同名字幕拖進視窗</div>';
    return;
  }
  playlist.forEach((item, i) => {
    const el = document.createElement('div');
    el.className = 'pl-item' + (i === currentIndex ? ' current' : '');
    el.draggable = true;
    el.innerHTML = `<span class="drag">⠿</span><span class="name"></span>
      <span class="srt-tag ${(item.subtitleName || item.hasSubtitle) ? '' : 'none'}">${(item.subtitleName || item.hasSubtitle) ? formatLabel() + ' ✓' : '無 ' + formatLabel()}</span>
      <button class="remove" title="從清單移除">✕</button>`;
    el.querySelector('.name').textContent =
      (i === currentIndex ? (dirty ? '● ' : '▶ ') : '') + item.name;
    el.title = item.relPath || item.name;
    el.addEventListener('click', (e) => {
      if (!e.target.classList.contains('remove')) loadTrack(i, true);
    });
    el.querySelector('.remove').addEventListener('click', async () => {
      if (i === currentIndex && dirty && !(await confirmDiscardOrSave())) return;
      if (i === currentIndex) saveCurrentPosition();
      const [removedItem] = playlist.splice(i, 1);
      if (mode === 'folder' && removedItem.relPath) {
        try {
          const removed = JSON.parse(localStorage.getItem(removedKey()) || '[]');
          removed.push(removedItem.relPath);
          localStorage.setItem(removedKey(), JSON.stringify(removed));
        } catch { /* 忽略 */ }
        toast('已從清單移除（手動重新載入這個資料夾可找回）');
      }
      if (currentIndex >= playlist.length) currentIndex = Math.max(0, playlist.length - 1);
      persistOrder();
      renderPlaylist();
    });
    el.addEventListener('dragstart', () => el.classList.add('dragging'));
    el.addEventListener('dragend', () => el.classList.remove('dragging'));
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      const dragging = box.querySelector('.dragging');
      if (!dragging || dragging === el) return;
      const from = [...box.children].indexOf(dragging);
      const [moved] = playlist.splice(from, 1);
      playlist.splice(i, 0, moved);
      if (currentIndex === from) currentIndex = i;
      persistOrder();
      renderPlaylist();
    });
    box.appendChild(el);
  });
}

/** 切換曲目前處理未存修改：真實檔案先存檔，存不了就中止切換。 */
async function confirmDiscardOrSave() {
  if (!dirty) return true;
  if (conflict) {
    toast('字幕有衝突未處理，請先決定保留哪一版', 4000);
    showConflict();
    return false;
  }
  if (mode === 'folder') {
    const ok = await saveSubtitle({ auto: true });
    if (!ok) toast('自動存檔失敗，已取消切換，請先手動存檔確認', 4000);
    return ok;
  }
  return window.confirm(
    '字幕有未存的修改，切換後會遺失，確定嗎？\n' +
    '（按「取消」後可先按 Ctrl+S，程式會嘗試對應上方資料夾路徑直接寫回原檔）',
  );
}

/* ---------------- 空狀態 ---------------- */
/**
 * 沒有曲目時的乾淨空狀態（正式版不放示範資料）：
 * 播放區顯示操作引導，清單與字幕面板顯示空狀態文案。
 * keepFolder=true 用於「資料夾載入了但裡面沒有媒體」，
 * 保留 folder，路徑輸入框不動。
 */
function showEmptyState({ keepFolder = false } = {}) {
  saveCurrentPosition();
  stopWatch();
  loadSeq += 1;
  cancelPendingResume();
  transcoding = false;
  mediaLoaded = false;
  media.pause();
  media.removeAttribute('src');
  media.load();
  media.style.display = 'none';
  $('btnPlay').textContent = '▶';
  $('btnTranscode').style.display = 'none';
  $('fakeScreen').style.display = 'flex';
  $('fakeTitle').textContent = '尚未載入檔案';
  $('fakeHint').innerHTML =
    '在上方貼上資料夾路徑按 Enter 載入（存檔會寫回原檔）；<br>' +
    '也可以把整個資料夾、或媒體＋同名字幕一起拖進視窗。';
  if (!keepFolder) {
    mode = 'empty';
    folder = null;
    $('folderLabel').textContent = '';
    $('folderLabel').title = '';
  }
  playlist = [];
  currentIndex = -1;
  cues = [];
  subtitleRelPath = null;
  subtitleFileName = null;
  subtitleRaw = null;
  baseHash = null;
  conflict = null;
  clearDirty();
  renderPlaylist();
  renderCues();
  refresh(true);
}

/* ---------------- 資料夾載入 ---------------- */
/** 後端掃描結果 → 前端清單格式（openFolder 與認領拖放檔案共用）。 */
function mapScannedTracks(tracks) {
  return tracks.map((t) => ({
    relPath: t.relPath,
    name: t.name,
    ext: t.ext,
    size: t.size,
    subtitleRelPath: t.subtitle?.relPath ?? null,
    subtitleName: t.subtitle?.name ?? null,
  }));
}
function openFolder(path, options = {}) {
  return withLoading('載入資料夾中…', () => openFolderInner(path, options));
}
async function openFolderInner(path, { restoreTrack = null, quiet = false, manual = false } = {}) {
  if (dirty && !(await confirmDiscardOrSave())) return false;
  saveCurrentPosition(); // 換資料夾前先存目前曲目位置
  const prevRel = playlist[currentIndex]?.relPath;
  const prevFolder = folder;
  const data = await api('/api/folder', {
    method: 'POST',
    body: JSON.stringify({ path, format: currentFormat() }),
  });
  mode = 'folder';
  folder = data.folder;
  lastKnownFolder = data.folder;
  if (manual) {
    // 手動載入資料夾視為重新掃描：找回從清單移除的全部項目（保留自訂排序）。
    // 程式啟動自動還原、切換格式重載不走 manual，removed 清單保留不找回。
    try { localStorage.removeItem(removedKey(data.folder)); } catch { /* 忽略 */ }
    // 手動重載同一個資料夾時停留在目前曲目，不要跳回第一首
    if (!restoreTrack && prevFolder === data.folder && prevRel) restoreTrack = prevRel;
  }
  playlist = applySavedOrder(mapScannedTracks(data.tracks), data.folder);
  $('folderPathInput').value = folder;
  $('folderLabel').textContent = '';
  $('folderLabel').title = '';
  currentIndex = -1;
  if (!playlist.length) {
    showEmptyState({ keepFolder: true });
    toast(`資料夾載入成功，但裡面沒有找到 mp3 / mp4 / m4a 等媒體檔：${folder}`, 5500);
    return 'empty';
  }
  renderPlaylist();
  let idx = 0;
  if (restoreTrack) {
    const found = playlist.findIndex((t) => t.relPath === restoreTrack);
    if (found >= 0) idx = found;
  }
  await loadTrack(idx, false);
  if (!quiet) toast(`已載入 ${playlist.length} 個媒體檔，字幕自動配對完成`);
  return true;
}

function loadTrack(i, autoplay = false) {
  return withLoading('載入字幕中…', () => loadTrackInner(i, autoplay));
}
async function loadTrackInner(i, autoplay = false) {
  if (i < 0 || i >= playlist.length) return;
  if (dirty && !(await confirmDiscardOrSave())) return;
  saveCurrentPosition(); // 切換曲目前存上一首的位置（同曲目重載則存目前點、還原回來）
  const seq = ++loadSeq;
  cancelPendingResume();
  transcoding = false;
  currentIndex = i;
  const item = playlist[i];
  if (mediaLoaded) media.pause();
  $('btnPlay').textContent = '▶';
  stopWatch();
  conflict = null;
  subtitleRaw = null;
  $('btnTranscode').style.display = 'none';
  clearDirty();

  if (mode === 'folder') {
    mediaLoaded = true;
    const isAudio = AUDIO_EXTS.includes(item.ext);
    // 先登記待還原位置，metadata 到達後由 applyPendingResume 套用；
    // 登記期間 saveCurrentPosition 會跳過，避免用 0 覆蓋保存位置。
    const saved = savedPosition(positions, folder, item.relPath);
    if (saved != null) {
      pendingResume = {
        seq, folder, relPath: item.relPath, seconds: saved, autoplay,
        loadingId: beginLoading('定位中…'),
      };
      // metadata 一直不來（檔案壞掉/網路卡住）也要收掉指示，不要無限轉
      setTimeout(() => {
        if (pendingResume?.seq === seq) {
          cancelPendingResume();
          toast('定位逾時，媒體可能載入失敗；可按空白鍵播放確認', 5000);
        }
      }, 15000);
    }
    media.src = `/api/media?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(item.relPath)}`;
    media.style.display = isAudio ? 'none' : 'block';
    $('fakeScreen').style.display = isAudio ? 'flex' : 'none';
    $('fakeTitle').textContent = item.name;
    $('fakeHint').textContent = '';
    media.playbackRate = speed;
    subtitleRelPath = item.subtitleRelPath;
    subtitleFileName = item.subtitleName;
    cues = [];
    baseHash = null;
    if (subtitleRelPath) {
      try {
        const sub = await api(
          `/api/subtitle?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(subtitleRelPath)}`,
        );
        if (seq !== loadSeq) return; // 已切到別首，舊字幕不要套上來
        cues = parseSubtitleText(sub.text); subtitleRaw = sub.text;
        baseHash = sub.hash;
      } catch (err) {
        toast(`字幕載入失敗：${err.message}`, 4500);
      }
      startWatch();
    }
    api('/api/state', {
      method: 'POST',
      body: JSON.stringify({ lastTrack: item.relPath }),
    }).catch(() => {});
  } else {
    // 拖放檔案模式（無穩定路徑，不保存/還原播放位置）
    mediaLoaded = true;
    const isAudio = AUDIO_EXTS.includes(extOf(item.name));
    media.src = item.url;
    media.style.display = isAudio ? 'none' : 'block';
    $('fakeScreen').style.display = isAudio ? 'flex' : 'none';
    $('fakeTitle').textContent = item.name;
    $('fakeHint').textContent = '';
    media.playbackRate = speed;
    cues = item.cues ? item.cues.map((c) => ({ ...c })) : [];
    subtitleRaw = item.rawText ?? null;
    subtitleRelPath = null;
    subtitleFileName = item.subtitleName;
    baseHash = null;
  }
  renderCues();
  renderPlaylist();
  refresh(true);
  if (autoplay) play();
}
function nextTrack() {
  if (!playlist.length) {
    toast('尚未載入檔案，請先輸入資料夾路徑載入，或拖放檔案進視窗');
  } else if (currentIndex < playlist.length - 1) {
    loadTrack(currentIndex + 1, true);
  } else {
    toast('已經是清單最後一首');
  }
}
function prevTrack() {
  if (!playlist.length) {
    toast('尚未載入檔案，請先輸入資料夾路徑載入，或拖放檔案進視窗');
  } else if (currentIndex > 0) {
    loadTrack(currentIndex - 1, true);
  } else {
    toast('已經是清單第一首');
  }
}

/* ---------------- 字幕監看（外部修改自動重載） ---------------- */
function startWatch() {
  stopWatch();
  if (mode !== 'folder' || !subtitleRelPath) return;
  watchSource = new EventSource(
    `/api/subtitle/watch?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(subtitleRelPath)}`,
  );
  watchSource.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'changed') {
      if (msg.hash === baseHash) return;
      if (!dirty && !conflict) {
        cues = parseSubtitleText(msg.text); subtitleRaw = msg.text;
        baseHash = msg.hash;
        renderCues();
        toast('字幕已自動重新載入（外部修改）');
      } else {
        conflict = { text: msg.text, hash: msg.hash };
        showConflict();
      }
    } else if (msg.type === 'deleted') {
      toast('字幕檔已被外部刪除，存檔會重新建立', 4500);
      if (!dirty) baseHash = null;
    } else if (msg.type === 'error') {
      toast(`字幕監看失敗：${msg.error}`, 4500);
    }
  };
  watchSource.onerror = () => {
    // EventSource 會自動重連；只在持續失敗時由使用者察覺，不跳 toast 洗版
  };
}
function stopWatch() {
  if (watchSource) {
    watchSource.close();
    watchSource = null;
  }
}

/* ---------------- 認領資料夾模式 ----------------
 * 拖放模式不知道原路徑、無法寫回。認領 = 用路徑輸入框的值或上次資料夾
 * 試掃描（remember=false，配對成功前不改上次資料夾），找到同名媒體
 * （存檔認領還要配對到目前格式字幕）就切回資料夾模式，之後存檔直接
 * 寫回媒體同路徑的字幕檔，不跳 Windows 存檔/下載視窗。
 */
function normalizeForCompare(text) {
  return String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}
async function scanForClaim(mediaNames, { requireSubtitle = false } = {}) {
  const candidates = claimFolderCandidates($('folderPathInput').value, lastKnownFolder);
  for (const candidatePath of candidates) {
    let data;
    try {
      data = await api('/api/folder', {
        method: 'POST',
        body: JSON.stringify({ path: candidatePath, format: currentFormat(), remember: false }),
      });
    } catch {
      continue; // 候選路徑不存在/打錯就試下一個，全部失敗才算認領不到
    }
    const tracks = mapScannedTracks(data.tracks);
    const found = findClaimCandidate(tracks, mediaNames, { requireSubtitle });
    if (found) return { folder: data.folder, tracks, track: found.track };
  }
  return null;
}
/** 切換成資料夾模式並套用掃描清單，回傳目標曲目在清單中的索引。 */
function adoptClaimedFolder(claimedFolder, tracks, track) {
  mode = 'folder';
  folder = claimedFolder;
  lastKnownFolder = claimedFolder;
  playlist = applySavedOrder(tracks, claimedFolder);
  let idx = playlist.findIndex((t) => t.relPath === track.relPath);
  if (idx < 0) {
    // 曾被使用者從清單移除的曲目：認領回來就放回清單，並從移除清單拿掉
    playlist.push(track);
    idx = playlist.length - 1;
    persistOrder();
    try {
      const removed = JSON.parse(localStorage.getItem(removedKey(claimedFolder)) || '[]');
      localStorage.setItem(
        removedKey(claimedFolder),
        JSON.stringify(removed.filter((rel) => rel !== track.relPath)),
      );
    } catch { /* 忽略 */ }
  }
  $('folderPathInput').value = claimedFolder;
  $('folderLabel').textContent = '';
  $('folderLabel').title = '';
  return idx;
}
/**
 * 存檔/自動存檔前的認領：保留已編輯的 cues、dirty 狀態與播放位置，
 * 只把模式切回資料夾、字幕目標換成媒體同路徑的配對字幕。
 * 媒體元素不重載（繼續播拖放的 object URL），所以播放不中斷、游標不跳。
 * 磁碟字幕與拖入時不同且有未存修改 → 走衝突對話框，不默默覆蓋。
 */
async function tryClaimForSave({ auto = false } = {}) {
  const item = playlist[currentIndex];
  if (!item) return false;
  const claimKey = [$('folderPathInput').value, lastKnownFolder, item.name, currentFormat()].join('|');
  if (auto && failedClaimKey === claimKey) return false; // 自動存檔不要每 10 秒重掃
  const claimed = await scanForClaim([item.name], { requireSubtitle: true });
  if (!claimed) {
    failedClaimKey = claimKey;
    return false;
  }
  const wasDirty = dirty;
  const preservedRaw = subtitleRaw;
  const hadCues = cues.length > 0;
  currentIndex = adoptClaimedFolder(claimed.folder, claimed.tracks, claimed.track);
  const track = playlist[currentIndex];
  subtitleRelPath = track.subtitleRelPath;
  subtitleFileName = track.subtitleName;
  droppedFiles = [];
  let sub = null;
  try {
    sub = await api(
      `/api/subtitle?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(subtitleRelPath)}`,
    );
  } catch (err) {
    toast(`已對應到資料夾，但字幕讀取失敗：${err.message}`, 5000);
  }
  if (sub) {
    const diskDiffers = preservedRaw != null &&
      normalizeForCompare(sub.text) !== normalizeForCompare(preservedRaw);
    if (wasDirty && diskDiffers) {
      conflict = { text: sub.text, hash: sub.hash };
      baseHash = null;
    } else if (!wasDirty && (!hadCues || diskDiffers)) {
      cues = parseSubtitleText(sub.text);
      subtitleRaw = sub.text;
      baseHash = sub.hash;
      renderCues();
    } else {
      baseHash = sub.hash; // 已編輯的 cues 保留，以磁碟現況為存檔基準
    }
  } else {
    baseHash = null;
  }
  startWatch();
  renderPlaylist();
  renderSubtitlePath();
  renderSaveStatus();
  api('/api/state', {
    method: 'POST',
    body: JSON.stringify({ lastFolder: folder, lastTrack: track.relPath }),
  }).catch(() => {});
  if (conflict) showConflict();
  return true;
}

/* ---------------- 存檔與衝突 ---------------- */
/** 下載一份字幕（次要功能）：不寫回原檔，dirty 保留，狀態明確標示。 */
function downloadSubtitle() {
  if (!cues.length) {
    toast('沒有字幕可下載');
    return;
  }
  const blob = new Blob([buildSubtitleText()], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = subtitleFileName || `subtitle${SUBTITLE_FORMATS[currentFormat()].exts[0]}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  lastDownloadedAt = Date.now();
  renderSaveStatus();
  toast('已下載字幕檔（未寫回原檔；要寫回請用「存檔」並確認上方資料夾路徑）', 5000);
}

async function saveSubtitle(options = {}) {
  // 存檔指示：狀態列小 spinner＋「存檔中…」，延遲 150ms 顯示避免閃爍
  const spinnerTimer = setTimeout(() => {
    $('saveSpinner').hidden = false;
    $('saveStatus').textContent = '存檔中…';
    $('saveStatus').classList.remove('warn');
  }, 150);
  try {
    return await saveSubtitleInner(options);
  } finally {
    clearTimeout(spinnerTimer);
    $('saveSpinner').hidden = true;
    renderSaveStatus();
  }
}
async function saveSubtitleInner({ auto = false } = {}) {
  if (saving) return false;
  if (conflict) {
    if (!auto) showConflict();
    return false;
  }
  if (mode === 'files') {
    // 先認領回資料夾模式直接寫回；認領不到不跳下載視窗，引導輸入路徑。
    saving = true;
    let claimed = false;
    try {
      claimed = await tryClaimForSave({ auto });
    } finally {
      saving = false;
    }
    if (!claimed) {
      if (auto) {
        // 不清除 dirty、不更新「上次存檔」，狀態列常駐警告，不跳 toast 洗版
        saveWarning = '自動存檔未寫回：拖放模式不知道原路徑，請在上方輸入媒體所在資料夾路徑載入';
        renderSaveStatus();
      } else {
        toast(
          '拖放模式不知道原路徑，無法直接存回。請在上方輸入媒體所在資料夾路徑載入後即可直接存回（不會跳下載視窗）',
          7000,
        );
        $('folderPathInput').focus();
        $('folderPathInput').select();
      }
      return false;
    }
    if (conflict) return false; // 認領時發現磁碟版不同，已跳衝突對話框
    if (!dirty) {
      if (!auto) {
        toast(
          `已對應到資料夾模式，字幕在 ${joinDisplayPath(folder, subtitleRelPath)}，目前沒有未存修改`,
          5500,
        );
      }
      return true;
    }
    // 認領成功且有未存修改：往下走資料夾模式寫回
  }
  if (!cues.length) {
    if (!auto) toast('沒有字幕可存');
    return false;
  }
  if (mode !== 'folder') {
    if (!auto) toast('尚未載入檔案，請先輸入資料夾路徑載入，或拖放檔案進視窗');
    return false;
  }
  if (!subtitleRelPath) {
    if (!auto) toast('這個檔案沒有配對到字幕檔，無法存檔', 4000);
    return false;
  }
  saving = true;
  try {
    const text = buildSubtitleText();
    const data = await api('/api/subtitle/save', {
      method: 'POST',
      body: JSON.stringify({ folder, file: subtitleRelPath, text, baseHash }),
    });
    baseHash = data.hash;
    subtitleRaw = text;
    clearDirty(data.savedAt);
    if (!auto) toast(`已存檔：${data.path || joinDisplayPath(folder, subtitleRelPath)}`, 4500);
    return true;
  } catch (err) {
    if (err.status === 409) {
      // 外部已改：抓外部版內容走衝突對話框
      try {
        const sub = await api(
          `/api/subtitle?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(subtitleRelPath)}`,
        );
        conflict = { text: sub.text, hash: sub.hash };
      } catch {
        conflict = { text: '', hash: err.data?.currentHash ?? null };
      }
      showConflict();
    } else {
      toast(`存檔失敗：${err.message}`, 5000);
    }
    return false;
  } finally {
    saving = false;
  }
}

function showConflict() {
  if (!conflict) return;
  $('conflictModal').style.display = 'flex';
}
function hideConflict() {
  $('conflictModal').style.display = 'none';
}
$('conflictLoadExternal').addEventListener('click', () => {
  if (!conflict) return;
  cues = parseSubtitleText(conflict.text); subtitleRaw = conflict.text;
  baseHash = conflict.hash;
  conflict = null;
  hideConflict();
  clearDirty();
  renderCues();
  toast('已載入外部版字幕');
});
$('conflictKeepMine').addEventListener('click', async () => {
  if (!conflict) return;
  baseHash = conflict.hash; // 以外部版為基準，下次存檔覆蓋它
  conflict = null;
  hideConflict();
  const ok = await saveSubtitle();
  if (ok) toast('已保留你的版本並存檔覆蓋');
});
$('conflictLater').addEventListener('click', () => {
  hideConflict();
  toast('衝突未處理，自動存檔暫停；按 Ctrl+S 可再處理', 4500);
});

/* ---------------- 自動存檔 ---------------- */
function restartAutosave() {
  clearInterval(autosaveTimer);
  autosaveTimer = null;
  const sec = settings.autosaveSec;
  if (!sec || sec <= 0) return;
  autosaveTimer = setInterval(() => {
    // 拖放模式也跑：saveSubtitle 會先認領資料夾模式寫回，認領不到只更新
    // 狀態列警告（不清除 dirty、不假裝存了、不跳 toast）。
    if (dirty && !conflict && (mode === 'folder' || mode === 'files')) {
      saveSubtitle({ auto: true });
    }
  }, sec * 1000);
}

/* ---------------- 設定 ---------------- */
async function persistSettings() {
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify(settings) });
  } catch {
    try { localStorage.setItem('subtitle-editor:settings', JSON.stringify(settings)); } catch { /* 忽略 */ }
  }
}
function applySettingsToUi() {
  $('followCheck').checked = settings.follow;
  $('backupCheck').checked = settings.backup;
  $('autosaveSec').value = settings.autosaveSec;
  document.querySelectorAll('input[name="subtitleFormat"]').forEach((radio) => {
    radio.checked = radio.value === currentFormat();
  });
}

/** 切換字幕格式：重新配對清單並重載目前曲目的該格式字幕。 */
function switchSubtitleFormat(nextFormat) {
  return withLoading('切換字幕格式中…', () => switchSubtitleFormatInner(nextFormat));
}
async function switchSubtitleFormatInner(nextFormat) {
  if (nextFormat === settings.subtitleFormat) return;
  if (dirty) {
    const discard = window.confirm(
      `字幕有未存的修改，切換到 ${SUBTITLE_FORMATS[nextFormat].label} 會捨棄這些修改。\n` +
      '按「確定」捨棄修改並切換，按「取消」留在目前格式。',
    );
    if (!discard) {
      applySettingsToUi(); // radio 還原
      return;
    }
    dirty = false;
    conflict = null;
    $('dirtyDot').classList.remove('on');
  }
  settings.subtitleFormat = nextFormat;
  persistSettings();
  const currentRel = playlist[currentIndex]?.relPath;
  const currentName = playlist[currentIndex]?.name;
  try {
    if (mode === 'folder' && folder) {
      await openFolder(folder, { restoreTrack: currentRel, quiet: true });
    } else if (mode === 'files' && droppedFiles.length) {
      playlist = await buildDroppedPlaylist(droppedFiles);
      const idx = Math.max(0, playlist.findIndex((t) => t.name === currentName));
      currentIndex = -1;
      renderPlaylist();
      await loadTrack(idx, false);
    } else {
      // 空狀態：只更新格式與空狀態文案，沒有曲目可重載
      renderPlaylist();
      renderCues();
    }
    toast(`字幕格式已切換為 ${formatLabel()}，清單已重新配對`);
  } catch (err) {
    toast(`切換格式失敗：${err.message}`, 5000);
  }
}
document.querySelectorAll('input[name="subtitleFormat"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    if (radio.checked) switchSubtitleFormat(radio.value);
  });
});
$('followCheck').addEventListener('change', (e) => {
  settings.follow = e.target.checked;
  persistSettings();
  toast(settings.follow ? '自動捲動定位：開' : '自動捲動定位：關');
});
$('backupCheck').addEventListener('change', (e) => {
  settings.backup = e.target.checked;
  persistSettings();
  toast(settings.backup ? '存檔前備份 .bak：開' : '存檔前備份 .bak：關');
});
$('autosaveSec').addEventListener('change', (e) => {
  const n = Math.max(0, Math.min(3600, Math.round(Number(e.target.value) || 0)));
  settings.autosaveSec = n;
  e.target.value = n;
  restartAutosave(); // 即時生效
  persistSettings();
  toast(n > 0 ? `自動存檔改為每 ${n} 秒，已即時生效` : '自動存檔已停用');
});

/* ---------------- 資料夾載入 UI（路徑輸入框） ---------------- */
async function loadFolderFromInput() {
  // 容忍從檔案總管「複製為路徑」貼上的引號
  const path = $('folderPathInput').value.trim().replace(/^"+|"+$/g, '');
  if (!path) {
    toast('請先在上方貼上資料夾路徑，或把檔案/資料夾拖進視窗');
    $('folderPathInput').focus();
    return;
  }
  $('folderPathInput').value = path;
  try {
    const ok = await openFolder(path, { manual: true });
    if (ok === true) $('folderPathInput').blur();
    // ok === 'empty' 時 openFolder 已跳「掃不到媒體」toast；ok === false 是未存修改取消
  } catch (err) {
    // 後端訊息可分辨：資料夾不存在 / 不是資料夾 / 連不上 API
    toast(`開啟失敗：${err.message}`, 6000);
    $('folderPathInput').focus();
    $('folderPathInput').select();
  }
}
$('btnLoadFolder').addEventListener('click', loadFolderFromInput);
$('folderPathInput').addEventListener('keydown', (e) => {
  if (e.code === 'Enter') {
    e.preventDefault();
    loadFolderFromInput();
  }
  // 其他按鍵交給全域快速鍵處理：空白鍵/方向鍵照常打字、Tab 切換面板（定版）、
  // Ctrl+S 存檔、Esc 回播放面板。
});
/* ---------------- 拖放真檔案 ----------------
 * 瀏覽器拖放只給被拖的檔案，拿不到同資料夾其他檔案：
 * - 已載入資料夾且拖入檔名對應清單曲目 → 直接切到該曲目（字幕配對好、可寫回）
 * - 認領：路徑輸入框/上次資料夾掃描能對應同名媒體 → 直接資料夾模式載入
 * - 拖整個資料夾 → webkitGetAsEntry 遞迴讀取後配對（認領不到才進拖放模式）
 * - 只拖單一媒體檔且認領不到 → 照常播放，但明確說明看不到同資料夾字幕
 */
async function buildDroppedPlaylist(files) {
  const pairs = pairDroppedFiles(files, {
    mediaExts: MEDIA_EXTS,
    subtitleExts: SUBTITLE_FORMATS[currentFormat()].exts,
  });
  const list = [];
  for (const pair of pairs) {
    const rawText = pair.subtitleFile ? await pair.subtitleFile.text() : null;
    list.push({
      name: pair.file.name,
      relPath: pair.relPath,
      url: URL.createObjectURL(pair.file),
      subtitleName: pair.subtitleFile ? pair.subtitleFile.name : null,
      rawText,
      cues: rawText ? parseSubtitleText(rawText) : null,
    });
  }
  return list;
}

/** 遞迴讀取拖入的資料夾 entry，回傳帶 _relPath 的 File 清單。 */
async function collectEntryFiles(entry, out) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    file._relPath = entry.fullPath.replace(/^\/+/, '');
    out.push(file);
    return;
  }
  if (!entry.isDirectory) return;
  if (entry.name.startsWith('.') || entry.name === 'node_modules') return;
  const reader = entry.createReader();
  // readEntries 一次只回一批，要讀到空陣列為止
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    for (const child of batch) await collectEntryFiles(child, out);
  }
}

function addDroppedFiles(files, options = {}) {
  return withLoading('載入檔案中…', () => addDroppedFilesInner(files, options));
}
async function addDroppedFilesInner(files, { droppedFolder = false } = {}) {
  const mediaFiles = files.filter((f) => MEDIA_EXTS.includes(extOf(f.name)));
  if (!mediaFiles.length) {
    toast('拖進來的內容裡沒有 mp3 / mp4 / m4a 等媒體檔', 4000);
    return;
  }
  // (a) 已載入資料夾、拖入單一媒體檔且檔名對應清單曲目：切到資料夾模式該曲目，
  // 用掃描配對好的字幕，存檔可寫回原檔。
  if (!droppedFolder && mode === 'folder' && mediaFiles.length === 1) {
    const idx = findTrackIndexByFileName(playlist, mediaFiles[0].name);
    if (idx >= 0) {
      await loadTrack(idx, true);
      const item = playlist[idx];
      toast(
        `已對應到資料夾清單內的 ${item.relPath}` +
        (item.subtitleName
          ? `，${formatLabel()} 字幕已自動載入，存檔會寫回原檔`
          : `，但該資料夾裡沒有同名 ${formatLabel()} 字幕`),
        5500,
      );
      return;
    }
  }
  // (b) 認領：用路徑輸入框或上次資料夾試掃描，拖入的媒體能在該資料夾找到
  // 同名檔案就直接以資料夾模式載入（存檔寫回原檔、播放位置可還原）。
  const claimed = await scanForClaim(mediaFiles.map((f) => f.name), { requireSubtitle: false });
  if (claimed) {
    if (dirty && !(await confirmDiscardOrSave())) return;
    dirty = false;
    conflict = null;
    $('dirtyDot').classList.remove('on');
    saveCurrentPosition();
    const idx = adoptClaimedFolder(claimed.folder, claimed.tracks, claimed.track);
    currentIndex = -1; // loadTrack 會設定；先清掉避免舊索引指到新清單
    await loadTrack(idx, true);
    const item = playlist[idx];
    toast(
      `已對應到資料夾 ${claimed.folder} 內的 ${item.relPath}` +
      (item.subtitleName
        ? `，${formatLabel()} 字幕已自動載入，存檔會直接寫回 ${joinDisplayPath(claimed.folder, item.subtitleRelPath)}`
        : `，但該資料夾裡沒有同名 ${formatLabel()} 字幕`),
      6500,
    );
    return;
  }
  if (dirty && !(await confirmDiscardOrSave())) return;
  dirty = false;
  conflict = null;
  $('dirtyDot').classList.remove('on');
  saveCurrentPosition();
  mode = 'files';
  folder = null;
  droppedFiles = files;
  $('folderLabel').textContent = droppedFolder
    ? '拖放資料夾模式（原路徑未知；存檔時會嘗試對應上方資料夾路徑寫回）'
    : '拖放檔案模式（原路徑未知；存檔時會嘗試對應上方資料夾路徑寫回）';
  $('folderLabel').title = $('folderLabel').textContent;
  playlist = await buildDroppedPlaylist(files);
  currentIndex = -1;
  renderPlaylist();
  await loadTrack(0, true);
  const paired = playlist.filter((t) => t.subtitleName).length;
  if (paired === playlist.length) {
    toast(
      `已載入 ${playlist.length} 個檔案，${formatLabel()} 字幕自動配對` +
      '（拖放模式原路徑未知；存檔時會嘗試對應上方資料夾路徑直接寫回）',
      5500,
    );
  } else {
    // (b) 明確說明瀏覽器限制，不要讓使用者以為字幕放同資料夾就會被偵測到
    toast(
      `已載入 ${playlist.length} 個檔案，${paired} 個配對到字幕。` +
      '瀏覽器拖放只拿到你拖進來的檔案，看不到同資料夾裡的字幕；' +
      '請把媒體＋字幕一起拖入、拖整個資料夾，或在上方輸入資料夾路徑載入（推薦，存檔會寫回原檔）',
      8000,
    );
  }
}
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  $('dropHint').classList.add('on');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) $('dropHint').classList.remove('on');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  $('dropHint').classList.remove('on');
  const entries = [...(e.dataTransfer.items ?? [])]
    .map((item) => item.webkitGetAsEntry?.())
    .filter(Boolean);
  const hasDirectory = entries.some((entry) => entry.isDirectory);
  if (hasDirectory) {
    // (c) 拖整個資料夾：遞迴讀取後配對
    try {
      const files = [];
      for (const entry of entries) await collectEntryFiles(entry, files);
      await addDroppedFiles(files, { droppedFolder: true });
    } catch (err) {
      toast(`讀取拖入的資料夾失敗：${err.message}，請改在上方輸入資料夾路徑載入`, 6000);
    }
    return;
  }
  addDroppedFiles([...e.dataTransfer.files]);
});

/* ---------------- 播放區操作 ---------------- */
playerWrap.addEventListener('click', (e) => {
  if (e.target.id === 'btnTranscode') return;
  setFocusPanel('player');
  togglePlay();
});
playerWrap.addEventListener('wheel', (e) => {
  e.preventDefault();
  setSpeed(speed + (e.deltaY < 0 ? 0.1 : -0.1));
}, { passive: false });
$('btnPlay').addEventListener('click', togglePlay);
$('btnNext').addEventListener('click', nextTrack);
$('btnPrev').addEventListener('click', prevTrack);
$('speedLabel').addEventListener('click', () => setSpeed(1.0));
$('btnSave').addEventListener('click', () => saveSubtitle());
$('btnDownload').addEventListener('click', downloadSubtitle);
$('btnTranscode').addEventListener('click', (e) => {
  e.stopPropagation();
  const item = playlist[currentIndex];
  if (mode !== 'folder' || !item) return;
  $('btnTranscode').style.display = 'none';
  mediaLoaded = true;
  transcoding = true;
  cancelPendingResume();
  media.src = `/api/media-transcode?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(item.relPath)}`;
  media.style.display = 'block';
  $('fakeScreen').style.display = 'none';
  media.playbackRate = speed;
  toast('ffmpeg 轉檔串流播放中（轉檔模式無法拖曳進度）', 4500);
  play();
});
$('seekbar').addEventListener('click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  const d = duration();
  if (d) seekTo((e.clientX - r.left) / r.width * d);
});

/* ---------------- 焦點切換 ---------------- */
function setFocusPanel(which) {
  focusPanel = which;
  playerWrap.classList.toggle('focused', which === 'player');
  $('subPanel').classList.toggle('focused', which === 'sub');
  $('focusName').textContent = which === 'player' ? '播放面板' : '字幕編輯面板';
}
function toggleFocusPanel() {
  if (focusPanel === 'player') {
    setFocusPanel('sub');
    const idx = activeCue >= 0 ? activeCue : 0;
    const row = cueList.children[idx];
    const ta = row?.querySelector('textarea');
    if (ta) {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(ta.value.length, ta.value.length);
      scrollCueIntoView(row, 'auto');
    }
  } else {
    setFocusPanel('player');
    document.activeElement?.blur();
  }
}
$('subPanel').addEventListener('mousedown', () => setFocusPanel('sub'));

// 跳上/下一句並定位播放。連按時以「上次跳到的句子」為基準，
// 不等播放位置回報更新 activeCue，快速連按才不會卡在同一句。
let lastJumpCue = -1;
let lastJumpAt = 0;
function jumpCue(dir, focusTextarea) {
  if (!cues.length) return;
  const base = (Date.now() - lastJumpAt < 2000 && lastJumpCue >= 0)
    ? lastJumpCue
    : (activeCue < 0 ? 0 : activeCue);
  const target = Math.max(0, Math.min(cues.length - 1, base + dir));
  lastJumpCue = target;
  lastJumpAt = Date.now();
  seekTo(cues[target].start + 0.01);
  const row = cueList.children[target];
  const ta = row?.querySelector('textarea');
  if (focusTextarea && ta) {
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
  scrollCueIntoView(row, 'auto');
}

/* ---------------- 快速鍵（定版） ---------------- */
window.addEventListener('keydown', (e) => {
  if ($('conflictModal').style.display === 'flex') return;

  const el = document.activeElement;
  const editing = el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT');

  // Tab 單鍵切換面板：任何狀態都生效，不跳欄位（使用者定版）
  if (e.code === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    toggleFocusPanel();
    return;
  }
  if (e.ctrlKey && e.code === 'KeyE') { e.preventDefault(); toggleFocusPanel(); return; }
  if (e.ctrlKey && e.code === 'KeyS') { e.preventDefault(); saveSubtitle(); return; }
  if (e.ctrlKey && e.code === 'Space') { e.preventDefault(); togglePlay(); return; }
  if (e.ctrlKey && e.code === 'ArrowLeft') { e.preventDefault(); seekBy(e.shiftKey ? -1 : -5); return; }
  if (e.ctrlKey && e.code === 'ArrowRight') { e.preventDefault(); seekBy(e.shiftKey ? 1 : 5); return; }
  if (e.altKey && (e.code === 'ArrowUp' || e.code === 'ArrowDown')) {
    e.preventDefault();
    jumpCue(e.code === 'ArrowDown' ? 1 : -1, editing);
    return;
  }
  // 區塊模式（focus 在字幕區、沒在編輯文字）：↑↓ 直接跳上/下一句。
  // 編輯中不攔，上下鍵照常在句內移動游標（使用者定版）。
  if (focusPanel === 'sub' && !editing && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey
      && (e.code === 'ArrowUp' || e.code === 'ArrowDown')) {
    e.preventDefault();
    jumpCue(e.code === 'ArrowDown' ? 1 : -1, false);
    return;
  }
  // 區塊模式按 Enter 進入目前句編輯
  if (focusPanel === 'sub' && !editing && e.code === 'Enter') {
    const row = cueList.children[activeCue >= 0 ? activeCue : 0];
    const ta = row?.querySelector('textarea');
    if (ta) {
      e.preventDefault();
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
    return;
  }
  if (editing) {
    if (e.code === 'Escape') {
      // 第一下 Esc 只離開文字編輯、停在字幕區塊（可用↑↓跳句）；
      // 區塊模式再按 Esc 才回播放面板（見下方非編輯分支）
      e.preventDefault();
      el.blur();
      setFocusPanel('sub');
    }
    return; // 編輯中空白鍵/方向鍵照常打字
  }
  if (focusPanel === 'sub' && e.code === 'Escape') {
    e.preventDefault();
    setFocusPanel('player');
    return;
  }
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowLeft') { e.preventDefault(); seekBy(e.shiftKey ? -1 : -5); }
  else if (e.code === 'ArrowRight') { e.preventDefault(); seekBy(e.shiftKey ? 1 : 5); }
  else if (e.code === 'Digit0') setSpeed(1.0);
});

window.addEventListener('beforeunload', (e) => {
  saveCurrentPosition({ beacon: true });
  if (dirty) e.preventDefault();
});

/* ---------------- 初始化 ----------------
 * 還原鏈路：/api/state 讀 lastFolder＋lastTrack＋positions，
 * openFolder 掃描配對後 loadTrack 還原曲目，metadata 到達後還原播放位置。
 * 沒有上次資料夾、或還原失敗時顯示空狀態引導（不放示範資料），
 * 路徑輸入框保留上次路徑方便修正。
 */
async function init() {
  setSpeed(1.0, false);
  showEmptyState();
  let state = null;
  try {
    state = await api('/api/state');
  } catch (err) {
    toast(`${err.message}。請確認 start-web 視窗還開著，再重新整理頁面`, 6000);
    return;
  }
  if (state?.settings) settings = { ...settings, ...state.settings };
  positions = state?.positions ?? {};
  applySettingsToUi();
  restartAutosave();
  renderCues(); // 空狀態文案依目前字幕格式顯示
  if (!state?.lastFolder) return; // 第一次使用：空狀態引導貼上路徑/拖放
  lastKnownFolder = state.lastFolder;
  $('folderPathInput').value = state.lastFolder; // 預填，失敗也能直接修正重載
  try {
    const result = await openFolder(state.lastFolder, {
      restoreTrack: state.lastTrack,
      quiet: true,
    });
    if (result === true) {
      toast(`已還原上次的資料夾：${state.lastFolder}`, 3500);
    }
    // result === 'empty'：openFolder 已顯示空狀態並跳「掃不到媒體」說明
  } catch (err) {
    showEmptyState();
    $('folderPathInput').value = state.lastFolder; // 保留上次路徑方便修正
    toast(
      `上次的資料夾開啟失敗：${err.message}。路徑已保留在上方輸入框，修正後按 Enter 重新載入`,
      6500,
    );
  }
}
init();
