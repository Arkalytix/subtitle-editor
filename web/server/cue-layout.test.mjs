import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { estimateTextareaRows, findActiveCueIndex } from '../src/cue-layout.mjs';

describe('estimateTextareaRows（textarea 高度估算）', () => {
  it('短句一行、空字串一行', () => {
    assert.equal(estimateTextareaRows(''), 1);
    assert.equal(estimateTextareaRows('你好世界'), 1);
    assert.equal(estimateTextareaRows('Hello world'), 1);
  });

  it('長中文句保守估算多行，不截斷', () => {
    // 42 個全形字 = 84 單位 / 42 = 2 行
    assert.equal(estimateTextareaRows('字'.repeat(42)), 2);
    // 21 個全形字 = 42 單位，剛好一行
    assert.equal(estimateTextareaRows('字'.repeat(21)), 1);
    assert.equal(estimateTextareaRows('字'.repeat(22)), 2);
  });

  it('含換行逐行計算', () => {
    assert.equal(estimateTextareaRows('第一行\n第二行'), 2);
    assert.equal(estimateTextareaRows('a\n\nb'), 3);
  });

  it('中英混排以寬度單位計算', () => {
    // 10 全形(20) + 22 半形(22) = 42 單位，一行
    assert.equal(estimateTextareaRows('字'.repeat(10) + 'a'.repeat(22)), 1);
    assert.equal(estimateTextareaRows('字'.repeat(10) + 'a'.repeat(23)), 2);
  });
});

describe('findActiveCueIndex（二分搜尋目前句）', () => {
  const cues = [
    { start: 0, end: 4 },
    { start: 4, end: 8.5 },
    { start: 10, end: 13 },
    { start: 13, end: 18 },
  ];

  it('命中、邊界與空檔', () => {
    assert.equal(findActiveCueIndex(cues, 0), 0);
    assert.equal(findActiveCueIndex(cues, 3.99), 0);
    assert.equal(findActiveCueIndex(cues, 4), 1);
    assert.equal(findActiveCueIndex(cues, 9), -1); // 空檔
    assert.equal(findActiveCueIndex(cues, 17.9), 3);
    assert.equal(findActiveCueIndex(cues, 18), -1);
    assert.equal(findActiveCueIndex([], 5), -1);
  });

  it('重疊字幕回傳最早涵蓋的一句（與線性搜尋一致）', () => {
    const overlap = [
      { start: 0, end: 10 },
      { start: 2, end: 3 },
      { start: 4, end: 5 },
    ];
    assert.equal(findActiveCueIndex(overlap, 2.5), 0);
    assert.equal(findActiveCueIndex(overlap, 4.5), 0);
    assert.equal(findActiveCueIndex(overlap, 6), 0);
  });

  it('5000 句結果與線性搜尋一致', () => {
    const many = Array.from({ length: 5000 }, (_, i) => ({
      start: i * 3,
      end: i * 3 + 2.5,
    }));
    for (const t of [0, 1.2, 2.7, 5999.9, 6000, 12345.6, 14999, 15000]) {
      const expected = many.findIndex((c) => t >= c.start && t < c.end);
      assert.equal(findActiveCueIndex(many, t), expected, `t=${t}`);
    }
  });
});
