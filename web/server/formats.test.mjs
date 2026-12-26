import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  buildAss,
  buildSubtitle,
  buildVtt,
  pairSubtitleFor,
  parseAss,
  parseSubtitle,
  parseVtt,
  scanFolder,
} from './lib.mjs';

describe('VTT 解析/產生', () => {
  const text = [
    'WEBVTT - 標題',
    '',
    'cue-1',
    '00:00:01.000 --> 00:00:04.500 line:90% align:center',
    '第一句',
    '第二行',
    '',
    '00:05.250 --> 00:08.000',
    'MM:SS 格式也要能讀',
    '',
  ].join('\n');

  test('cue 識別行、settings、多行保留', () => {
    const cues = parseVtt(text);
    assert.equal(cues.length, 2);
    assert.equal(cues[0].id, 'cue-1');
    assert.equal(cues[0].settings, 'line:90% align:center');
    assert.equal(cues[0].text, '第一句\n第二行');
    assert.equal(cues[1].start, 5.25);
    assert.equal(cues[1].id, null);
  });

  test('roundtrip 輸出標準 WEBVTT', () => {
    const out = buildVtt(parseVtt(text));
    assert.ok(out.startsWith('WEBVTT\n\n'));
    assert.ok(out.includes('cue-1\n00:00:01.000 --> 00:00:04.500 line:90% align:center'));
    assert.ok(out.includes('00:00:05.250 --> 00:00:08.000'));
    assert.deepEqual(parseVtt(out), parseVtt(text));
  });

  test('NOTE/STYLE 區塊跳過不誤判', () => {
    const cues = parseVtt('WEBVTT\n\nNOTE 這是註解\n跨行\n\nSTYLE\n::cue { color: lime }\n\n00:00:01.000 --> 00:00:02.000\n哈囉\n');
    assert.equal(cues.length, 1);
    assert.equal(cues[0].text, '哈囉');
  });
});

describe('ASS 解析/產生', () => {
  const ass = [
    '[Script Info]',
    'Title: 測試',
    'ScriptType: v4.00+',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour',
    'Style: Default,Arial,20,&H00FFFFFF',
    'Style: Title,Arial,36,&H0000FFFF',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,這是註解不要動',
    'Dialogue: 0,0:00:01.00,0:00:04.50,Default,小明,10,10,20,,{\\b1}第一句\\N第二行,含逗號',
    'Dialogue: 1,0:01:02.25,0:01:05.00,Title,,0,0,0,,標題句',
    '',
  ].join('\n');

  test('只取 Dialogue，時間厘秒、\\N 換行、標籤保留', () => {
    const cues = parseAss(ass);
    assert.equal(cues.length, 2);
    assert.equal(cues[0].start, 1);
    assert.equal(cues[0].end, 4.5);
    assert.equal(cues[0].text, '{\\b1}第一句\n第二行,含逗號');
    assert.equal(cues[0].fields.Style, 'Default');
    assert.equal(cues[0].fields.Name, '小明');
    assert.equal(cues[0].fields.MarginV, '20');
    assert.equal(cues[1].start, 62.25);
  });

  test('roundtrip：非 Dialogue 內容與其他欄位原樣保留', () => {
    const cues = parseAss(ass);
    cues[0].text = '{\\b1}改過的第一句\n第二行,含逗號';
    const out = buildAss(cues, ass);
    assert.ok(out.includes('[V4+ Styles]'));
    assert.ok(out.includes('Style: Title,Arial,36,&H0000FFFF'));
    assert.ok(out.includes('Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,這是註解不要動'));
    assert.ok(out.includes(
      'Dialogue: 0,0:00:01.00,0:00:04.50,Default,小明,10,10,20,,{\\b1}改過的第一句\\N第二行,含逗號',
    ));
    assert.ok(out.includes('Dialogue: 1,0:01:02.25,0:01:05.00,Title,,0,0,0,,標題句'));
  });

  test('無原文時產生最小範本且可再解析', () => {
    const out = buildAss([{ start: 1, end: 2.5, text: '哈囉\n世界' }]);
    const cues = parseAss(out);
    assert.equal(cues.length, 1);
    assert.equal(cues[0].text, '哈囉\n世界');
    assert.equal(cues[0].end, 2.5);
  });
});

describe('依格式配對', () => {
  const subs = ['a.srt', 'a.vtt', 'a.ass', 'a.ssa', 'b.zh.vtt', 'c.cht.ass'];
  test('各格式配到自己的副檔名', () => {
    assert.equal(pairSubtitleFor('a.mp4', subs, 'srt'), 'a.srt');
    assert.equal(pairSubtitleFor('a.mp4', subs, 'vtt'), 'a.vtt');
    assert.equal(pairSubtitleFor('a.mp4', subs, 'ass'), 'a.ass'); // .ass 優先於 .ssa
  });
  test('ASS 只有 .ssa 時也配得到', () => {
    assert.equal(pairSubtitleFor('a.mp4', ['a.ssa'], 'ass'), 'a.ssa');
  });
  test('語言後綴適用各格式', () => {
    assert.equal(pairSubtitleFor('b.mp3', subs, 'vtt'), 'b.zh.vtt');
    assert.equal(pairSubtitleFor('c.m4a', subs, 'ass'), 'c.cht.ass');
    assert.equal(pairSubtitleFor('b.mp3', subs, 'srt'), null);
  });
});

describe('格式分派', () => {
  test('parseSubtitle/buildSubtitle 依格式', () => {
    const vtt = buildSubtitle([{ start: 1, end: 2, text: '哈囉' }], 'vtt');
    assert.ok(vtt.startsWith('WEBVTT'));
    assert.equal(parseSubtitle(vtt, 'vtt')[0].text, '哈囉');
    const srt = buildSubtitle([{ start: 1, end: 2, text: '哈囉' }], 'srt');
    assert.ok(srt.includes('00:00:01,000 --> 00:00:02,000'));
    assert.equal(parseSubtitle(srt, 'unknown-format')[0].text, '哈囉'); // 未知格式退回 srt
  });
});

describe('掃描依格式配對（真實檔案）', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'subtitle-editor-fmt-'));
    await writeFile(path.join(dir, 'talk.m4a'), 'x');
    await writeFile(path.join(dir, 'talk.srt'), 'x');
    await writeFile(path.join(dir, 'talk.vtt'), 'x');
    await writeFile(path.join(dir, 'talk.ssa'), 'x');
    await writeFile(path.join(dir, 'only-vtt.mp3'), 'x');
    await writeFile(path.join(dir, 'only-vtt.zh.vtt'), 'x');
  });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  test('切換格式得到不同配對結果', async () => {
    const srt = await scanFolder(dir, 'srt');
    assert.equal(srt.find((t) => t.name === 'talk.m4a').subtitle.name, 'talk.srt');
    assert.equal(srt.find((t) => t.name === 'only-vtt.mp3').subtitle, null);

    const vtt = await scanFolder(dir, 'vtt');
    assert.equal(vtt.find((t) => t.name === 'talk.m4a').subtitle.name, 'talk.vtt');
    assert.equal(vtt.find((t) => t.name === 'only-vtt.mp3').subtitle.name, 'only-vtt.zh.vtt');

    const ass = await scanFolder(dir, 'ass');
    assert.equal(ass.find((t) => t.name === 'talk.m4a').subtitle.name, 'talk.ssa');
    assert.equal(ass.find((t) => t.name === 'talk.m4a').subtitle.format, 'ass');
  });
});
