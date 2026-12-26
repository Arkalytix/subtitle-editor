import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { API_VERSION_HINT, friendlyApiErrorMessage } from '../src/api-error.mjs';

describe('friendlyApiErrorMessage（API 錯誤白話化）', () => {
  it('非 JSON 回應（舊後端 HTML 404）提示重啟 start-web', () => {
    assert.equal(friendlyApiErrorMessage(404, null, false), API_VERSION_HINT);
    assert.equal(friendlyApiErrorMessage(200, null, false), API_VERSION_HINT);
  });

  it('404 未知 API 提示版本不一致', () => {
    assert.equal(
      friendlyApiErrorMessage(404, { error: '未知 API：POST /api/folder' }, true),
      API_VERSION_HINT,
    );
  });

  it('字幕檔不存在保留原訊息', () => {
    assert.equal(
      friendlyApiErrorMessage(404, { error: '字幕檔不存在', code: 'not_found' }, true),
      '字幕檔不存在',
    );
  });

  it('一般業務錯誤原樣顯示（含路徑）', () => {
    assert.equal(
      friendlyApiErrorMessage(400, { error: '資料夾不存在：D:\\錄音' }, true),
      '資料夾不存在：D:\\錄音',
    );
  });

  it('技術字眼（ENOENT/state.json/tmp）轉白話，不外漏', () => {
    const msg = friendlyApiErrorMessage(
      500,
      { error: "ENOENT: no such file or directory, rename 'C:\\x\\.local\\state.json.tmp'" },
      true,
    );
    assert.ok(!/ENOENT|state\.json|\.tmp/.test(msg));
    assert.match(msg, /start-web\.bat/);
  });

  it('沒有 error 欄位時給可行動的下一步', () => {
    assert.match(friendlyApiErrorMessage(500, {}, true), /start-web\.bat/);
  });
});
