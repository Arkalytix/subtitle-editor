import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  applyPositionPatch,
  decideResumePosition,
  sanitizePositions,
  savedPosition,
} from '../src/resume.mjs';

describe('decideResumePosition（播放位置還原判斷）', () => {
  it('中段位置還原', () => {
    assert.deepEqual(decideResumePosition(1425, 3600), { action: 'resume', seconds: 1425 });
  });

  it('位置 <= 3 秒視同沒看，清除', () => {
    assert.deepEqual(decideResumePosition(3, 3600), { action: 'clear' });
    assert.deepEqual(decideResumePosition(0.5, 3600), { action: 'clear' });
  });

  it('剩餘 <= 5 秒視同看完，清除', () => {
    assert.deepEqual(decideResumePosition(3595, 3600), { action: 'clear' });
    assert.deepEqual(decideResumePosition(3600, 3600), { action: 'clear' });
    assert.deepEqual(decideResumePosition(3700, 3600), { action: 'clear' });
  });

  it('剛好剩 6 秒仍還原', () => {
    assert.deepEqual(decideResumePosition(3594, 3600), { action: 'resume', seconds: 3594 });
  });

  it('沒有保存位置或值不合法時不動作', () => {
    assert.deepEqual(decideResumePosition(null, 3600), { action: 'none' });
    assert.deepEqual(decideResumePosition(undefined, 3600), { action: 'none' });
    assert.deepEqual(decideResumePosition(0, 3600), { action: 'none' });
    assert.deepEqual(decideResumePosition(NaN, 3600), { action: 'none' });
    assert.deepEqual(decideResumePosition('120', 3600), { action: 'none' });
  });

  it('總長未知（轉檔串流 Infinity）時保留保存位置、不清除', () => {
    assert.deepEqual(decideResumePosition(120, Infinity), { action: 'none' });
    assert.deepEqual(decideResumePosition(120, 0), { action: 'none' });
    assert.deepEqual(decideResumePosition(120, NaN), { action: 'none' });
  });
});

describe('applyPositionPatch（state positions patch）', () => {
  it('新增與更新位置，依 folder＋relPath 分開存', () => {
    let positions = applyPositionPatch({}, { folder: 'D:\\錄音', relPath: 'a.m4a', seconds: 120.5 });
    assert.deepEqual(positions, { 'D:\\錄音': { 'a.m4a': 120.5 } });
    positions = applyPositionPatch(positions, { folder: 'D:\\錄音', relPath: '子目錄/b.mp4', seconds: 30 });
    positions = applyPositionPatch(positions, { folder: 'D:\\其他', relPath: 'a.m4a', seconds: 45 });
    assert.equal(savedPosition(positions, 'D:\\錄音', 'a.m4a'), 120.5);
    assert.equal(savedPosition(positions, 'D:\\錄音', '子目錄/b.mp4'), 30);
    assert.equal(savedPosition(positions, 'D:\\其他', 'a.m4a'), 45);
    positions = applyPositionPatch(positions, { folder: 'D:\\錄音', relPath: 'a.m4a', seconds: 200 });
    assert.equal(savedPosition(positions, 'D:\\錄音', 'a.m4a'), 200);
  });

  it('seconds 為 null 或 0 時清除該曲目，空 folder 一併移除', () => {
    let positions = { F: { 'a.m4a': 120, 'b.m4a': 30 } };
    positions = applyPositionPatch(positions, { folder: 'F', relPath: 'a.m4a', seconds: null });
    assert.deepEqual(positions, { F: { 'b.m4a': 30 } });
    positions = applyPositionPatch(positions, { folder: 'F', relPath: 'b.m4a', seconds: 0 });
    assert.deepEqual(positions, {});
  });

  it('不合法 patch 回傳 null，不動原資料', () => {
    const positions = { F: { 'a.m4a': 120 } };
    assert.equal(applyPositionPatch(positions, null), null);
    assert.equal(applyPositionPatch(positions, { relPath: 'a.m4a', seconds: 10 }), null);
    assert.equal(applyPositionPatch(positions, { folder: 'F', seconds: 10 }), null);
    assert.equal(applyPositionPatch(positions, { folder: 'F', relPath: 'a.m4a', seconds: '10' }), null);
    assert.equal(applyPositionPatch(positions, { folder: 'F', relPath: 'a.m4a', seconds: -5 }), null);
    assert.equal(applyPositionPatch(positions, { folder: 'F', relPath: 'a.m4a' }), null);
    assert.deepEqual(positions, { F: { 'a.m4a': 120 } });
  });

  it('不修改傳入的原物件', () => {
    const positions = { F: { 'a.m4a': 120 } };
    applyPositionPatch(positions, { folder: 'F', relPath: 'a.m4a', seconds: 999 });
    assert.deepEqual(positions, { F: { 'a.m4a': 120 } });
  });
});

describe('sanitizePositions（讀舊 state.json 防壞資料）', () => {
  it('只留合法的 folder/relPath/秒數', () => {
    assert.deepEqual(
      sanitizePositions({
        F: { 'a.m4a': 120, 'b.m4a': 'x', 'c.m4a': -1, 'd.m4a': 0 },
        G: 'not-an-object',
        '': { 'e.m4a': 10 },
      }),
      { F: { 'a.m4a': 120 } },
    );
  });

  it('非物件輸入回傳空物件', () => {
    assert.deepEqual(sanitizePositions(null), {});
    assert.deepEqual(sanitizePositions(undefined), {});
    assert.deepEqual(sanitizePositions([1, 2]), {});
    assert.deepEqual(sanitizePositions('x'), {});
  });
});
