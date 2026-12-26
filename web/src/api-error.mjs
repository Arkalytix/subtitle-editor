// 本機 API 錯誤白話化：不要把 JSON/HTTP/ENOENT 等技術字眼丟給使用者。
// 常見情境是 pull 了新版前端但沒重啟 start-web，舊後端沒有新端點，
// 回的是 HTML 404 或未知 API；這種要直接告訴使用者重啟步驟。

export const API_VERSION_HINT =
  '本機 API 版本不一致或未啟動，請關閉 start-web 視窗後重新雙擊 start-web.bat，再重新整理頁面';

const TECHNICAL_PATTERN =
  /ENOENT|EPERM|EACCES|EBUSY|ENOTDIR|EISDIR|SyntaxError|Unexpected token|JSON|state\.json|\.tmp\b|未知 API/i;

/**
 * 把 API 錯誤轉成白話訊息。
 * status: HTTP 狀態碼；data: 解析後的 JSON（非 JSON 回應傳 null）；
 * isJson: 回應是否為 JSON。
 */
export function friendlyApiErrorMessage(status, data, isJson) {
  if (!isJson || status === 404) {
    // 字幕檔不存在是正常業務錯誤（後端帶 code），保留原訊息
    if (data?.code === 'not_found' && data?.error) return data.error;
    return API_VERSION_HINT;
  }
  const raw = typeof data?.error === 'string' ? data.error : '';
  if (raw && !TECHNICAL_PATTERN.test(raw)) return raw;
  if (raw) {
    return '本機檔案處理失敗（可能是檔案被其他程式占用，或路徑已經變更）。' +
      '請確認資料夾還在，重新整理頁面再試；若持續發生，' +
      '請關閉 start-web 視窗後重新雙擊 start-web.bat';
  }
  return `本機 API 處理失敗（HTTP ${status}）。若持續發生，` +
    '請關閉 start-web 視窗後重新雙擊 start-web.bat，再重新整理頁面';
}
