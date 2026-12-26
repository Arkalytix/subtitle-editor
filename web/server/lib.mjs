// 字幕編輯器本機 API 的純邏輯與檔案操作（可單元測試的部分集中在這裡）。
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const MEDIA_EXTS = ['.mp3', '.mp4', '.wav', '.m4a', '.webm', '.ogg', '.mov'];
export const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.ogg'];

export const MIME_TYPES = {
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.mov': 'video/quicktime',
  '.srt': 'text/plain; charset=utf-8',
};

export const DEFAULT_SETTINGS = { autosaveSec: 10, follow: true, backup: true, subtitleFormat: 'srt' };

/** 字幕格式與其副檔名（ASS 同時接受 .ssa，存檔寫回原副檔名）。 */
export const SUBTITLE_FORMATS = {
  srt: ['.srt'],
  vtt: ['.vtt'],
  ass: ['.ass', '.ssa'],
};
export const SUBTITLE_EXTS = Object.values(SUBTITLE_FORMATS).flat();

export function normalizeSubtitleFormat(format) {
  return Object.hasOwn(SUBTITLE_FORMATS, format) ? format : 'srt';
}

export function fileExt(name) {
  const i = String(name).lastIndexOf('.');
  return i >= 0 ? String(name).slice(i).toLowerCase() : '';
}

export function baseName(name) {
  const ext = fileExt(name);
  return ext ? String(name).slice(0, -ext.length) : String(name);
}

export function hashText(text) {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

/* ---------------- SRT 解析 / 產生 ---------------- */

const pad = (n, l = 2) => String(n).padStart(l, '0');

export function formatSrtTime(sec) {
  sec = Math.max(0, Number(sec) || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.round((sec - Math.floor(sec)) * 1000);
  // ms 可能因四捨五入變 1000，進位處理
  if (ms === 1000) return formatSrtTime(Math.floor(sec) + 1);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

export function parseSrtTime(str) {
  const m = String(str).trim().match(/(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})/);
  if (!m) return null;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) +
    Number(m[4].padEnd(3, '0')) / 1000;
}

/** 解析 srt 文字為 [{start,end,text}]，多行字幕以 \n 保留。 */
export function parseSrt(text) {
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
    const body = lines.slice(ti + 1).join('\n').replace(/\n+$/, '');
    out.push({ start, end, text: body });
  }
  return out.sort((x, y) => x.start - y.start);
}

export function buildSrt(cues) {
  return cues
    .map((c, i) => `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}`)
    .join('\n\n') + '\n';
}

/* ---------------- 路徑安全 ---------------- */

/**
 * 把前端傳來的相對路徑（以 / 分隔）解析到 folder 內。
 * 超出 folder、絕對路徑、空路徑一律回傳 null。
 */
export function resolveInside(folder, relPath) {
  if (!folder || !relPath || typeof relPath !== 'string') return null;
  if (relPath.includes('\0')) return null;
  // 拒絕絕對路徑（POSIX / 開頭、Windows C:\ 或 \\ 開頭）
  if (/^([a-zA-Z]:)?[\\/]/.test(relPath)) return null;
  const root = path.resolve(folder);
  const abs = path.resolve(root, relPath.split('/').join(path.sep));
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  if (abs === root) return null;
  return abs;
}

/* ---------------- 字幕配對 ---------------- */

/**
 * 為媒體檔找配對字幕（同目錄、依所選格式）：
 * 1. 同 basename 的字幕檔（大小寫不拘）優先；ASS 時 .ass 優先於 .ssa
 * 2. 其次 basename.*.<ext>（如 .zh.srt / .cht.vtt），依檔名排序取第一個
 * 回傳字幕的 relPath 或 null。relPath 一律以 / 分隔。
 */
export function pairSubtitleFor(mediaRelPath, subtitleRelPaths, format = 'srt') {
  const exts = SUBTITLE_FORMATS[normalizeSubtitleFormat(format)];
  const dir = path.posix.dirname(mediaRelPath);
  const mediaBase = baseName(path.posix.basename(mediaRelPath)).toLowerCase();
  const sameDir = subtitleRelPaths.filter(
    (p) => path.posix.dirname(p) === dir && exts.includes(fileExt(p)),
  );
  for (const ext of exts) {
    const exact = sameDir.find(
      (p) => fileExt(p) === ext &&
        baseName(path.posix.basename(p)).toLowerCase() === mediaBase,
    );
    if (exact) return exact;
  }
  const variants = sameDir
    .filter((p) => baseName(path.posix.basename(p)).toLowerCase().startsWith(mediaBase + '.'))
    .sort((a, b) => a.localeCompare(b));
  return variants[0] ?? null;
}

/** 相容舊呼叫：SRT 配對。 */
export function pairSrtFor(mediaRelPath, srtRelPaths) {
  return pairSubtitleFor(mediaRelPath, srtRelPaths, 'srt');
}

/* ---------------- 資料夾掃描 ---------------- */

const MAX_SCAN_ENTRIES = 20000;
const MAX_SCAN_DEPTH = 12;

/**
 * 遞迴掃描資料夾，回傳媒體清單（依 relPath 排序）：
 * [{relPath,name,ext,size,subtitle:{relPath,name,format}|null}]
 * 字幕依所選格式配對。跳過隱藏資料夾與 node_modules。
 */
export async function scanFolder(folder, format = 'srt') {
  const fmt = normalizeSubtitleFormat(format);
  const root = path.resolve(folder);
  const media = [];
  const subtitles = [];
  let seen = 0;

  async function walk(dir, relDir, depth) {
    if (depth > MAX_SCAN_DEPTH || seen > MAX_SCAN_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 無權限等狀況跳過該目錄，不讓整次掃描失敗
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (++seen > MAX_SCAN_ENTRIES) return;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        await walk(path.join(dir, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        const ext = fileExt(entry.name);
        if (MEDIA_EXTS.includes(ext)) {
          let size = 0;
          try { size = (await stat(path.join(dir, entry.name))).size; } catch { /* 忽略 */ }
          media.push({ relPath: rel, name: entry.name, ext, size });
        } else if (SUBTITLE_EXTS.includes(ext)) {
          subtitles.push(rel);
        }
      }
    }
  }

  await walk(root, '', 0);
  media.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return media.map((m) => {
    const subRel = pairSubtitleFor(m.relPath, subtitles, fmt);
    return {
      ...m,
      subtitle: subRel
        ? { relPath: subRel, name: path.posix.basename(subRel), format: fmt }
        : null,
    };
  });
}

/* ---------------- 字幕讀寫與衝突判斷 ---------------- */

/**
 * 判斷存檔是否與外部修改衝突：
 * - 檔案不存在：baseHash 為 null（前端也認為不存在）才不衝突
 * - 檔案存在：現有 hash 必須等於 baseHash
 */
export function isSaveConflict(currentHash, baseHash) {
  if (currentHash == null) return baseHash != null;
  return currentHash !== baseHash;
}

/** 記錄自己寫入的 hash，供 watch 抑制自己存檔造成的變更事件。 */
export class OwnWriteRegistry {
  #map = new Map();
  record(key, hash) { this.#map.set(key, hash); }
  isOwn(key, hash) { return hash != null && this.#map.get(key) === hash; }
}

export async function readSubtitleFile(absPath) {
  const [text, st] = await Promise.all([readFile(absPath, 'utf-8'), stat(absPath)]);
  return { text, hash: hashText(text), mtimeMs: st.mtimeMs };
}

/**
 * 存字幕檔：衝突檢查 → .bak 備份（只建一次）→ 原子寫入（tmp+rename）→ 記錄自己寫入。
 * 回傳 {ok:true,hash,mtimeMs} 或 {ok:false,conflict:true,currentHash,mtimeMs}。
 */
export async function saveSubtitleFile(absPath, text, baseHash, { backup = true, registry = null, registryKey = absPath } = {}) {
  let current = null;
  try {
    current = await readSubtitleFile(absPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (isSaveConflict(current?.hash ?? null, baseHash ?? null)) {
    return { ok: false, conflict: true, currentHash: current?.hash ?? null, mtimeMs: current?.mtimeMs ?? null };
  }
  if (backup && current) {
    const bakPath = absPath + '.bak';
    try {
      await stat(bakPath);
    } catch {
      // .bak 不存在才建立，保留最初的原始檔，不隨每次自動存檔覆蓋
      await copyFile(absPath, bakPath).catch(() => {});
    }
  }
  const dir = path.dirname(absPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.subtitle-editor-${randomUUID()}.tmp`);
  await writeFile(tmpPath, text, 'utf-8');
  await rename(tmpPath, absPath);
  const hash = hashText(text);
  registry?.record(registryKey, hash);
  const st = await stat(absPath);
  // path 回傳實際寫入的絕對路徑，前端據此顯示「存到哪裡」，存檔狀態才誠實。
  return { ok: true, hash, mtimeMs: st.mtimeMs, path: absPath };
}

/* ---------------- HTTP Range ---------------- */

/** 解析 Range header，回傳 {start,end}、null（無 Range）或 'invalid'。 */
export function parseRange(rangeHeader, size) {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

/* ---------------- 設定與環境 ---------------- */

export function validateSettings(input, current = DEFAULT_SETTINGS) {
  const out = { ...current };
  if (input && typeof input === 'object') {
    if (input.autosaveSec !== undefined) {
      const n = Number(input.autosaveSec);
      if (Number.isFinite(n)) out.autosaveSec = Math.max(0, Math.min(3600, Math.round(n)));
    }
    if (input.follow !== undefined) out.follow = Boolean(input.follow);
    if (input.backup !== undefined) out.backup = Boolean(input.backup);
    if (input.subtitleFormat !== undefined) {
      out.subtitleFormat = normalizeSubtitleFormat(input.subtitleFormat);
    }
  }
  return out;
}

/**
 * 回傳移除 .venv 路徑後的 env 副本。
 * ffmpeg 一律用系統 PATH 版，絕不使用 venv 內的執行檔。
 */
export function envWithoutVenv(env = process.env) {
  const out = { ...env };
  const pathKey = Object.keys(out).find((k) => k.toLowerCase() === 'path') || 'PATH';
  if (out[pathKey]) {
    out[pathKey] = out[pathKey]
      .split(path.delimiter)
      .filter((dir) => !/(^|[\\/])\.venv([\\/]|$)/.test(dir))
      .join(path.delimiter);
  }
  delete out.VIRTUAL_ENV;
  return out;
}

/* ---------------- VTT 解析 / 產生 ---------------- */

export function formatVttTime(sec) {
  return formatSrtTime(sec).replace(',', '.');
}

/** VTT 時間：HH:MM:SS.mmm 或 MM:SS.mmm。 */
export function parseVttTime(str) {
  return parseSrtTime(String(str).replace('.', ','));
}

/**
 * 解析 WebVTT：cue 識別行與 cue settings 保留在 cue.id / cue.settings。
 * NOTE / STYLE / REGION 區塊不保留（產生時輸出標準 WEBVTT）。
 */
export function parseVtt(text) {
  const out = [];
  const normalized = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n\n+/);
  for (const block of blocks) {
    const lines = block.split('\n');
    if (!lines.length) continue;
    if (/^WEBVTT/.test(lines[0])) continue;
    if (/^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const id = ti > 0 ? lines.slice(0, ti).join('\n') : null;
    const timing = lines[ti];
    const arrow = timing.indexOf('-->');
    const start = parseVttTime(timing.slice(0, arrow));
    const rest = timing.slice(arrow + 3).trim().split(/\s+/);
    const end = parseVttTime(rest[0]);
    if (start == null || end == null) continue;
    const settings = rest.slice(1).join(' ') || null;
    const body = lines.slice(ti + 1).join('\n').replace(/\n+$/, '');
    out.push({ start, end, text: body, id, settings });
  }
  return out.sort((x, y) => x.start - y.start);
}

export function buildVtt(cues) {
  const parts = cues.map((c) => {
    const lines = [];
    if (c.id) lines.push(c.id);
    lines.push(
      `${formatVttTime(c.start)} --> ${formatVttTime(c.end)}` +
      (c.settings ? ` ${c.settings}` : ''),
    );
    lines.push(c.text);
    return lines.join('\n');
  });
  return 'WEBVTT\n\n' + parts.join('\n\n') + '\n';
}

/* ---------------- ASS 解析 / 產生 ---------------- */

/** ASS 時間 H:MM:SS.cc（厘秒）。 */
export function formatAssTime(sec) {
  sec = Math.max(0, Number(sec) || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.round((sec - Math.floor(sec)) * 100);
  if (cs === 100) return formatAssTime(Math.floor(sec) + 1);
  return `${h}:${pad(m)}:${pad(s)}.${pad(cs)}`;
}

export function parseAssTime(str) {
  const m = String(str).trim().match(/(\d+):(\d{1,2}):(\d{1,2})\.(\d{1,2})/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) +
    Number(m[4].padEnd(2, '0')) / 100;
}

const ASS_DEFAULT_FIELDS = [
  'Layer', 'Start', 'End', 'Style', 'Name',
  'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text',
];
const ASS_DEFAULT_VALUES = {
  Layer: '0', Style: 'Default', Name: '',
  MarginL: '0', MarginR: '0', MarginV: '0', Effect: '',
};

/** 依 Format 欄位順序切 Dialogue 行（Text 欄位可含逗號，最後切）。 */
function splitAssDialogue(line, fields) {
  const body = line.replace(/^Dialogue:\s?/i, '');
  const values = [];
  let rest = body;
  for (let i = 0; i < fields.length - 1; i++) {
    const comma = rest.indexOf(',');
    if (comma < 0) { values.push(rest); rest = ''; }
    else { values.push(rest.slice(0, comma)); rest = rest.slice(comma + 1); }
  }
  values.push(rest);
  const map = {};
  fields.forEach((f, i) => { map[f] = values[i] ?? ''; });
  return map;
}

function assTextToPlain(text) {
  // \N 為強制換行、\n 為軟換行；覆寫標籤 {\...} 原樣保留在文字裡
  return String(text).replace(/\\N/g, '\n').replace(/\\n/g, '\n');
}
function plainToAssText(text) {
  return String(text).replace(/\n/g, '\\N');
}

/**
 * 解析 ASS：只取 [Events] 的 Dialogue 行為 cues，
 * 其餘欄位（Style/Name/Margin 等）存在 cue.fields 供產生時還原。
 */
export function parseAss(text) {
  const lines = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  let inEvents = false;
  let fields = ASS_DEFAULT_FIELDS;
  const cues = [];
  for (const line of lines) {
    const section = line.trim().match(/^\[(.+)\]$/);
    if (section) {
      inEvents = section[1].trim().toLowerCase() === 'events';
      continue;
    }
    if (!inEvents) continue;
    if (/^Format:/i.test(line)) {
      fields = line.replace(/^Format:\s?/i, '').split(',').map((f) => f.trim());
      continue;
    }
    if (/^Dialogue:/i.test(line)) {
      const map = splitAssDialogue(line, fields);
      const start = parseAssTime(map.Start);
      const end = parseAssTime(map.End);
      if (start == null || end == null) continue;
      cues.push({
        start,
        end,
        text: assTextToPlain(map.Text ?? ''),
        fields: map,
        formatFields: fields,
      });
    }
  }
  return cues.sort((x, y) => x.start - y.start);
}

function buildAssDialogue(cue) {
  const fields = cue.formatFields || ASS_DEFAULT_FIELDS;
  const values = fields.map((f) => {
    if (f === 'Start') return formatAssTime(cue.start);
    if (f === 'End') return formatAssTime(cue.end);
    if (f === 'Text') return plainToAssText(cue.text);
    return cue.fields?.[f] ?? ASS_DEFAULT_VALUES[f] ?? '';
  });
  return 'Dialogue: ' + values.join(',');
}

/**
 * 產生 ASS：有原文時逐行重建——只替換 Dialogue 行，
 * 其他段落、Style、Comment 行原樣保留；無原文時產生最小範本。
 */
export function buildAss(cues, originalText = null) {
  if (!originalText) {
    const head = [
      '[Script Info]',
      'Title: Subtitle Editor',
      'ScriptType: v4.00+',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Default,Arial,20,&H00FFFFFF,&H0000FFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1',
      '',
      '[Events]',
      'Format: ' + ASS_DEFAULT_FIELDS.join(', '),
    ];
    return head.concat(cues.map(buildAssDialogue)).join('\n') + '\n';
  }
  const lines = String(originalText).replace(/\r\n?/g, '\n').split('\n');
  let inEvents = false;
  let idx = 0;
  const out = lines.map((line) => {
    const section = line.trim().match(/^\[(.+)\]$/);
    if (section) {
      inEvents = section[1].trim().toLowerCase() === 'events';
      return line;
    }
    if (inEvents && /^Dialogue:/i.test(line) && idx < cues.length) {
      return buildAssDialogue(cues[idx++]);
    }
    return line;
  });
  // cues 比原文 Dialogue 行多時（編輯器目前不會新增句，保險處理）
  while (idx < cues.length) out.push(buildAssDialogue(cues[idx++]));
  return out.join('\n').replace(/\n*$/, '\n');
}

/* ---------------- 格式分派 ---------------- */

export function parseSubtitle(text, format) {
  switch (normalizeSubtitleFormat(format)) {
    case 'vtt': return parseVtt(text);
    case 'ass': return parseAss(text);
    default: return parseSrt(text);
  }
}

export function buildSubtitle(cues, format, originalText = null) {
  switch (normalizeSubtitleFormat(format)) {
    case 'vtt': return buildVtt(cues);
    case 'ass': return buildAss(cues, originalText);
    default: return buildSrt(cues);
  }
}
