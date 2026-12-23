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

describe('AdaptiveButton & container-query responsiveness', () => {
  it('AdaptiveButton defaults aria-label and title to label and enforces >= 36px touch targets', () => {
    const src = readSrc('components/shared/AdaptiveButton.jsx');
    assert.match(src, /const resolvedAriaLabel = ariaLabel \|\| label;/);
    assert.match(src, /const resolvedTitle = title \|\| label;/);
    assert.match(src, /title=\{resolvedTitle\}/);
    assert.match(src, /aria-label=\{resolvedAriaLabel\}/);
    assert.match(src, /aria-hidden="true"/);
    assert.match(src, /min-w-\[36px\] min-h-\[36px\]/);
    assert.match(src, /shrink-0 whitespace-nowrap/);
  });

  it('AdaptiveButton supports icon-only collapse and shortLabel swap using static Tailwind v4 container classes', () => {
    const src = readSrc('components/shared/AdaptiveButton.jsx');
    // Static class maps so Tailwind v4 emits every utility without dynamic interpolation
    for (const bp of ['@sm', '@md', '@lg']) {
      assert.ok(src.includes(`'${bp}':`), `Missing static breakpoint map for ${bp}`);
      assert.ok(src.includes(`hidden ${bp}:inline`), `Missing full label toggle for ${bp}`);
      assert.ok(src.includes(`inline ${bp}:hidden`), `Missing shortLabel swap for ${bp}`);
      assert.ok(src.includes(`px-2.5 ${bp}:px-3.5 ${bp}:gap-1.5`), `Missing icon-only padding for ${bp}`);
      assert.ok(src.includes(`hidden @xs:inline ${bp}:hidden`), `Missing @xs collapse for ${bp}`);
    }
    for (const variant of ['primary:', 'secondary:', 'ghost:', 'danger:']) {
      assert.ok(src.includes(variant), `Missing variant ${variant}`);
    }
    assert.match(src, /\{hasShort && <span className=\{shortTextClasses\}>\{shortLabel\}<\/span>\}/);
    assert.match(src, /<span className=\{bp\.fullText\}>\{label\}<\/span>/);
  });

  it('re-exports AdaptiveButton from components/shared/index.js', () => {
    const sharedIndex = readSrc('components/shared/index.js');
    assert.match(sharedIndex, /export \{ default as AdaptiveButton \} from '\.\/AdaptiveButton';/);
  });

  it('marks primary layout shells and cards with @container', () => {
    const files = [
      'App.jsx',
      'components/shared/PageHeader.jsx',
      'pages/PlaylistView.jsx',
      'pages/MagicVibeView.jsx',
      'pages/ArtistView.jsx',
      'pages/DownloadedView.jsx',
      'components/recommendation/RecommendationsPrivacySection.jsx',
      'pages/SettingsView.jsx',
    ];
    for (const rel of files) {
      const content = readSrc(rel);
      assert.ok(content.includes('@container'), `${rel} must include @container`);
    }
  });

  it('PageHeader, LibraryView, PlaylistView, and MagicVibeView use AdaptiveButton cleanly', () => {
    const pageHeader = readSrc('components/shared/PageHeader.jsx');
    assert.match(pageHeader, /<AdaptiveButton[\s\S]*?expandAt="@sm"/);
    assert.match(pageHeader, /title=\{`Back to \$\{backLabel\}`\}/);

    const library = readSrc('pages/LibraryView.jsx');
    assert.match(library, /<PageHeader[\s\S]*?\/>/);
    assert.doesNotMatch(library, /@md:w-auto/);
    assert.match(library, /label="Downloaded"[\s\S]*?expandAt="@md"/);
    assert.match(library, /label="Import CSV"[\s\S]*?shortLabel="CSV"[\s\S]*?expandAt="@md"/);
    assert.match(library, /label="Import Playlist"[\s\S]*?shortLabel="Text"[\s\S]*?expandAt="@md"/);
    assert.match(library, /label="New Playlist"[\s\S]*?shortLabel="New"[\s\S]*?expandAt="@sm"/);

    const playlist = readSrc('pages/PlaylistView.jsx');
    assert.match(playlist, /<PlaylistHero/);
    assert.match(playlist, /DEFAULT_PLAYLIST_SORT_OPTIONS/);

    const magicVibe = readSrc('pages/MagicVibeView.jsx');
    assert.match(magicVibe, /<PlaylistHero/);
    assert.match(magicVibe, /label="Pick Seed Artists"[\s\S]*?shortLabel="Artists"/);
    assert.match(magicVibe, /label="Import Spotify CSV"[\s\S]*?shortLabel="CSV"/);
  });

  it('DownloadedView, ArtistView, SearchView, RecentsView, RecommendationsPrivacySection, and SettingsView use AdaptiveButton', () => {
    const downloaded = readSrc('pages/DownloadedView.jsx');
    assert.match(downloaded, /label="Play All Offline"[\s\S]*?shortLabel="Play"/);
    assert.match(downloaded, /label="Save \.m4a"[\s\S]*?expandAt="@md"/);

    const artist = readSrc('pages/ArtistView.jsx');
    assert.match(artist, /label="Play Catalog"[\s\S]*?shortLabel="Play"/);
    assert.match(artist, /label="Previous"[\s\S]*?expandAt="@sm"/);
    assert.match(artist, /label="Next"[\s\S]*?expandAt="@sm"/);

    const search = readSrc('pages/SearchView.jsx');
    assert.match(search, /label="Previous"[\s\S]*?expandAt="@sm"/);
    assert.match(search, /label="Next"[\s\S]*?expandAt="@sm"/);

    const recents = readSrc('pages/RecentsView.jsx');
    assert.match(recents, /label="Clear"[\s\S]*?expandAt="@sm"/);

    const privacy = readSrc('components/recommendation/RecommendationsPrivacySection.jsx');
    assert.match(privacy, /shortLabel=\{`Seeds \(\$\{seedArtists\.length\}\)`\}/);
    assert.match(privacy, /label="Export listening data \(\.json\)"[\s\S]*?shortLabel="Export"/);
    assert.match(privacy, /label="Import Exportify CSV Metadata"[\s\S]*?shortLabel="Import CSV"/);
    assert.match(privacy, /label="Import listening data \(\.json\)"[\s\S]*?shortLabel="Import JSON"/);
    assert.match(privacy, /label="Clear recommendation history"[\s\S]*?shortLabel="Clear"/);

    const settings = readSrc('pages/SettingsView.jsx');
    assert.match(settings, /label="Download Android APK"[\s\S]*?shortLabel="Get APK"/);
  });

  it('TopBar collapses Public/Private labels to icon-only below xl and keeps Home.jsx clean', () => {
    const topBar = readSrc('components/TopBar.jsx');
    assert.match(topBar, /<span className="hidden xl:inline">Public<\/span>/);
    assert.match(topBar, /<span className="hidden xl:inline">Private<\/span>/);
    assert.match(topBar, /title="Public Mode"/);
    assert.match(topBar, /title="Private Mode"/);

    const home = readSrc('pages/Home.jsx');
    assert.equal(home.includes('AdaptiveButton'), false);
    assert.equal(home.includes('BottomDiscoveryRow'), false);
  });
});
