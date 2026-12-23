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

describe('Layout cleanup & app-wide responsiveness', () => {
  it('TopBar.jsx removes fullscreen controls, uses fluid search, and hides Public/Private pill below lg', () => {
    const topBar = readSrc('components/TopBar.jsx');
    for (const forbidden of [
      'toggleFullscreen',
      'Maximize2',
      'Minimize2',
      'Enter Fullscreen',
      'Exit Fullscreen',
      'fullscreenchange',
      'w-[140px]',
      'w-[310px]',
    ]) {
      assert.equal(
        topBar.includes(forbidden),
        false,
        `TopBar.jsx must not contain ${forbidden}`
      );
    }
    assert.match(topBar, /flex-1 min-w-0 max-w-\[340px\]/);
    assert.match(topBar, /hidden lg:flex sc-pill p-1 items-center/);
    assert.match(topBar, /onSetMode=/);
  });

  it('TopBarPopovers.jsx bounds popover width to viewport and supports session mode switching', () => {
    const popovers = readSrc('components/TopBarPopovers.jsx');
    const matches = popovers.match(/w-\[min\(18rem,calc\(100vw-1\.5rem\)\)\]/g) || [];
    assert.equal(matches.length, 2, 'Both popovers must use fluid viewport-capped width');
    assert.match(popovers, /onSetMode\('public'\)/);
    assert.match(popovers, /onSetMode\('private'\)/);
  });

  it('LeftSidebar.jsx scrolls as one continuous container without trapping #library-list', () => {
    const left = readSrc('components/LeftSidebar.jsx');
    assert.match(left, /overflow-y-auto overscroll-contain/);
    assert.match(left, /<section className="sc-card sc-card-hover p-3 sm:p-4 shrink-0 flex flex-col">/);
    assert.match(left, /<div id="library-list" className="space-y-2">/);
    assert.doesNotMatch(left, /id="library-list"[^>]*overflow-y-auto/);
    assert.doesNotMatch(left, /id="library-list"[^>]*flex-1/);
    assert.doesNotMatch(left, /id="library-list"[^>]*min-h-0/);
  });

  it('RightSidebar.jsx scrolls as one continuous container without nested list scroll traps', () => {
    const right = readSrc('components/RightSidebar.jsx');
    assert.match(right, /overflow-y-auto overscroll-contain/);
    assert.match(right, /<section className="sc-card sc-card-hover p-4 shrink-0 flex flex-col">/);
    assert.doesNotMatch(right, /space-y-2\.5 overflow-y-auto/);
  });

  it('Home.jsx is completely clean and BottomDiscoveryRow.jsx is deleted', () => {
    const home = readSrc('pages/Home.jsx');
    for (const forbidden of [
      'BottomDiscoveryRow',
      'Heavy Rotation',
      'Memory Map',
      'RecommendationShelf',
      'StaleMoodBanner',
      'ColdStartCard',
      'useRecommendationFeed',
      'getHomeShelves',
    ]) {
      assert.equal(home.includes(forbidden), false, `Home.jsx must not reference ${forbidden}`);
    }
    assert.equal(fs.existsSync(path.join(SRC, 'components/BottomDiscoveryRow.jsx')), false);
  });

  it('App.jsx and EditorialBackground.jsx share adaptive workspace grid tracks', () => {
    const app = readSrc('App.jsx');
    const bg = readSrc('components/EditorialBackground.jsx');
    const gridExpr =
      'lg:grid-cols-[minmax(210px,250px)_minmax(0,1fr)] 2xl:grid-cols-[minmax(220px,260px)_minmax(0,1fr)_minmax(220px,260px)]';
    assert.equal(app.includes(gridExpr), true);
    assert.equal(bg.includes(gridExpr), true);
    assert.match(app, /w-\[min\(88vw,340px\)\]/);
    assert.match(app, /<LeftSidebar inDrawer \/>/);
    assert.match(app, /<RightSidebar inDrawer \/>/);
  });

  it('Wordmark.jsx scales hero text with both viewport width and height', () => {
    const wordmark = readSrc('components/Wordmark.jsx');
    assert.match(wordmark, /text-\[clamp\(44px,min\(12vw,16vh\),200px\)\]/);
  });

  it('PlayerBar.jsx uses 3-track desktop grid and NowPlayingSheet.jsx scrolls cleanly with fluid artwork', () => {
    const playerBar = readSrc('components/PlayerBar.jsx');
    const utils = readSrc('components/player/PlayerUtilities.jsx');
    const sheet = readSrc('components/player/NowPlayingSheet.jsx');
    assert.match(playerBar, /lg:grid lg:grid-cols-\[minmax\(0,1fr\)_auto_minmax\(0,1fr\)\]/);
    assert.match(utils, /hidden xl:flex/);
    assert.match(sheet, /overflow-y-auto overscroll-contain/);
    assert.match(sheet, /w-\[min\(70vw,32vh,320px\)\] h-\[min\(70vw,32vh,320px\)\]/);
  });
});
