import test from 'node:test';
import assert from 'node:assert/strict';
import { aboutHtml, aboutText } from '../about.js';

const values = {
  version: '0.5.25',
  platform: 'macOS arm64',
  cli: '0.13.2',
  cliCommit: '3810f03',
  electron: '44.7.0',
  chromium: '152.0.7977.130',
  node: '24.21.0',
};

test('the copied version block names the build, its CLI snapshot, and the platform', () => {
  const lines = aboutText(values).split('\n');
  assert.deepEqual(lines, [
    '版本 v0.5.25',
    '內嵌 CLI 0.13.2 (3810f03)',
    '平台 macOS arm64',
    'Electron 44.7.0 · Chromium 152.0.7977.130 · Node 24.21.0',
    'https://github.com/jwcrystal/vibe-usage-desktop',
  ]);
});

test('the copied block still works for a build without vendor metadata', () => {
  const lines = aboutText({ ...values, cliCommit: null, platform: null }).split('\n');
  assert.equal(lines[1], '內嵌 CLI 0.13.2');
  assert.equal(lines.length, 4);
});

test('the About page carries the same rows as the copied block', () => {
  const html = aboutHtml(values);
  assert.match(html, /版本 <b>v0\.5\.25<\/b>/);
  assert.match(html, /<dt>內嵌 CLI<\/dt><dd title="0\.13\.2 \(3810f03\)">0\.13\.2 \(3810f03\)<\/dd>/);
  assert.match(html, /<dt>平台<\/dt><dd title="macOS arm64">macOS arm64<\/dd>/);
  assert.match(html, /<dt>Node<\/dt><dd title="24\.21\.0">24\.21\.0<\/dd>/);
});

test('the About page escapes values it did not author', () => {
  const html = aboutHtml({ ...values, platform: '<script>x</script>' });
  assert.equal(html.includes('<script>x</script>'), false);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
});
