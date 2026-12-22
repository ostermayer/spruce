import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHAPTER_IMAGE_MARKER } from '../parser/chapterSource';
import {
  referencedChapterImageNames,
  selectStaleChapterImageFiles,
} from '../storage/chapterImageCleanup';

describe('chapter image cleanup: which files to delete', () => {
  // Disk names only: a saved picture is <sha256>.<jpg|png>; the marker lives in the chapter URI.
  const referenced = new Set(['a'.repeat(64) + '.jpg']);

  it('deletes a picture no episode names and keeps one an episode names', () => {
    const stale = selectStaleChapterImageFiles(
      [referenced.values().next().value!, 'b'.repeat(64) + '.png'],
      referenced
    );
    assert.deepEqual(stale, ['b'.repeat(64) + '.png']);
  });

  it('deletes a .part file whose write is gone and keeps one still in flight', () => {
    const inFlight = new Set(['c'.repeat(64) + '.jpg']);
    const stale = selectStaleChapterImageFiles(
      [
        'c'.repeat(64) + '.jpg.part',
        'd'.repeat(64) + '.jpg.part',
        'e'.repeat(64) + '.jpg',
      ],
      new Set(['e'.repeat(64) + '.jpg']),
      inFlight
    );
    assert.deepEqual(stale, ['d'.repeat(64) + '.jpg.part']);
  });

  it('deletes an abandoned part even beside a referenced image and protects both paths of a live write', () => {
    const keep = 'a'.repeat(64) + '.jpg';
    const writing = 'c'.repeat(64) + '.png';
    assert.deepEqual(selectStaleChapterImageFiles(
      [keep, keep + '.part', writing, writing + '.part'], referenced, new Set([writing])
    ), [keep + '.part']);
  });

  it('leaves files it did not write alone', () => {
    const stale = selectStaleChapterImageFiles(
      ['readme.txt', 'pictures', 'zz.jpg', '12.jpg'],
      new Set()
    );
    assert.deepEqual(stale, []);
  });

  it('reads the names episodes reference out of their chapters', () => {
    const names = referencedChapterImageNames([
      {
        chapters: [
          { id: 'id3:1', startMs: 0, title: 'Intro', imageUrl: CHAPTER_IMAGE_MARKER + 'a'.repeat(64) + '.jpg' },
          { id: 'id3:2', startMs: 1, title: 'Talk', imageUrl: 'https://cdn.example.com/pic.png' },
        ],
      },
      { chapters: [] },
    ]);
    assert.deepEqual(names, new Set(['a'.repeat(64) + '.jpg']));
  });
});
