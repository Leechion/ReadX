import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, Fragment } from 'react';
import {
  computeSelectPopupGeometry,
  findTypeaheadOptionIndex,
  nextEnabledOptionIndex,
  parseSelectChildren,
} from './selectOptions.ts';

test('parseSelectChildren handles flat options, fragments, nulls, and optgroups', () => {
  const tree = [
    createElement('option', { key: 'a', value: 'alpha' }, 'Alpha'),
    false,
    null,
    createElement(
      Fragment,
      { key: 'frag' },
      createElement('option', { key: 'b', value: 'beta', disabled: true }, 'Beta'),
    ),
    createElement(
      'optgroup',
      { key: 'g1', label: 'Group One' },
      createElement('option', { key: 'c', value: 'gamma' }, 'Gamma'),
      createElement('option', { key: 'd', value: 'delta' }, 'Delta'),
    ),
    createElement(
      'optgroup',
      { key: 'g2', label: 'Disabled Group', disabled: true },
      createElement('option', { key: 'e', value: 'eps' }, 'Epsilon'),
    ),
  ];

  const parsed = parseSelectChildren(tree);
  assert.equal(parsed.options.length, 5);
  assert.deepEqual(
    parsed.options.map((o) => [o.value, o.label, o.disabled, o.group ?? null]),
    [
      ['alpha', 'Alpha', false, null],
      ['beta', 'Beta', true, null],
      ['gamma', 'Gamma', false, 'Group One'],
      ['delta', 'Delta', false, 'Group One'],
      ['eps', 'Epsilon', true, 'Disabled Group'],
    ],
  );
  assert.equal(parsed.entries.length, 4);
  assert.equal(parsed.entries[2]?.kind, 'group');
});

test('nextEnabledOptionIndex navigates circularly while skipping disabled entries', () => {
  const { options } = parseSelectChildren([
    createElement('option', { key: '0', value: '0', disabled: true }, 'Disabled Top'),
    createElement('option', { key: '1', value: '1' }, 'First'),
    createElement('option', { key: '2', value: '2', disabled: true }, 'Mid Disabled'),
    createElement('option', { key: '3', value: '3' }, 'Last'),
  ]);

  assert.equal(nextEnabledOptionIndex(options, -1, 'first'), 1);
  assert.equal(nextEnabledOptionIndex(options, -1, 'last'), 3);
  assert.equal(nextEnabledOptionIndex(options, 1, 1), 3);
  assert.equal(nextEnabledOptionIndex(options, 3, 1), 1);
  assert.equal(nextEnabledOptionIndex(options, 1, -1), 3);
});

test('findTypeaheadOptionIndex matches prefix first, then substring, cycling forward', () => {
  const { options } = parseSelectChildren([
    createElement('option', { key: 'a', value: 'claude' }, 'Claude Sonnet'),
    createElement('option', { key: 'b', value: 'codex' }, 'Codex High'),
    createElement('option', { key: 'c', value: 'kimi' }, 'Kimi K2'),
  ]);

  assert.equal(findTypeaheadOptionIndex(options, 'co', -1), 1);
  assert.equal(findTypeaheadOptionIndex(options, 'c', 0), 1);
  assert.equal(findTypeaheadOptionIndex(options, 'sonnet', -1), 0);
  assert.equal(findTypeaheadOptionIndex(options, 'missing', -1), -1);
});

test('computeSelectPopupGeometry flips above when near bottom edge and clamps X overflow', () => {
  const downward = computeSelectPopupGeometry(
    { top: 100, bottom: 132, left: 40, right: 200, width: 160 },
    { width: 1280, height: 800 },
  );
  assert.equal(downward.side, 'bottom');
  assert.equal(downward.top, 138);
  assert.equal(downward.align, 'start');
  assert.equal(downward.minWidth, 160);

  const upward = computeSelectPopupGeometry(
    { top: 700, bottom: 732, left: 1180, right: 1270, width: 90 },
    { width: 1280, height: 800 },
  );
  assert.equal(upward.side, 'top');
  assert.equal(upward.top, 694);
  assert.equal(upward.align, 'end');
  assert.equal(upward.minWidth, 132);
  assert.ok(upward.left + upward.minWidth <= 1280 - 10);
});


test('parseSelectChildren keeps rich model metadata and typeahead matches model id', () => {
  const parsed = parseSelectChildren([
    createElement(
      'option',
      {
        key: 'm1',
        value: 'readx-default/workbuddy/deepseek-v4.1-flash',
        'data-rx-model-id': 'workbuddy/deepseek-v4.1-flash',
        'data-rx-model-name': 'DeepSeek V4.1 Flash',
        'data-rx-model-context': '1M',
        'data-rx-model-provider': 'ReadX 全局 AI',
        'data-rx-model-keywords': 'workbuddy/deepseek-v4.1-flash',
      },
      'DeepSeek V4.1 Flash · ReadX 全局 AI · 1M',
    ),
  ]);
  assert.equal(parsed.options.length, 1);
  const option = parsed.options[0];
  assert.equal(option?.modelId, 'workbuddy/deepseek-v4.1-flash');
  assert.equal(option?.modelName, 'DeepSeek V4.1 Flash');
  assert.equal(option?.modelContext, '1M');
  assert.equal(option?.modelProvider, 'ReadX 全局 AI');
  assert.equal(findTypeaheadOptionIndex(parsed.options, 'workbuddy'), 0);
  assert.equal(findTypeaheadOptionIndex(parsed.options, 'flash'), 0);
});
