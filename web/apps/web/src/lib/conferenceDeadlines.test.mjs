import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';

const compile = (source) =>
  'data:text/javascript;base64,' +
  Buffer.from(
    ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText,
  ).toString('base64');

const deadlinesUrl = new URL('./conferenceDeadlines.ts', import.meta.url);
const deadlinesMod = await import(compile(await readFile(deadlinesUrl, 'utf8')));

const workbenchSource = (await readFile(new URL('./researchWorkbench.ts', import.meta.url), 'utf8')).replace(
  "import type { CustomConferenceDeadline } from './conferenceDeadlines';",
  '',
);
const workbenchMod = await import(compile(workbenchSource));

test('parseDeadlineMs interprets AoE (UTC-12) at 23:59:59 correctly', () => {
  const ms = deadlinesMod.parseDeadlineMs('2027-01-04', 'AoE');
  // 2027-01-04T23:59:59-12:00 equals 2027-01-05T11:59:59Z
  assert.equal(ms, Date.parse('2027-01-05T11:59:59Z'));
  assert.ok(Number.isNaN(deadlinesMod.parseDeadlineMs('bad-date', 'AoE')));
});

test('computeCountdown differentiates urgent, upcoming, and passed states', () => {
  const target = Date.parse('2027-01-05T11:59:59Z');

  const twoDaysBefore = target - (2 * 86_400_000 + 3 * 3_600_000 + 5_000);
  const urgentInfo = deadlinesMod.computeCountdown('2027-01-04', 'AoE', twoDaysBefore);
  assert.equal(urgentInfo.passed, false);
  assert.equal(urgentInfo.urgent, true);
  assert.equal(urgentInfo.days, 2);
  assert.equal(urgentInfo.hours, 3);
  assert.equal(urgentInfo.seconds, 5);

  const passedInfo = deadlinesMod.computeCountdown('2027-01-04', 'AoE', target + 86_400_000 * 2);
  assert.equal(passedInfo.passed, true);
  assert.equal(passedInfo.urgent, false);
  assert.equal(passedInfo.days, 2);
});

test('sortDeadlines prioritizes unpassed pinned conferences then chronological order', () => {
  const nowMs = Date.parse('2026-11-29T00:00:00Z');
  const pinned = new Set(['icml-2027']);
  const sorted = deadlinesMod.sortDeadlines(deadlinesMod.BUILTIN_CONFERENCE_DEADLINES, pinned, nowMs, true);
  assert.equal(sorted[0].id, 'icml-2027');
  assert.equal(sorted[1].id, 'naacl-2027-commit');
  const firstPassedIdx = sorted.findIndex(
    item => deadlinesMod.computeCountdown(item.deadlineDate, item.timezone, nowMs).passed,
  );
  assert.ok(firstPassedIdx > 0);
  for (let i = firstPassedIdx; i < sorted.length; i++) {
    assert.equal(deadlinesMod.computeCountdown(sorted[i].deadlineDate, sorted[i].timezone, nowMs).passed, true);
  }
});

test('builtin dataset includes top AI/ML/LLM venues with valid URLs, dates, templates, and news', () => {
  const ids = new Set(deadlinesMod.BUILTIN_CONFERENCE_DEADLINES.map(item => item.id));
  for (const required of ['icml-2027', 'acl-2027', 'neurips-2027', 'ijcai-2027', 'colm-2027', 'iclr-2028']) {
    assert.ok(ids.has(required), `missing expected venue: ${required}`);
  }
  for (const item of deadlinesMod.BUILTIN_CONFERENCE_DEADLINES) {
    assert.ok(Number.isFinite(deadlinesMod.parseDeadlineMs(item.deadlineDate, item.timezone)), item.id);
    assert.match(item.url, /^https:\/\//, item.id);
    assert.match(item.templateUrl, /^https:\/\//, `missing templateUrl for ${item.id}`);
    assert.ok(item.newsSummary && item.newsSummary.length >= 20, `missing newsSummary for ${item.id}`);
  }
});

test('normalizeWorkbench initializes pinnedConferences and customDeadlines for legacy data', () => {
  const normalized = workbenchMod.normalizeWorkbench({ todos: [], activeTab: 'deadlines' });
  assert.deepEqual(normalized.pinnedConferences, []);
  assert.deepEqual(normalized.customDeadlines, []);
  assert.equal(normalized.activeTab, 'deadlines');
});
