import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  detailMiniPlayerPlacement,
  type DetailMiniPlayerPlacement,
} from '../navigation/miniPlayerPlacement';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const appDir = path.join(repoRoot, 'src', 'app');

/** Every route of the root Stack, with where it shows the now-playing bar. */
const EXPECTED_PLACEMENT: Record<string, DetailMiniPlayerPlacement> = {
  index: 'none',
  '(tabs)': 'none',
  player: 'none',
  'playlist/editor': 'none',
  'note/[id]/edit': 'none',
  'playlist/[id]': 'screen',
  'podcast/[id]': 'screen',
  'podcast/[id]/settings': 'wrapper',
  'show/preview': 'wrapper',
  'episode/[id]': 'wrapper',
  'note/[id]': 'wrapper',
  storage: 'wrapper',
  credits: 'wrapper',
  'settings/about': 'wrapper',
  'settings/appearance': 'wrapper',
  'settings/text-size': 'wrapper',
  'settings/app-icon': 'wrapper',
  'settings/archive': 'wrapper',
  'settings/backup': 'wrapper',
  'settings/global': 'wrapper',
  'settings/notes': 'wrapper',
  'settings/shortcuts': 'wrapper',
  'settings/stats': 'wrapper',
  'settings/sync': 'wrapper',
  'settings/tools': 'wrapper',
};

/** Root Stack route names from the files in `src/app`; the `(tabs)` group is one route. */
function rootRouteNames(dir = appDir, prefix = ''): string[] {
  const names: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === '(tabs)') names.push('(tabs)');
      else names.push(...rootRouteNames(path.join(dir, entry.name), `${prefix}${entry.name}/`));
      continue;
    }
    const base = entry.name.replace(/\.tsx$/, '');
    if (base === entry.name || base.startsWith('_') || base.startsWith('+')) continue;
    names.push(`${prefix}${base}`);
  }
  return names;
}

function readRoute(routeName: string): string {
  return fs.readFileSync(path.join(appDir, `${routeName}.tsx`), 'utf8');
}

describe('detailMiniPlayerPlacement', () => {
  it('places the bar for every root route as expected', () => {
    for (const [routeName, placement] of Object.entries(EXPECTED_PLACEMENT)) {
      assert.equal(detailMiniPlayerPlacement(routeName), placement, routeName);
    }
  });

  it('treats an unknown route as a pushed detail screen', () => {
    assert.equal(detailMiniPlayerPlacement('+not-found'), 'wrapper');
    assert.equal(detailMiniPlayerPlacement('some/new/[id]'), 'wrapper');
  });

  it('has a decided placement for every route file, so a new route is a conscious choice', () => {
    const fileRoutes = rootRouteNames().sort();
    assert.deepEqual(fileRoutes, Object.keys(EXPECTED_PLACEMENT).sort());
  });

  it('gives the bar to every screen with a bottom toolbar, above that toolbar', () => {
    for (const routeName of rootRouteNames()) {
      if (routeName === '(tabs)') continue;
      const src = readRoute(routeName);
      const hasBottomToolbar = src.includes('styles.bottomToolbar');
      assert.equal(
        detailMiniPlayerPlacement(routeName) === 'screen',
        hasBottomToolbar,
        routeName
      );
      if (!hasBottomToolbar) continue;
      const barAt = src.lastIndexOf('<DetailMiniPlayer active={isFocused} atBottomEdge={false} />');
      const toolbarAt = src.indexOf('styles.bottomToolbar,');
      assert.ok(barAt > 0 && barAt < toolbarAt, `${routeName}: bar directly above the toolbar`);
      assert.ok(src.includes('paddingBottom: Math.max(insets.bottom,'), routeName);
    }
  });

  it('wires the root Stack to the placement and drops the old bar under the Stack', () => {
    const rootLayout = readRoute('_layout');
    assert.ok(rootLayout.includes('screenLayout={renderDetailScreenLayout}'));
    assert.equal(rootLayout.includes('DetailStackMiniPlayer'), false);
    assert.equal(rootLayout.includes('<MiniPlayerBar'), false);
  });
});
