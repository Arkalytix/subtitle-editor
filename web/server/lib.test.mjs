import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  OwnWriteRegistry,
  buildAss,
  buildSrt,
  buildSubtitle,
  buildVtt,
  envWithoutVenv,
  formatSrtTime,
  hashText,
  isSaveConflict,
  pairSrtFor,
  pairSubtitleFor,
  parseAss,
  parseRange,
  parseSrt,
  parseSrtTime,
  parseSubtitle,
  parseVtt,
  resolveInside,
  saveSubtitleFile,
  scanFolder,
  validateSettings,
} from './lib.mjs';

describe('srt 解析/產生', () => {
  test('roundtrip 含多行字幕', () => {
    const text = '1\n00:00:01,000 --> 00:00:04,500\n第一句\n第二行\n\n2\n00:01:02,250 --> 00:01:05,000\n下一句\n';
    const cues = parseSrt(text);
    assert.equal(cues.length, 2);
    assert.equal(cues[0].text, '第一句\n第二行');
    assert.equal(cues[0].start, 1);
    assert.equal(cues[0].end, 4.5);
    assert.equal(buildSrt(cues), text);
  });

  test('CRLF、BOM、無序號、點號毫秒都能解析', () => {
    const cues = parseSrt('﻿00:00:01.000 --> 00:00:02.000\r\n哈囉\r\n');
    assert.equal(cues.length, 1);
    assert.equal(cues[0].text, '哈囉');
  });

  test('時間格式互轉', () => {
    assert.equal(formatSrtTime(3723.456), '01:02:03,456');
    assert.equal(parseSrtTime('01:02:03,456'), 3723.456);
    assert.equal(parseSrtTime('02:03,5'), 123.5);
    assert.equal(parseSrtTime('亂寫'), null);
  });
});

describe('srt 配對規則', () => {
  test('同名優先於 .zh.srt', () => {
    const srts = ['a.zh.srt', 'a.srt', 'b.srt'];
    assert.equal(pairSrtFor('a.mp3', srts), 'a.srt');
  });

  test('沒有同名時取 basename.*.srt 排序第一個', () => {
    const srts = ['a.zh.srt', 'a.cht.srt', 'a.en.srt'];
    assert.equal(pairSrtFor('a.m4a', srts), 'a.cht.srt');
  });

  test('副檔名與 basename 大小寫不拘', () => {
    assert.equal(pairSrtFor('Talk.MP4', ['talk.SRT']), 'talk.SRT');
  });

  test('只配同目錄，不跨資料夾', () => {
    assert.equal(pairSrtFor('sub/a.mp3', ['a.srt']), null);
    assert.equal(pairSrtFor('sub/a.mp3', ['sub/a.zh.srt']), 'sub/a.zh.srt');
  });

  test('前綴相同但非同一檔不誤配', () => {
    assert.equal(pairSrtFor('a.mp3', ['abc.srt']), null);
  });
});

describe('路徑穿越防護', () => {
  const folder = path.resolve('/tmp/media');
  test('正常相對路徑', () => {
    assert.equal(resolveInside(folder, 'sub/a.mp3'), path.join(folder, 'sub', 'a.mp3'));
  });
  test('.. 跳出被拒', () => {
    assert.equal(resolveInside(folder, '../secret.srt'), null);
    assert.equal(resolveInside(folder, 'sub/../../secret.srt'), null);
  });
  test('絕對路徑被拒', () => {
    assert.equal(resolveInside(folder, '/etc/passwd'), null);
    assert.equal(resolveInside(folder, 'C:\\Windows\\x.srt'), null);
    assert.equal(resolveInside(folder, '\\\\server\\share\\x.srt'), null);
  });
  test('空值被拒', () => {
    assert.equal(resolveInside(folder, ''), null);
    assert.equal(resolveInside(null, 'a.mp3'), null);
  });
});

describe('存檔衝突判斷', () => {
  test('hash 相同不衝突、不同衝突', () => {
    assert.equal(isSaveConflict('abc', 'abc'), false);
    assert.equal(isSaveConflict('abc', 'xyz'), true);
  });
  test('檔案不存在時 baseHash 必須為 null', () => {
    assert.equal(isSaveConflict(null, null), false);
    assert.equal(isSaveConflict(null, 'abc'), true);
  });
  test('檔案新出現但前端以為不存在 → 衝突', () => {
    assert.equal(isSaveConflict('abc', null), true);
  });
});

describe('自己寫入抑制', () => {
  test('記錄過的 hash 判定為自己寫入', () => {
    const reg = new OwnWriteRegistry();
    reg.record('/x/a.srt', 'hash1');
    assert.equal(reg.isOwn('/x/a.srt', 'hash1'), true);
    assert.equal(reg.isOwn('/x/a.srt', 'hash2'), false);
    assert.equal(reg.isOwn('/x/b.srt', 'hash1'), false);
  });
});

describe('Range 解析', () => {
  test('一般與開放結尾', () => {
    assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
    assert.deepEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 });
    assert.deepEqual(parseRange('bytes=0-9999', 1000), { start: 0, end: 999 });
  });
  test('suffix range', () => {
    assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  });
  test('不合法', () => {
    assert.equal(parseRange('bytes=1000-', 1000), 'invalid');
    assert.equal(parseRange('bytes=abc', 1000), 'invalid');
    assert.equal(parseRange(null, 1000), null);
  });
});

describe('設定驗證', () => {
  test('autosaveSec 夾在 0..3600 並取整', () => {
    assert.equal(validateSettings({ autosaveSec: 10 }).autosaveSec, 10);
    assert.equal(validateSettings({ autosaveSec: -5 }).autosaveSec, 0);
    assert.equal(validateSettings({ autosaveSec: 99999 }).autosaveSec, 3600);
    assert.equal(validateSettings({ autosaveSec: 'abc' }).autosaveSec, 10);
  });
});

describe('envWithoutVenv', () => {
  test('移除 .venv 路徑段、保留其他', () => {
    const sep = path.delimiter;
    const env = { PATH: ['/home/u/proj/.venv/bin', '/usr/bin', '/opt/.venv-tools/bin'].join(sep), VIRTUAL_ENV: '/x/.venv' };
    const out = envWithoutVenv(env);
    assert.equal(out.PATH, ['/usr/bin', '/opt/.venv-tools/bin'].join(sep));
    assert.equal(out.VIRTUAL_ENV, undefined);
  });
});

describe('掃描與存檔（真實檔案）', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'subtitle-editor-test-'));
    await mkdir(path.join(dir, 'sub'));
    await mkdir(path.join(dir, '.hidden'));
    await mkdir(path.join(dir, 'node_modules'));
    await writeFile(path.join(dir, 'talk.m4a'), 'fake-audio');
    await writeFile(path.join(dir, 'talk.srt'), '1\n00:00:00,000 --> 00:00:01,000\n哈囉\n');
    await writeFile(path.join(dir, 'movie.mp4'), 'fake-video');
    await writeFile(path.join(dir, 'movie.zh.srt'), 'x');
    await writeFile(path.join(dir, 'sub', 'nested.mp3'), 'x');
    await writeFile(path.join(dir, '.hidden', 'secret.mp3'), 'x');
    await writeFile(path.join(dir, 'node_modules', 'dep.mp3'), 'x');
    await writeFile(path.join(dir, 'notes.txt'), 'x');
  });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  test('掃描遞迴、配對、跳過隱藏與 node_modules', async () => {
    const tracks = await scanFolder(dir);
    const names = tracks.map((t) => t.relPath);
    assert.deepEqual(names, ['movie.mp4', 'sub/nested.mp3', 'talk.m4a']);
    assert.equal(tracks.find((t) => t.name === 'talk.m4a').subtitle.name, 'talk.srt');
    assert.equal(tracks.find((t) => t.name === 'movie.mp4').subtitle.name, 'movie.zh.srt');
    assert.equal(tracks.find((t) => t.name === 'nested.mp3').subtitle, null);
  });

  test('存檔：成功、.bak 只建一次、衝突回報', async () => {
    const srtPath = path.join(dir, 'talk.srt');
    const original = await readFile(srtPath, 'utf-8');
    const registry = new OwnWriteRegistry();

    // 先把 mtime 撥回過去，驗證寫回後檔案修改時間真的更新（使用者看檔案總管確認存檔）
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(srtPath, oldTime, oldTime);
    const r1 = await saveSubtitleFile(srtPath, '新內容\n', hashText(original), { backup: true, registry });
    assert.equal(r1.ok, true);
    assert.equal(r1.path, srtPath); // 回傳實際寫入的絕對路徑
    assert.ok(r1.mtimeMs > oldTime.getTime(), '寫回後 mtime 應更新');
    assert.ok((await stat(srtPath)).mtimeMs > oldTime.getTime());
    assert.equal(await readFile(srtPath, 'utf-8'), '新內容\n');
    assert.equal(await readFile(srtPath + '.bak', 'utf-8'), original);
    assert.equal(registry.isOwn(srtPath, r1.hash), true);

    // 第二次存檔不覆蓋 .bak（保留原始檔）
    const r2 = await saveSubtitleFile(srtPath, '更新內容\n', r1.hash, { backup: true, registry });
    assert.equal(r2.ok, true);
    assert.equal(await readFile(srtPath + '.bak', 'utf-8'), original);

    // baseHash 過期 → 衝突且不覆寫
    const r3 = await saveSubtitleFile(srtPath, '不該寫入\n', r1.hash, { backup: true, registry });
    assert.equal(r3.ok, false);
    assert.equal(r3.conflict, true);
    assert.equal(r3.currentHash, r2.hash);
    assert.equal(await readFile(srtPath, 'utf-8'), '更新內容\n');
  });

  test('存檔：新檔案 baseHash=null 可建立', async () => {
    const newPath = path.join(dir, 'sub', 'nested.srt');
    const r = await saveSubtitleFile(newPath, '1\n00:00:00,000 --> 00:00:01,000\n新字幕\n', null, {});
    assert.equal(r.ok, true);
  });
});
