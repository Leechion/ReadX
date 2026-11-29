import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PET_KEYMAP_ROWS, resolvePetKeyByCode, resolvePetKeyByDom } from './petKeymap.js';

test('PET_KEYMAP_ROWS have balanced 11.5u row widths and unique keyIds', () => {
  const seen = new Set<string>();
  for (const [idx, row] of PET_KEYMAP_ROWS.entries()) {
    const sum = row.reduce((acc, cell) => acc + cell.widthU, 0);
    assert.ok(Math.abs(sum - 11.5) < 1e-6, `row ${idx} widthU sum=${sum}, expected 11.5`);
    for (const cell of row) {
      assert.equal(seen.has(cell.keyId), false, `duplicate keyId: ${cell.keyId}`);
      seen.add(cell.keyId);
    }
  }
});

test('resolvePetKeyByCode maps left/right hand keys accurately', () => {
  const q = resolvePetKeyByCode(16);
  assert.equal(q.keyId, 'KeyQ');
  assert.equal(q.label, 'Q');
  assert.equal(q.hand, 'left');

  const j = resolvePetKeyByCode(36);
  assert.equal(j.keyId, 'KeyJ');
  assert.equal(j.label, 'J');
  assert.equal(j.hand, 'right');

  const ctrl = resolvePetKeyByCode(29);
  assert.equal(ctrl.keyId, 'ControlLeft');
  assert.equal(ctrl.label, 'Ctrl');
  assert.equal(ctrl.hand, 'left');

  const arrowUp = resolvePetKeyByCode(57416);
  assert.equal(arrowUp.keyId, 'ArrowUp');
  assert.equal(arrowUp.label, '↑');
  assert.equal(arrowUp.hand, 'right');

  const domS = resolvePetKeyByDom('KeyS', 's');
  assert.equal(domS.keyId, 'KeyS');
  assert.equal(domS.hand, 'left');
});
