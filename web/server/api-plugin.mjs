// Vite dev/preview server 的本機 API plugin。
//
// 前端本身不能讀寫本機檔案，所以由這個 plugin 提供：
// 資料夾掃描與 srt 配對、媒體串流（含 Range）、字幕讀寫（衝突檢查、
// .bak 備份、原子寫入）、字幕外部修改的 SSE 監看、設定持久化、
// ffmpeg 轉檔備援串流。
//
// 安全邊界：vite.config.js 把 host 綁在 127.0.0.1，這個 API 只供本機使用，
// 不要改成 0.0.0.0 對外開放——它能讀寫本機檔案與執行 ffmpeg。
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, watch } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIO_EXTS,
  DEFAULT_SETTINGS,
  MEDIA_EXTS,
  MIME_TYPES,
  OwnWriteRegistry,
  SUBTITLE_EXTS,
  envWithoutVenv,
  normalizeSubtitleFormat,
  fileExt,
  hashText,
  parseRange,
  readSubtitleFile,
  resolveInside,
  saveSubtitleFile,
  scanFolder,
  validateSettings,
} from './lib.mjs';
import { applyPositionPatch, sanitizePositions } from '../src/resume.mjs';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(PLUGIN_DIR, '..', '..');
const STATE_DIR = process.env.SUBTITLE_EDITOR_STATE_DIR
  ? path.resolve(process.env.SUBTITLE_EDITOR_STATE_DIR)
  : path.join(PROJECT_DIR, '.local');
const STATE_FILE = path.join(STATE_DIR, 'state.json');

const ownWrites = new OwnWriteRegistry();

/* ---------------- 本機狀態 ---------------- */

async function readState() {
  try {
    const raw = JSON.parse(await readFile(STATE_FILE, 'utf-8'));
    return {
      lastFolder: raw.lastFolder ?? null,
      lastTrack: raw.lastTrack ?? null,
      // 播放位置：{folder 絕對路徑: {relPath: 秒數}}，重啟後還原到上次停止點
      positions: sanitizePositions(raw.positions),
      settings: validateSettings(raw.settings, DEFAULT_SETTINGS),
    };
  } catch {
    return { lastFolder: null, lastTrack: null, positions: {}, settings: { ...DEFAULT_SETTINGS } };
  }
}

/*
 * state 寫入序列化：播放位置每 5 秒存一次，載入資料夾/存設定也會寫，
 * 併發 rename 同一個 tmp 檔在 Windows 會噴 ENOENT/EPERM raw 錯誤給使用者。
 * 排隊寫入＋唯一 tmp 名＋rename 重試，失敗只記 log、不讓操作跟著失敗
 * （state 只是還原用的便利資料，寫不進去不該擋掃描/存字幕）。
 */
let stateWriteQueue = Promise.resolve();
function writeState(state) {
  const task = stateWriteQueue.then(async () => {
    await mkdir(STATE_DIR, { recursive: true });
    const tmp = `${STATE_FILE}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
    let lastErr;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmp, STATE_FILE);
        return;
      } catch (err) {
        lastErr = err;
        // Windows 上目標檔被防毒/索引短暫占用時 rename 會 EPERM/EBUSY，等一下再試
        await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
      }
    }
    // rename 實在過不去就直接寫目標檔，至少把狀態存下來
    try {
      await writeFile(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
    } catch {
      throw lastErr;
    }
  });
  // 佇列本身不因單次失敗卡死；錯誤交給呼叫端決定要不要理
  stateWriteQueue = task.catch(() => {});
  return task;
}

async function patchState(patch) {
  const state = await readState();
  const next = { ...state, ...patch };
  if (patch.settings) next.settings = validateSettings(patch.settings, state.settings);
  if (patch.position !== undefined) {
    // position 是單筆 patch {folder, relPath, seconds|null}，套用到既有 positions，
    // 不要整包覆蓋掉其他曲目的保存位置。
    const positions = applyPositionPatch(state.positions, patch.position);
    if (positions === null) throw new Error('播放位置 patch 不合法');
    next.positions = positions;
    delete next.position;
  }
  try {
    await writeState(next);
  } catch (err) {
    // 狀態存不進去只記 log，不要把 state.json 的 raw 錯誤丟給使用者、
    // 也不要讓掃描資料夾/存設定跟著失敗
    console.warn('[subtitle-editor] 狀態檔寫入失敗（不影響本次操作）：', err.message);
  }
  return next;
}

/* ---------------- HTTP 小工具 ---------------- */

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('請求內容過大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new Error('請求格式不正確，請重新整理頁面再試');
  }
}

/* ---------------- 各端點 ---------------- */

async function handleFolder(req, res) {
  const { path: folder, format, remember } = await readJsonBody(req);
  if (!folder || typeof folder !== 'string') {
    return sendJson(res, 400, { error: '缺少資料夾路徑' });
  }
  let st;
  try {
    st = await stat(folder);
  } catch {
    return sendJson(res, 400, { error: `資料夾不存在：${folder}` });
  }
  if (!st.isDirectory()) return sendJson(res, 400, { error: `不是資料夾：${folder}` });
  const tracks = await scanFolder(folder, normalizeSubtitleFormat(format));
  // remember=false：只是試掃描認領拖放檔案，配對成功前不要改掉上次資料夾。
  if (remember !== false) await patchState({ lastFolder: path.resolve(folder) });
  return sendJson(res, 200, { folder: path.resolve(folder), tracks });
}

async function handleMedia(req, res, url) {
  const folder = url.searchParams.get('folder');
  const file = url.searchParams.get('file');
  const abs = resolveInside(folder, file);
  if (!abs || !MEDIA_EXTS.includes(fileExt(abs))) {
    return sendJson(res, 400, { error: '媒體路徑不合法' });
  }
  let st;
  try {
    st = await stat(abs);
  } catch {
    return sendJson(res, 404, { error: '媒體檔不存在' });
  }
  const range = parseRange(req.headers.range, st.size);
  if (range === 'invalid') {
    res.writeHead(416, { 'content-range': `bytes */${st.size}` });
    return res.end();
  }
  const headers = {
    'content-type': MIME_TYPES[fileExt(abs)] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  };
  if (range) {
    headers['content-range'] = `bytes ${range.start}-${range.end}/${st.size}`;
    headers['content-length'] = range.end - range.start + 1;
    res.writeHead(206, headers);
    return createReadStream(abs, { start: range.start, end: range.end }).pipe(res);
  }
  headers['content-length'] = st.size;
  res.writeHead(200, headers);
  return createReadStream(abs).pipe(res);
}

async function handleMediaTranscode(req, res, url) {
  const folder = url.searchParams.get('folder');
  const file = url.searchParams.get('file');
  const abs = resolveInside(folder, file);
  if (!abs || !MEDIA_EXTS.includes(fileExt(abs)) || !existsSync(abs)) {
    return sendJson(res, 400, { error: '媒體路徑不合法或不存在' });
  }
  // ffmpeg 一律用系統 PATH 版：子程序 env 移除 .venv 路徑，絕不使用 venv 內的 ffmpeg。
  const isAudio = AUDIO_EXTS.includes(fileExt(abs));
  const args = isAudio
    ? ['-v', 'error', '-i', abs, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1']
    : ['-v', 'error', '-i', abs,
       '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
       '-c:a', 'aac', '-b:a', '160k',
       '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
       '-f', 'mp4', 'pipe:1'];
  const child = spawn('ffmpeg', args, { env: envWithoutVenv(), windowsHide: true });
  let sent = false;
  child.on('error', (err) => {
    if (!sent) sendJson(res, 500, { error: `無法執行系統 PATH 的 ffmpeg：${err.message}` });
  });
  child.stdout.once('data', (first) => {
    sent = true;
    res.writeHead(200, {
      'content-type': isAudio ? 'audio/mpeg' : 'video/mp4',
      'cache-control': 'no-store',
    });
    res.write(first);
    child.stdout.pipe(res);
  });
  child.stderr.on('data', () => {}); // 吞掉 log，避免 pipe 塞住
  child.on('close', () => { if (sent && !res.writableEnded) res.end(); });
  req.on('close', () => child.kill());
}

async function handleSubtitleGet(req, res, url) {
  const abs = resolveInside(url.searchParams.get('folder'), url.searchParams.get('file'));
  if (!abs || !SUBTITLE_EXTS.includes(fileExt(abs))) return sendJson(res, 400, { error: '字幕路徑不合法' });
  try {
    const { text, hash, mtimeMs } = await readSubtitleFile(abs);
    return sendJson(res, 200, { text, hash, mtimeMs });
  } catch (err) {
    if (err.code === 'ENOENT') return sendJson(res, 404, { error: '字幕檔不存在', code: 'not_found' });
    throw err;
  }
}

async function handleSubtitleSave(req, res) {
  const { folder, file, text, baseHash } = await readJsonBody(req, 5 * 1024 * 1024);
  const abs = resolveInside(folder, file);
  if (!abs || !SUBTITLE_EXTS.includes(fileExt(abs))) return sendJson(res, 400, { error: '只允許寫入資料夾內的 .srt/.vtt/.ass/.ssa 字幕檔' });
  if (typeof text !== 'string') return sendJson(res, 400, { error: '缺少字幕內容' });
  const { settings } = await readState();
  const result = await saveSubtitleFile(abs, text, baseHash ?? null, {
    backup: settings.backup,
    registry: ownWrites,
    registryKey: abs,
  });
  if (!result.ok) {
    return sendJson(res, 409, {
      error: '字幕檔已被外部修改，未覆寫',
      currentHash: result.currentHash,
      mtimeMs: result.mtimeMs,
    });
  }
  return sendJson(res, 200, {
    hash: result.hash,
    mtimeMs: result.mtimeMs,
    savedAt: Date.now(),
    path: result.path, // 實際寫入的絕對路徑，前端顯示存檔位置用
  });
}

function handleSubtitleWatch(req, res, url) {
  const abs = resolveInside(url.searchParams.get('folder'), url.searchParams.get('file'));
  if (!abs || !SUBTITLE_EXTS.includes(fileExt(abs))) return sendJson(res, 400, { error: '字幕路徑不合法' });
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  let lastHash = null;
  let debounce = null;
  let closed = false;

  // 監看父目錄而非檔案本身：原子寫入（rename 換檔）與檔案尚不存在時都還能收到事件。
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  let watcher = null;
  try {
    watcher = watch(dir, (eventType, filename) => {
      if (filename && filename !== base) return;
      clearTimeout(debounce);
      debounce = setTimeout(async () => {
        if (closed) return;
        let current = null;
        try {
          current = await readSubtitleFile(abs);
        } catch (err) {
          if (err.code === 'ENOENT') {
            if (lastHash !== null) { lastHash = null; send({ type: 'deleted' }); }
            return;
          }
          return;
        }
        if (current.hash === lastHash) return;
        const wasOwn = ownWrites.isOwn(abs, current.hash);
        lastHash = current.hash;
        if (wasOwn) return; // 自己存檔造成的變更不送，避免重載迴圈
        send({ type: 'changed', hash: current.hash, mtimeMs: current.mtimeMs, text: current.text });
      }, 300);
    });
  } catch {
    // 目錄不存在等狀況：送出錯誤事件後關閉，前端會提示
    send({ type: 'error', error: '無法監看字幕檔所在目錄' });
    return res.end();
  }

  readSubtitleFile(abs)
    .then(({ hash }) => { lastHash = hash; send({ type: 'ready', hash }); })
    .catch(() => send({ type: 'ready', hash: null }));

  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 25000);
  req.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(debounce);
    watcher?.close();
  });
}

/* ---------------- plugin 本體 ---------------- */

export function createSubtitleApiPlugin() {
  const middleware = async (req, res, next) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/')) return next();
    try {
      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, await readState());
      }
      if (req.method === 'POST' && url.pathname === '/api/state') {
        const body = await readJsonBody(req);
        // 只 patch 有帶的欄位：保存播放位置時不能把 lastTrack 洗掉，反之亦然。
        const patch = {};
        if (Object.hasOwn(body, 'lastFolder')) patch.lastFolder = body.lastFolder ?? null;
        if (Object.hasOwn(body, 'lastTrack')) patch.lastTrack = body.lastTrack ?? null;
        if (Object.hasOwn(body, 'position')) patch.position = body.position;
        try {
          return sendJson(res, 200, await patchState(patch));
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/folder') return await handleFolder(req, res);
      if (req.method === 'GET' && url.pathname === '/api/media') return await handleMedia(req, res, url);
      if (req.method === 'GET' && url.pathname === '/api/media-transcode') return await handleMediaTranscode(req, res, url);
      if (req.method === 'GET' && url.pathname === '/api/subtitle') return await handleSubtitleGet(req, res, url);
      if (req.method === 'POST' && url.pathname === '/api/subtitle/save') return await handleSubtitleSave(req, res);
      if (req.method === 'GET' && url.pathname === '/api/subtitle/watch') return handleSubtitleWatch(req, res, url);
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const state = await patchState({ settings: body });
        return sendJson(res, 200, { settings: state.settings });
      }
      return sendJson(res, 404, {
        error: '本機 API 版本不一致或未啟動，請關閉 start-web 視窗後重新雙擊 start-web.bat，再重新整理頁面',
      });
    } catch (err) {
      // 不要把 ENOENT/EPERM 等 raw 錯誤丟給使用者；細節留在 server log
      console.warn('[subtitle-editor] API 處理失敗：', err);
      const known = /^(請求|缺少|資料夾|不是資料夾|播放位置|只允許|媒體|字幕)/.test(err.message || '');
      return sendJson(res, 500, {
        error: known
          ? err.message
          : '本機檔案處理失敗（可能是檔案被其他程式占用，或路徑已經變更）。' +
            '請確認資料夾還在，重新整理頁面再試；若持續發生，' +
            '請關閉 start-web 視窗後重新雙擊 start-web.bat',
      });
    }
  };

  return {
    name: 'subtitle-editor-api',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}
