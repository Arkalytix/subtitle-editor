// 字幕面板效能相關純函式：textarea 高度估算與目前句二分搜尋。
// 大字幕檔（數千句）渲染時不能逐列讀 scrollHeight 量高度，
// 那會觸發數千次強制同步 layout，是載入/還原定位卡頓的主因；
// 改用文字寬度估算 rows，focus/input 時才對該列精確 autoGrow。

/** 字元顯示寬度單位：全形（CJK 等）算 2，其餘算 1。 */
function charWidthUnits(ch) {
  const code = ch.codePointAt(0);
  const wide =
    (code >= 0x1100 && code <= 0x115f) || // Hangul Jamo
    (code >= 0x2e80 && code <= 0xa4cf) || // CJK 部首/漢字/假名/諺文音節前段
    (code >= 0xac00 && code <= 0xd7a3) || // Hangul 音節
    (code >= 0xf900 && code <= 0xfaff) || // CJK 相容漢字
    (code >= 0xfe30 && code <= 0xfe4f) || // CJK 相容形式
    (code >= 0xff00 && code <= 0xff60) || // 全形 ASCII/標點
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd); // CJK 擴展區
  return wide ? 2 : 1;
}

/**
 * 估算 textarea 需要的 rows。面板寬約 440px、字級 15px，
 * 文字區實際約可容 44 個半形單位；用 42 略保守估算（寧可高一點，
 * 長句完整顯示、不截斷），focus 時再精確量測修正。
 */
export function estimateTextareaRows(text, unitsPerLine = 42) {
  if (!text) return 1;
  let rows = 0;
  for (const line of String(text).split('\n')) {
    let units = 0;
    for (const ch of line) units += charWidthUnits(ch);
    rows += Math.max(1, Math.ceil(units / unitsPerLine));
  }
  return Math.max(1, rows);
}

/*
 * 目前句二分搜尋索引：prefixMaxEnd[i] = 前 i+1 句的最大 end。
 * 用它二分找「最早可能涵蓋 t 的句」，再小範圍往後掃，
 * 重疊字幕也與舊版線性 findIndex 結果一致；一般字幕只查一兩列。
 * 索引以 cues 陣列身分快取；就地改了起訖時間要呼叫 invalidateCueIndex。
 */
const cueIndexCache = new WeakMap();
export function invalidateCueIndex(cues) {
  cueIndexCache.delete(cues);
}
function prefixMaxEnd(cues) {
  let pref = cueIndexCache.get(cues);
  if (!pref) {
    pref = new Float64Array(cues.length);
    let max = -Infinity;
    for (let i = 0; i < cues.length; i++) {
      if (cues[i].end > max) max = cues[i].end;
      pref[i] = max;
    }
    cueIndexCache.set(cues, pref);
  }
  return pref;
}

/** 二分搜尋目前播放句（cues 依 start 排序），回傳 start <= t < end 的句索引。 */
export function findActiveCueIndex(cues, t) {
  if (!cues.length) return -1;
  // 最右邊 start <= t 的句
  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return -1;
  // 最左邊 prefixMaxEnd > t 的句（更早的句 end 全部 <= t，不可能涵蓋）
  const pref = prefixMaxEnd(cues);
  lo = 0;
  hi = candidate;
  let first = candidate + 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pref[mid] > t) {
      first = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  for (let i = first; i <= candidate; i++) {
    if (t >= cues[i].start && t < cues[i].end) return i;
  }
  return -1;
}
