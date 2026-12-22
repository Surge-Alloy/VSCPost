import assert from 'node:assert/strict';
import test from 'node:test';
import {projectLineEndings} from '../src/lineEndings';

test('projects mixed line endings with source offsets and leaves literal slashes alone', () => {
  const view = projectLineEndings('a\r\nb\rc\\n\n');
  assert.deepEqual(view.segments, [
    {kind: 'text', text: 'a', sourceStart: 0, sourceEnd: 1},
    {kind: 'ending', ending: 'crlf', sourceStart: 1, sourceEnd: 3},
    {kind: 'text', text: 'b', sourceStart: 3, sourceEnd: 4},
    {kind: 'ending', ending: 'cr', sourceStart: 4, sourceEnd: 5},
    {kind: 'text', text: 'c\\n', sourceStart: 5, sourceEnd: 8},
    {kind: 'ending', ending: 'lf', sourceStart: 8, sourceEnd: 9},
  ]);
  assert.equal(view.boundaryUnknown, false);
});

test('handles empty text, missing final newline and consecutive trailing blank lines', () => {
  assert.deepEqual(projectLineEndings('').segments, []);
  assert.deepEqual(projectLineEndings('plain').segments, [
    {kind: 'text', text: 'plain', sourceStart: 0, sourceEnd: 5},
  ]);
  assert.deepEqual(projectLineEndings('x\n\n').segments, [
    {kind: 'text', text: 'x', sourceStart: 0, sourceEnd: 1},
    {kind: 'ending', ending: 'lf', sourceStart: 1, sourceEnd: 2},
    {kind: 'ending', ending: 'lf', sourceStart: 2, sourceEnd: 3},
  ]);
});

test('does not assert the pairing of a CR at a truncated preview boundary', () => {
  const view = projectLineEndings('body\r', true);
  assert.equal(view.boundaryUnknown, true);
  assert.deepEqual(view.segments, [
    {kind: 'text', text: 'body', sourceStart: 0, sourceEnd: 4},
  ]);
  assert.equal(projectLineEndings('body\r', false).segments.at(-1)?.kind, 'ending');
});
