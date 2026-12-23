import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..');

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC, relPath), 'utf8');
}

describe('Apple-Music-style PlaylistHero, PlaylistView, and Mix Detail layout', () => {
  it('PlaylistHero renders dynamic backdrop, floating back & capsule utility row, 3-button row, and collapsible description', () => {
    const hero = readSrc('components/shared/PlaylistHero.jsx');

    // Dynamic ambient gradient via extractDominantColor with zero backdrop-blur
    assert.match(hero, /extractDominantColor/);
    assert.match(hero, /'30, 215, 96'/);
    assert.match(hero, /'70, 90, 100'/);
    assert.match(hero, /linear-gradient\(180deg,/);
    assert.equal(hero.includes('backdrop-blur'), false, 'PlaylistHero must avoid heavy WebView backdrop-filter blur');

    // Top floating row: left back button + right grouped glass capsule
    assert.match(hero, /ChevronLeft/);
    assert.match(hero, /w-10 h-10 shrink-0 rounded-full bg-white\/\[0\.12\]/);
    assert.match(hero, /MoreHorizontal/);
    assert.match(hero, /aria-label="More playlist options"/);

    // Responsive artwork (centered stack < @md, split @md+) + 2x2 collage
    assert.match(hero, /@container/);
    assert.match(hero, /flex-col @md:flex-row/);
    assert.match(hero, /w-\[min\(64vw,240px\)\]/);
    assert.match(hero, /grid-cols-2 grid-rows-2/);

    // Signature 3-button row: Shuffle, wide Play/Pause pill, right action circle
    assert.match(hero, /aria-label=\{`Shuffle \$\{title\}`\}/);
    assert.match(hero, /flex-1 min-w-\[140px\] h-12 rounded-full bg-\[#F4F4F2\]/);
    assert.match(hero, /aria-label=\{rightAction\.label\}/);

    // Collapsible description with inline MORE / LESS toggle (> 90 chars)
    assert.match(hero, /description\.trim\(\)\.length > 90/);
    assert.match(hero, /isDescExpanded \? 'LESS' : 'MORE'/);

    // Desktop popover + mobile bottom sheet
    assert.match(hero, /hidden md:block absolute right-0/);
    assert.match(hero, /fixed inset-0 z-50 bg-black\/70 flex items-end md:hidden/);

    // Re-exported from shared index
    const sharedIndex = readSrc('components/shared/index.js');
    assert.match(sharedIndex, /export \{ default as PlaylistHero \} from '\.\/PlaylistHero';/);
  });

  it('PlaylistView.jsx persists per-playlist sortKey, puts secondary actions in ⋯ menu, and renders hairline-divided rows', () => {
    const view = readSrc('pages/PlaylistView.jsx');

    // Per-playlist sortKey loading/persistence when playlistId changes
    assert.match(view, /sc_playlist_sort_\$\{id\}/);
    assert.match(view, /sc_playlist_sort_\$\{playlistId\}/);
    assert.match(view, /setSortKey\(readSavedSortKey\(playlistId\)\)/);

    // Secondary actions wired into PlaylistHero ⋯ menu
    for (const label of [
      'Rename Playlist',
      'Edit Description',
      'Reorder Tracks',
      'Duplicate Playlist',
      'Remove Duplicates',
      'Delete Playlist',
    ]) {
      assert.ok(view.includes(label), `PlaylistView must expose "${label}" inside hero ⋯ menu`);
    }
    assert.match(view, /sortOptions=\{DEFAULT_PLAYLIST_SORT_OPTIONS\}/);

    // Sleek hairline-divided rows + track ⋯ overflow menu + summary footer
    assert.match(view, /divide-y divide-white\/\[0\.07\]/);
    assert.match(view, /aria-label=\{`More options for \$\{track\.title\}`\}/);
    assert.match(view, /Save to Liked Songs/);
    assert.match(view, /Add to Queue/);
    assert.match(view, /Add to Playlist/);
    assert.match(view, /Download Offline/);
    assert.match(view, /Remove from Playlist/);
    assert.match(view, /formatPlaylistSummary\(displayedTracks\.length, totalDurationSeconds, \{ long: true \}\)/);
    assert.equal(view.includes('backdrop-blur'), false, 'PlaylistView must avoid heavy WebView backdrop-filter blur');
  });

  it('MagicVibeView.jsx reuses PlaylistHero for mix details and keeps Home.jsx untouched', () => {
    const magic = readSrc('pages/MagicVibeView.jsx');
    assert.match(magic, /<PlaylistHero/);
    assert.match(magic, /creatorLabel="Genre Mix"/);
    assert.match(magic, /onCapsuleAdd=\{\(\) => handleExtendMix\(selectedMix\)\}/);
    assert.match(magic, /Save as Playlist/);
    assert.match(magic, /onShuffle=\{\(\) => handleShuffleMix\(selectedMix\)\}/);

    const home = readSrc('pages/Home.jsx');
    assert.equal(home.includes('PlaylistHero'), false);
    assert.equal(home.includes('BottomDiscoveryRow'), false);
  });
});
