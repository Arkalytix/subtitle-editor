// 拖放檔案配對的純邏輯（前端與測試共用，不依賴 DOM）。
// 瀏覽器拖放只給被拖的檔案；拖整個資料夾時用 webkitGetAsEntry 遞迴讀取，
// 每個 File 會帶 _relPath（相對路徑，/ 分隔），配對必須同目錄才算。

export function droppedRelPath(file) {
  const raw = file._relPath || file.webkitRelativePath || file.name || '';
  return String(raw).replace(/^\/+/, '');
}

function extOf(name) {
  const i = String(name).lastIndexOf('.');
  return i >= 0 ? String(name).slice(i).toLowerCase() : '';
}

function baseOf(name) {
  const ext = extOf(name);
  return ext ? String(name).slice(0, -ext.length) : String(name);
}

function dirOf(relPath) {
  const i = relPath.lastIndexOf('/');
  return i >= 0 ? relPath.slice(0, i) : '';
}

function nameOf(relPath) {
  const i = relPath.lastIndexOf('/');
  return i >= 0 ? relPath.slice(i + 1) : relPath;
}

/**
 * 把拖入的檔案依格式配對：媒體同目錄同 basename 字幕優先
 * （副檔名依 subtitleExts 順序，如 ASS 的 .ass 先於 .ssa），
 * 其次語言後綴 basename.*.<ext> 依路徑排序取第一個。
 * 回傳 [{file, relPath, subtitleFile, subtitleRelPath}]，依 relPath 排序。
 */
export function pairDroppedFiles(files, { mediaExts, subtitleExts }) {
  const metas = files.map((file) => ({ file, relPath: droppedRelPath(file) }));
  const subtitles = metas.filter((m) => subtitleExts.includes(extOf(m.relPath)));
  const media = metas
    .filter((m) => mediaExts.includes(extOf(m.relPath)))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  return media.map((m) => {
    const dir = dirOf(m.relPath);
    const mediaBase = baseOf(nameOf(m.relPath)).toLowerCase();
    const sameDir = subtitles.filter((s) => dirOf(s.relPath) === dir);
    let sub = null;
    for (const ext of subtitleExts) {
      sub = sameDir.find(
        (s) => extOf(s.relPath) === ext &&
          baseOf(nameOf(s.relPath)).toLowerCase() === mediaBase,
      );
      if (sub) break;
    }
    if (!sub) {
      sub = sameDir
        .filter((s) => baseOf(nameOf(s.relPath)).toLowerCase().startsWith(mediaBase + '.'))
        .sort((a, b) => a.relPath.localeCompare(b.relPath))[0] ?? null;
    }
    return {
      file: m.file,
      relPath: m.relPath,
      subtitleFile: sub?.file ?? null,
      subtitleRelPath: sub?.relPath ?? null,
    };
  });
}

/** 在已載入的資料夾清單裡找同檔名曲目（拖入單檔對應回資料夾模式用）。 */
export function findTrackIndexByFileName(tracks, fileName) {
  const target = String(fileName).toLowerCase();
  return tracks.findIndex((t) => String(t.name).toLowerCase() === target);
}

/** 曲目是否已配對到字幕（後端掃描格式 subtitle{relPath,name}，前端清單格式 subtitleRelPath/subtitleName）。 */
export function trackHasSubtitle(track) {
  return Boolean(track?.subtitle?.relPath || track?.subtitleRelPath || track?.subtitleName);
}

/**
 * 「認領」資料夾模式的配對判斷：拖放模式的媒體檔名，在候選資料夾掃描清單裡
 * 找同名曲目。requireSubtitle=true（存檔認領）時還必須已配對到目前格式字幕，
 * 否則寫回沒有目標檔。回傳 {index, track, mediaName} 或 null。
 */
export function findClaimCandidate(tracks, mediaNames, { requireSubtitle = false } = {}) {
  for (const mediaName of mediaNames ?? []) {
    const index = findTrackIndexByFileName(tracks ?? [], mediaName);
    if (index < 0) continue;
    const track = tracks[index];
    if (requireSubtitle && !trackHasSubtitle(track)) continue;
    return { index, track, mediaName };
  }
  return null;
}

/**
 * 認領要試掃描的候選資料夾：路徑輸入框的值優先，其次上次載入的資料夾。
 * 去掉貼上路徑常見的引號、去空白、去重（大小寫不拘，Windows 路徑）。
 */
export function claimFolderCandidates(inputValue, lastFolder) {
  const seen = new Set();
  const out = [];
  for (const raw of [inputValue, lastFolder]) {
    const value = String(raw ?? '').trim().replace(/^"+|"+$/g, '').trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}
