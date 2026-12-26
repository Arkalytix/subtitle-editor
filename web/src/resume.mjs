// 播放位置還原的純邏輯（前端與本機 API 共用，可單元測試）。
//
// positions 結構：{ [folder 絕對路徑]: { [relPath]: 秒數 } }
// 只保存資料夾模式的曲目；拖放模式沒有穩定路徑，不保存。

/** 保存位置上限，避免 state.json 無限長大（超過時丟最舊的）。 */
export const MAX_SAVED_POSITIONS = 500;

/** 位置太靠近開頭（<= 3 秒）視同沒看，不還原。 */
export const RESUME_MIN_SECONDS = 3;
/** 剩餘時間太短（<= 5 秒）視同已看完，不還原並清除。 */
export const RESUME_TAIL_SECONDS = 5;

function isValidSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function roundSeconds(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * 清洗從 state.json 讀到的 positions：只留合法的
 * {folder: {relPath: 秒數}}，壞資料一律丟掉，不讓還原鏈路被舊檔弄壞。
 */
export function sanitizePositions(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [folder, tracks] of Object.entries(input)) {
    if (!folder || !tracks || typeof tracks !== 'object' || Array.isArray(tracks)) continue;
    const cleanTracks = {};
    for (const [relPath, seconds] of Object.entries(tracks)) {
      if (!relPath || !isValidSeconds(seconds) || seconds <= 0) continue;
      cleanTracks[relPath] = roundSeconds(seconds);
    }
    if (Object.keys(cleanTracks).length) out[folder] = cleanTracks;
  }
  return prunePositions(out);
}

/** 總筆數超過上限時，從最舊的（插入順序最前）開始丟。 */
export function prunePositions(positions, max = MAX_SAVED_POSITIONS) {
  const entries = [];
  for (const [folder, tracks] of Object.entries(positions)) {
    for (const relPath of Object.keys(tracks)) entries.push([folder, relPath]);
  }
  let excess = entries.length - max;
  if (excess <= 0) return positions;
  const out = {};
  for (const [folder, tracks] of Object.entries(positions)) out[folder] = { ...tracks };
  for (const [folder, relPath] of entries) {
    if (excess <= 0) break;
    delete out[folder][relPath];
    if (!Object.keys(out[folder]).length) delete out[folder];
    excess -= 1;
  }
  return out;
}

/**
 * 套用一筆位置 patch：{folder, relPath, seconds}
 * - seconds 為 null 或 <= 0：清除該曲目位置（播完/接近結尾時用）
 * - seconds 為正數：保存（更新既有鍵會移到最新，避免被上限 pruning 誤丟）
 * 回傳新的 positions 物件；patch 不合法時回傳 null。
 */
export function applyPositionPatch(positions, patch) {
  if (!patch || typeof patch !== 'object') return null;
  const { folder, relPath, seconds } = patch;
  if (!folder || typeof folder !== 'string') return null;
  if (!relPath || typeof relPath !== 'string') return null;
  if (seconds !== null && !isValidSeconds(seconds)) return null;

  const next = {};
  for (const [f, tracks] of Object.entries(sanitizePositions(positions))) {
    next[f] = { ...tracks };
  }
  if (next[folder]) {
    delete next[folder][relPath];
    if (!Object.keys(next[folder]).length) delete next[folder];
  }
  if (seconds !== null && seconds > 0) {
    if (!next[folder]) next[folder] = {};
    next[folder][relPath] = roundSeconds(seconds);
  }
  return prunePositions(next);
}

/** 查某曲目的保存位置，沒有回傳 null。 */
export function savedPosition(positions, folder, relPath) {
  const seconds = positions?.[folder]?.[relPath];
  return isValidSeconds(seconds) && seconds > 0 ? seconds : null;
}

/**
 * 決定載入曲目後要不要還原位置：
 * - {action:'resume', seconds}：seek 到保存位置
 * - {action:'clear'}：位置太靠開頭或太接近結尾，清除保存、從頭開始
 * - {action:'none'}：沒有保存位置，或總長未知（轉檔串流）無法判斷，先保留
 */
export function decideResumePosition(savedSeconds, durationSeconds) {
  if (!isValidSeconds(savedSeconds) || savedSeconds <= 0) return { action: 'none' };
  if (savedSeconds <= RESUME_MIN_SECONDS) return { action: 'clear' };
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return { action: 'none' };
  if (durationSeconds - savedSeconds <= RESUME_TAIL_SECONDS) return { action: 'clear' };
  return { action: 'resume', seconds: savedSeconds };
}
