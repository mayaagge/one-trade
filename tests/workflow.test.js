// tests/workflow.test.js - the refresh workflow's failure wiring.
//
// WHY A TEST FOR A YAML FILE. The refresh job runs unattended at 22:00 New York
// and nobody reads a green log, so the one thing that must not break quietly is
// the bit that decides whether the run is green. Two bugs are easy to write
// there and impossible to notice:
//
//   1. `continue-on-error: true` rewrites a failed step's CONCLUSION to success
//      - that is what it is for - and leaves its OUTCOME as failure. A gate
//        written on `conclusion` is green every single time, including the
//        evening everything broke.
//   2. A step that can fail on DATA rather than on code, and is not
//      continue-on-error, skips every step after it. That is how one lagging
//      ticker used to take the puzzle build, the tests and the commit with it.
//
// There is no YAML parser in this project and adding one for this would be a
// dependency for a handful of lines (CLAUDE.md rule 8), so the file is read as
// text. That is enough: every check below is about which words appear in the
// gate, and the gate's own expression is pulled out and EVALUATED against made-up
// step outcomes, so this tests what the condition does and not only how it reads.
//
// Educational, not investment advice.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const REFRESH = readFileSync(path('.github/workflows/refresh.yml'), 'utf8');
const TESTS_WORKFLOW = readFileSync(path('.github/workflows/test.yml'), 'utf8');

/** The steps that may fail on data and must therefore not stop the job. */
const DATA_STEPS = ['stale', 'rebuild', 'puzzle', 'levelcheck', 'poolcheck', 'weeklycheck', 'crossfetch'];

/** The gate's `if:` expression, as written in the file. */
function gateExpression() {
  const match = /- name: Go red if anything above failed\n\s+if: >-\n([\s\S]*?)\n\s+run: \|/.exec(REFRESH);
  assert.ok(match, 'the "Go red if anything above failed" step has no `if: >-` block');
  return match[1].split('\n').map((line) => line.trim()).join(' ').trim();
}

/**
 * Evaluate the gate the way Actions would, for a made-up set of outcomes.
 * The expression is a chain of `steps.<id>.outcome == 'failure'` joined by `||`,
 * which is a subset of both languages, so translating it is three replacements.
 */
function gateFires(outcomes) {
  const js = gateExpression().replaceAll('==', '===').replaceAll("'", '"');
  const steps = Object.fromEntries(
    DATA_STEPS.map((id) => [id, { outcome: outcomes[id] ?? 'success' }]),
  );
  // eslint-disable-next-line no-new-func
  return Function('steps', `"use strict"; return (${js});`)(steps);
}

// ------------------------------------------------------------------ the gate

test('the gate reads outcome, never conclusion', () => {
  const expression = gateExpression();
  for (const id of DATA_STEPS) {
    assert.ok(
      expression.includes(`steps.${id}.outcome == 'failure'`),
      `the gate does not test steps.${id}.outcome, so that step could fail silently`,
    );
  }
  assert.ok(
    !/steps\.\w+\.conclusion/.test(REFRESH),
    'the workflow reads a step conclusion somewhere. With continue-on-error a failed step\'s '
    + 'conclusion is "success", so a check on it is always green.',
  );
});

test('a failed rebuild turns the run red', () => {
  assert.equal(gateFires({ rebuild: 'failure' }), true);
});

test('a failed puzzle build turns the run red, with the prices already committed', () => {
  assert.equal(gateFires({ puzzle: 'failure' }), true);
});

test('each data step on its own turns the run red', () => {
  for (const id of DATA_STEPS) {
    assert.equal(gateFires({ [id]: 'failure' }), true, `${id} failing does not colour the run`);
  }
});

test('an ordinary evening stays green', () => {
  assert.equal(gateFires({}), false);
  // A fetch that failed leaves rebuild and levelcheck skipped, not failed.
  assert.equal(gateFires({ rebuild: 'skipped', levelcheck: 'skipped' }), false);
});

test('the gate would be blind if it were written on conclusion', () => {
  // The bug this file exists for, demonstrated rather than described: with
  // continue-on-error, conclusion is "success" even when the step failed.
  const asWritten = gateExpression();
  const broken = asWritten.replaceAll('.outcome', '.conclusion').replaceAll('==', '===').replaceAll("'", '"');
  const stepsAfterContinueOnError = Object.fromEntries(
    DATA_STEPS.map((id) => [id, { outcome: 'failure', conclusion: 'success' }]),
  );
  // eslint-disable-next-line no-new-func
  const fires = Function('steps', `"use strict"; return (${broken});`)(stepsAfterContinueOnError);
  assert.equal(fires, false, 'the conclusion-based gate is supposed to be the blind one');
  assert.equal(gateFires(Object.fromEntries(DATA_STEPS.map((id) => [id, 'failure']))), true);
});

// ------------------------------------------------------- the steps themselves

test('every step that can fail on data carries continue-on-error', () => {
  for (const id of DATA_STEPS) {
    const block = new RegExp(`id: ${id}\\n(?:\\s+(?:if|env|continue-on-error):[^\\n]*\\n)*`).exec(REFRESH);
    assert.ok(block, `no step has id: ${id}`);
    assert.ok(
      block[0].includes('continue-on-error: true'),
      `the "${id}" step is not continue-on-error, so a bad evening would skip every step after it`,
    );
  }
});

test('the tests are the one hard gate, and the commit says so out loud', () => {
  const testStep = /- name: Run the tests\n\s+id: tests\n([\s\S]*?)\n\n/.exec(REFRESH);
  assert.ok(testStep, 'there is no step with id: tests');
  assert.ok(
    !testStep[1].includes('continue-on-error'),
    'the test step is continue-on-error, so broken code could commit data',
  );
  // Implied by the step order anyway, but written down so that adding
  // continue-on-error above cannot quietly start committing on red tests.
  for (const name of ['Refuse to commit anything but', 'Commit, if the data changed']) {
    const step = new RegExp(`- name: ${name}[^\\n]*\\n\\s+if: ([^\\n]+)`).exec(REFRESH);
    assert.ok(step, `no step named ${name}`);
    assert.equal(step[1].trim(), "steps.tests.outcome == 'success'");
  }
});

test('the pre-commit test run defers the two-fetch comparisons, and something runs them later', () => {
  assert.match(REFRESH, /ONE_TRADE_SKIP_CROSS_FETCH: '1'/);
  const after = REFRESH.slice(REFRESH.indexOf('- name: Commit, if the data changed'));
  assert.match(after, /id: crossfetch/, 'nothing runs the deferred tests after the commit');
  for (const file of ['tests/liveRolling.test.js', 'tests/research.test.js', 'tests/crash.test.js']) {
    assert.ok(after.includes(file), `${file} holds a deferred test but is never run after the commit`);
  }
  // And the flag is only ever SET once - mentions in comments do not count,
  // but a second step quietly setting it would mean tests nothing ever runs.
  assert.equal((REFRESH.match(/^\s+ONE_TRADE_SKIP_CROSS_FETCH:/gm) ?? []).length, 1);
  assert.ok(
    !TESTS_WORKFLOW.includes('ONE_TRADE_SKIP_CROSS_FETCH'),
    'the Tests workflow skips the two-fetch comparisons; there it reads the committed file and should run them',
  );
});

test('both workflows check out deep enough for the puzzle freeze check and the launch tag', () => {
  // It was `fetch-depth: 2`, which is the parent commit tests/puzzles.test.js
  // needs. It is 0 since 27 November 2026, because tests/launchWindow.test.js
  // also checks docs/PRD.md's launch date against the `launch` tag, and a tag
  // pointing at a commit outside the fetch depth never arrives - `fetch-tags`
  // did not help, and the check skipped in CI without saying so.
  for (const [name, text] of [['refresh.yml', REFRESH], ['test.yml', TESTS_WORKFLOW]]) {
    assert.match(text, /fetch-depth: 0/, `${name} does not fetch the whole history`);
    assert.ok(!/fetch-depth: [1-9]/.test(text), `${name} still has a shallow fetch-depth`);
  }
});

test('the refresh job runs hours after the close, on the UTC days that mean weeknights', () => {
  // It was '30 23 * * 1-5' - 18:30 New York, two and a half hours after the
  // 16:00 close. Yahoo had not finished publishing: on 1 and 2 December 2026
  // it served the day's close for ^GSPC and for none of the other 41 tickers,
  // the day was dropped as incomplete both nights, and the game sat a day
  // behind. 03:00 UTC is 22:00 in New York in winter and 23:00 in summer.
  const match = /- cron: '([^']+)'/.exec(REFRESH);
  assert.ok(match, 'refresh.yml has no cron');
  const [minute, hour, dayOfMonth, month, dayOfWeek] = match[1].split(' ');

  assert.equal(`${minute} ${hour}`, '0 3', 'the run must be at 03:00 UTC');
  assert.equal(`${dayOfMonth} ${month}`, '* *', 'the run is daily within its weekdays');

  // THE DAYS LOOK WRONG AND ARE NOT, which is exactly why they are pinned:
  // 03:00 UTC on Tuesday is Monday night in New York, so Tuesday-to-Saturday
  // in UTC is Monday-to-Friday's closes. Someone "fixing" this back to 1-5
  // would silently drop Friday's close and refresh on Sunday night instead.
  assert.equal(dayOfWeek, '2-6', 'Tue-Sat in UTC is Mon-Fri in New York');

  // The hour and the comment have to agree, or the next person reads the
  // comment and trusts it.
  assert.match(REFRESH, /03:00 UTC, Tuesday to Saturday/);
});

test('the actions run on a supported Node runtime', () => {
  // actions/setup-python v5 targets Node 20, which the runner forces onto Node
  // 24 with a deprecation warning on every run.
  assert.ok(
    !/setup-python@v[1-6]\b/.test(REFRESH),
    'actions/setup-python is on a version that targets Node 20',
  );
  assert.match(REFRESH, /setup-python@v7/);
});

test('both paths that skip the commit ask how old the committed data is', () => {
  // THE HOLE THIS CLOSES. A run leaves the game on yesterday's file two ways:
  // the fetch fails, or the test gate blocks the commit. Only the first was
  // checked, so the 19 December 2026 drift held two days of prices back and
  // nothing counted the days. Both paths now end in --check-stale.
  const stale = /- name: [^\n]*stale[^\n]*\n\s+id: stale\n\s+if: ([^\n]+)/.exec(REFRESH);
  assert.ok(stale, 'there is no step with id: stale');
  assert.equal(stale[1].trim(), "steps.fetch.outputs.fetched != 'true'");

  const blocked = /- name: [^\n]*\n\s+id: staleblocked\n\s+if: ([^\n]+)/.exec(REFRESH);
  assert.ok(blocked, 'nothing checks staleness when the test gate blocks the commit');
  assert.match(
    blocked[1],
    /always\(\)/,
    'the step runs after a failed hard gate, so without always() it is skipped - '
    + 'which is the one case it exists for',
  );
  assert.match(blocked[1], /steps\.tests\.outcome == 'failure'/);

  // Both of them actually run the check, rather than only warning.
  const body = REFRESH.slice(REFRESH.indexOf('id: staleblocked'));
  assert.match(body, /--check-stale/, 'the blocked-commit step never runs the staleness check');
});

test('the blocked-commit check reads the committed file, not the rebuilt working tree', () => {
  // By the time the test gate fails, the rebuild has already written tonight's
  // prices to data/game.json. Asking THAT file its age answers "fresh" every
  // evening forever: the file the game is serving is the one at HEAD. A check
  // that cannot fail is worse than no check, because it reports a pass.
  const body = REFRESH.slice(
    REFRESH.indexOf('id: staleblocked'),
    REFRESH.indexOf('- name: Refuse to commit anything but'),
  );
  assert.match(body, /git show HEAD:data\/game\.json/, 'it does not read the committed copy');
  assert.match(body, /--check-stale --game/, 'it does not point --check-stale at the committed copy');
  assert.ok(
    !/--check-stale\s*$/m.test(body),
    'it runs a bare --check-stale somewhere, which reads the rebuilt working tree',
  );
});

test('the blocked-commit check is deliberately outside the colour gate', () => {
  // It is not continue-on-error and not in the gate, and both are on purpose:
  // it only ever runs when the hard test gate has already turned the run red,
  // so it has no colour left to add. Listing it in the gate would be worse
  // than useless - the gate's own `if:` has no always(), so on this path it
  // never runs at all, and a reader would think the step was covered.
  assert.ok(
    !DATA_STEPS.includes('staleblocked'),
    'staleblocked is in DATA_STEPS, which would require it in a gate that cannot run on its path',
  );
  assert.ok(
    !gateExpression().includes('staleblocked'),
    'the gate lists staleblocked, but the gate never runs when the test step fails hard',
  );
});
