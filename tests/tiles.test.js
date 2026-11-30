import test from 'node:test';
import assert from 'node:assert/strict';
import { detectionTiles } from '../extension/engine/bubbles.js';

test('pages and spreads are scanned whole', () => {
  assert.deepEqual(detectionTiles(1414, 2000), [{ x: 0, y: 0, w: 1414, h: 2000 }]);
  assert.deepEqual(detectionTiles(2828, 2000), [{ x: 0, y: 0, w: 2828, h: 2000 }]);
  assert.deepEqual(detectionTiles(600, 1100), [{ x: 0, y: 0, w: 600, h: 1100 }]); // fits without scaling
});

test('a tall strip is scanned in overlapping tiles that cover it end to end', () => {
  const tiles = detectionTiles(800, 12000);
  assert.ok(tiles.every(t => t.x === 0 && t.w === 800 && t.h === 1200), 'full width, 1.5× width long: no downscaling at 1200');
  assert.equal(tiles[0].y, 0);
  assert.equal(tiles.at(-1).y + tiles.at(-1).h, 12000);
  for (let i = 1; i < tiles.length; i++) assert.ok(tiles[i].y - tiles[i - 1].y <= 600, 'neighbours overlap by at least half');
});

test('a very wide image is tiled along its width', () => {
  const tiles = detectionTiles(9000, 700);
  assert.ok(tiles.every(t => t.y === 0 && t.h === 700 && t.w === 1050));
  assert.equal(tiles.at(-1).x + tiles.at(-1).w, 9000);
});
