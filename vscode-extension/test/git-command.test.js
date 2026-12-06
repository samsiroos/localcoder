const assert = require('node:assert/strict');
const test = require('node:test');
const { prepareGitCommand } = require('../git-command');

test('allows read-only Git inspection without mutation approval', () => {
  assert.deepEqual(prepareGitCommand(['status', '--short', '--branch']), {
    args: ['status', '--short', '--branch'],
    mutating: false
  });
  assert.equal(prepareGitCommand(['diff', '--stat']).mutating, false);
});

test('marks repository-changing Git operations for explicit approval', () => {
  for (const command of ['add', 'commit', 'push', 'pull', 'switch']) {
    assert.equal(prepareGitCommand([command]).mutating, true);
  }
});

test('rejects unsupported Git commands and repository override flags', () => {
  assert.throws(() => prepareGitCommand(['clean', '-fd']), /not supported/);
  assert.throws(() => prepareGitCommand(['status', '-C', '..']), /override/);
  assert.throws(() => prepareGitCommand(['rev-parse', '--git-dir']), /override|limited/);
  assert.throws(() => prepareGitCommand('status'), /args array/);
});
