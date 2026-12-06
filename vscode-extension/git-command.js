const readOnlyGitCommands = new Set(['status', 'diff', 'log', 'branch', 'show', 'ls-files', 'rev-parse']);
const supportedGitCommands = new Set([
  ...readOnlyGitCommands,
  'add', 'commit', 'switch', 'checkout', 'merge', 'rebase', 'cherry-pick',
  'restore', 'pull', 'push', 'fetch', 'tag'
]);
const forbiddenGitOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--exec-path', '--config-env']);

function prepareGitCommand(args) {
  if (!Array.isArray(args) || args.length === 0 || args.some(argument => typeof argument !== 'string')) {
    throw new Error('git_command requires a non-empty args array of strings.');
  }
  const [command, ...options] = args;
  if (!supportedGitCommands.has(command)) {
    throw new Error(`Git command "${command}" is not supported.`);
  }
  if (options.some(option => forbiddenGitOptions.has(option))) {
    throw new Error('Git repository override and configuration options are not permitted.');
  }
  if (command === 'rev-parse' && options.some(option => !['--show-toplevel', '--show-prefix', '--is-inside-work-tree'].includes(option))) {
    throw new Error('git rev-parse is limited to repository location checks.');
  }
  return {
    args: [...args],
    mutating: !readOnlyGitCommands.has(command)
  };
}

module.exports = { prepareGitCommand };
