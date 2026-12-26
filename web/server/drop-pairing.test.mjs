import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  claimFolderCandidates,
  droppedRelPath,
  findClaimCandidate,
  findTrackIndexByFileName,
  pairDroppedFiles,
} from '../src/drop-pairing.mjs';

const MEDIA = ['.mp3', '.mp4', '.wav', '.m4a', '.webm', '.ogg', '.mov'];
const f = (name, relPath) => (relPath ? { name, _relPath: relPath } : { name });

describe('pairDroppedFiles（拖放配對）', () => {
  it('媒體＋同名 srt 一起拖入可配對', () => {
    const out = pairDroppedFiles(
      [f('rec_ios_A01.m4a'), f('rec_ios_A01.srt'), f('rec_ios_A01.txt')],
      { mediaExts: MEDIA, subtitleExts: ['.srt'] },
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].subtitleRelPath, 'rec_ios_A01.srt');
  });

  it('只拖單一媒體檔（同資料夾 srt 沒被拖）配不到字幕', () => {
    const out = pairDroppedFiles([f('rec_ios_A01.m4a')], {
      mediaExts: MEDIA, subtitleExts: ['.srt'],
    });
    assert.equal(out.length, 1);
    assert.equal(out[0].subtitleFile, null);
  });

  it('拖資料夾：子目錄各自配對，不同目錄同名不互配', () => {
    const out = pairDroppedFiles([
      f('a.m4a', '課程/a.m4a'),
      f('a.srt', '課程/a.srt'),
      f('b.m4a', '課程/第二堂/b.m4a'),
      f('b.srt', '課程/b.srt'), // 在上層，不該配給第二堂的 b.m4a
    ], { mediaExts: MEDIA, subtitleExts: ['.srt'] });
    assert.equal(out.length, 2);
    assert.equal(out[0].subtitleRelPath, '課程/a.srt');
    assert.equal(out[1].subtitleFile, null);
  });

  it('語言後綴與格式副檔名順序（ASS .ass 優先於 .ssa）', () => {
    const out = pairDroppedFiles([
      f('talk.mp4'), f('talk.cht.ass'), f('talk.ssa'), f('talk.ass'),
    ], { mediaExts: MEDIA, subtitleExts: ['.ass', '.ssa'] });
    assert.equal(out[0].subtitleRelPath, 'talk.ass');
    const variant = pairDroppedFiles(
      [f('talk.mp4'), f('talk.zh.srt')],
      { mediaExts: MEDIA, subtitleExts: ['.srt'] },
    );
    assert.equal(variant[0].subtitleRelPath, 'talk.zh.srt');
  });

  it('依目前格式篩選：選 VTT 時不配 srt', () => {
    const out = pairDroppedFiles(
      [f('a.m4a'), f('a.srt')],
      { mediaExts: MEDIA, subtitleExts: ['.vtt'] },
    );
    assert.equal(out[0].subtitleFile, null);
  });
});

describe('findTrackIndexByFileName（拖入單檔對應資料夾清單）', () => {
  it('檔名相同（大小寫不拘）找到曲目，找不到回 -1', () => {
    const tracks = [{ name: 'rec_ios_A01.m4a' }, { name: 'rec_ios_B01.m4a' }];
    assert.equal(findTrackIndexByFileName(tracks, 'REC_IOS_a01.M4A'), 0);
    assert.equal(findTrackIndexByFileName(tracks, 'other.m4a'), -1);
  });
});

describe('findClaimCandidate（認領資料夾模式）', () => {
  const tracks = [
    { name: 'rec_ios_A01.m4a', relPath: 'rec_ios_A01.m4a', subtitleRelPath: 'rec_ios_A01.srt', subtitleName: 'rec_ios_A01.srt' },
    { name: 'rec_ios_B01.m4a', relPath: 'sub/rec_ios_B01.m4a', subtitleRelPath: null, subtitleName: null },
  ];

  it('同名且已配對字幕：存檔認領成功', () => {
    const found = findClaimCandidate(tracks, ['REC_IOS_a01.M4A'], { requireSubtitle: true });
    assert.equal(found.index, 0);
    assert.equal(found.track.subtitleRelPath, 'rec_ios_A01.srt');
  });

  it('同名但沒配對字幕：存檔認領失敗、拖放認領成功', () => {
    assert.equal(findClaimCandidate(tracks, ['rec_ios_B01.m4a'], { requireSubtitle: true }), null);
    assert.equal(findClaimCandidate(tracks, ['rec_ios_B01.m4a']).index, 1);
  });

  it('多個拖入檔名依序找第一個對應；都對應不到回 null', () => {
    assert.equal(findClaimCandidate(tracks, ['x.mp3', 'rec_ios_B01.m4a']).mediaName, 'rec_ios_B01.m4a');
    assert.equal(findClaimCandidate(tracks, ['x.mp3']), null);
    assert.equal(findClaimCandidate(tracks, []), null);
  });

  it('後端掃描格式 subtitle{relPath} 也算已配對', () => {
    const scanned = [{ name: 'a.m4a', relPath: 'a.m4a', subtitle: { relPath: 'a.srt', name: 'a.srt' } }];
    assert.equal(findClaimCandidate(scanned, ['a.m4a'], { requireSubtitle: true }).index, 0);
  });
});

describe('claimFolderCandidates（認領候選路徑）', () => {
  it('輸入框優先、上次資料夾其次，去引號去重', () => {
    assert.deepEqual(
      claimFolderCandidates('"D:\\錄音\\訪談"', 'D:\\錄音\\訪談'),
      ['D:\\錄音\\訪談'],
    );
    assert.deepEqual(claimFolderCandidates('  /a/b  ', '/c/d'), ['/a/b', '/c/d']);
    assert.deepEqual(claimFolderCandidates('', null), []);
    assert.deepEqual(claimFolderCandidates(null, '/c/d'), ['/c/d']);
  });
});

describe('droppedRelPath', () => {
  it('優先 _relPath 並去掉開頭斜線，否則用檔名', () => {
    assert.equal(droppedRelPath({ name: 'a.srt', _relPath: '/課程/a.srt' }), '課程/a.srt');
    assert.equal(droppedRelPath({ name: 'a.srt' }), 'a.srt');
  });
});
