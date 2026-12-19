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
const DATA_STEPS = [
  'stale', 'rebuild', 'puzzle', 'levelcheck', 'poolcheck', 'weeklycheck', 'crossfetch', 'stalefinal',
];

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

// ------------------------------------------- the data the game is serving

test('every way a run can end without fresh prices still asks how old they are', () => {
  // FOUR PATHS, ONE QUESTION. A run leaves data/game.json as it was when the
  // fetch fails, when the test gate blocks the commit, when the commit guard
  // refuses, or when nothing changed and there was nothing to commit. Each was
  // being covered with a step of its own, which is three chances to miss one -
  // and two of them HAD been missed. `git show HEAD:data/game.json` is fresh
  // when and only when tonight's commit landed, so one step at the end covers
  // all four. This test exists to stop it being narrowed back to a condition.
  const step = /- name: [^\n]*\n\s+id: stalefinal\n\s+if: ([^\n]+)/.exec(REFRESH);
  assert.ok(step, 'nothing asks how old the committed data is');
  assert.equal(
    step[1].trim(),
    'always()',
    'the final staleness check is conditional, so some path to a stale game skips it',
  );
});

test('the final staleness check reads HEAD, not the rebuilt working tree', () => {
  // On the blocked-commit path the rebuild has already written tonight's
  // prices over data/game.json, while the file being served is the one at
  // HEAD. Pointed at the working tree this answers "fresh" every evening
  // forever: a check that cannot fail reports a pass for work it did not do.
  const body = REFRESH.slice(REFRESH.indexOf('id: stalefinal'));
  assert.match(body, /git show HEAD:data\/game\.json/, 'it does not read the committed copy');
  assert.match(body, /--check-stale --game/, 'it does not point --check-stale at the committed copy');
  assert.ok(
    !/--check-stale\s*$/m.test(body),
    'it runs a bare --check-stale somewhere, which reads the rebuilt working tree',
  );
});

test('an evening when nothing changed goes red if the game has gone stale', () => {
  // THE CASE THAT USED TO LOOK GREEN, and the reason the check is in the gate
  // rather than left to annotate. Yahoo serving the same unchanged file for a
  // fortnight fails no step: the fetch works, the rebuild works, the tests
  // pass, and the commit step finds nothing to commit and exits 0. Every other
  // entry below is a success and the run is a tick, while the game quietly
  // rots. stalefinal is the only thing that fails, so the gate has to fire on
  // it alone.
  assert.equal(
    gateFires({ stalefinal: 'failure' }),
    true,
    'a run whose only problem is stale data stays green',
  );
  assert.equal(gateFires({}), false, 'an ordinary evening is supposed to stay green');
});

test('the commit step reports no change rather than failing, which is why the gate is needed', () => {
  // Pinning the other half of the case above: "nothing to commit" is a
  // SUCCESS, deliberately - an evening the market did not move is not a
  // failure. That is exactly why it cannot be the thing that catches a stale
  // game, and why stalefinal reads HEAD instead of watching for a commit.
  const start = REFRESH.indexOf('- name: Commit, if the data changed');
  assert.notEqual(start, -1, 'there is no commit step');
  const next = REFRESH.indexOf('\n      - name: ', start + 1);
  const body = REFRESH.slice(start, next === -1 ? undefined : next);
  assert.match(body, /No change: prices and puzzles are both unchanged/);
  assert.match(body, /exit 0/, 'an unchanged evening is supposed to succeed, not fail');
});
