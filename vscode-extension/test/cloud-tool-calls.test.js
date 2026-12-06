const assert = require('node:assert/strict');
const test = require('node:test');
const { cloudToolCallContent, buildMalformedFunctionFallback, normalizeLocalCoderToolPayload } = require('../cloud-tool-calls');

const supportedTools = ['read_file', 'list_files', 'search', 'write_file', 'ask_user', 'git_command'];

test('normalizes workspace_tree to the workspace-restricted list_files tool', () => {
  const choice = {
    message: {
      tool_calls: [{
        function: {
          name: 'workspace_tree',
          arguments: '{"path":"src"}'
        }
      }]
    }
  };

  assert.equal(cloudToolCallContent(choice, supportedTools),
    '{"name":"list_files","arguments":{"path":"src"}}');
});

test('retains existing list-directory aliases and directory argument compatibility', () => {
  for (const name of ['list_dir', 'list_directory', 'list_directory_contents']) {
    const choice = {
      message: {
        tool_calls: [{
          function: {
            name,
            arguments: { directory: 'src' }
          }
        }]
      }
    };

    assert.equal(cloudToolCallContent(choice, supportedTools),
      '{"name":"list_files","arguments":{"directory":"src","path":"src"}}');
  }
});

test('normalizes namespaced git_status calls to a safe workspace status command', () => {
  const choice = {
    message: {
      tool_calls: [{
        function: {
          name: 'git-workflow:git_status ',
          arguments: '{}'
        }
      }]
    }
  };

  assert.equal(cloudToolCallContent(choice, supportedTools),
    '{"name":"git_command","arguments":{"args":["status","--short","--branch"]}}');
});

test('rejects unknown cloud tools and malformed arguments', () => {
  const choice = name => ({
    message: { tool_calls: [{ function: { name, arguments: '{}' } }] }
  });

  assert.throws(() => cloudToolCallContent(choice('workspace_tree_extra'), supportedTools),
    /unsupported tool/);
  assert.throws(() => cloudToolCallContent(choice('workspace_tree'), ['read_file']),
    /unsupported tool/);
  assert.throws(() => cloudToolCallContent({
    message: { tool_calls: [{ function: { name: 'workspace_tree', arguments: '[]' } }] }
  }, supportedTools), /expected a JSON object/);
});

test('builds a text-only retry that preserves context and disables native tool calls', () => {
  const messages = [
    { role: 'system', content: 'LocalCoder instructions' },
    { role: 'user', content: 'Create a file' },
    { role: 'assistant', content: 'I will inspect the workspace.' },
    { role: 'user', content: 'Continue' }
  ];
  const fallback = buildMalformedFunctionFallback(messages);
  assert.equal(fallback.filter(message => message.role === 'system').length, 2);
  assert.match(fallback[1].content, /native function calling is disabled/i);
  assert.equal(fallback.at(-1).content, 'Continue');
});

test('normalizes provider JSON name/parameters payloads', () => {
  assert.deepEqual(normalizeLocalCoderToolPayload({
    name: 'read_file',
    parameters: { path: 'src/App.cs' }
  }), { tool: 'read_file', path: 'src/App.cs' });
  assert.deepEqual(normalizeLocalCoderToolPayload({
    name: 'list_dir',
    parameters: {}
  }), { tool: 'list_files' });
  assert.deepEqual(normalizeLocalCoderToolPayload({
    name: 'git_command',
    parameters: { args: ['status', '--short'] }
  }), { tool: 'git_command', args: ['status', '--short'] });
});

test('preserves structured clarification questions and selectable options', () => {
  const payload = {
    name: 'ask_user',
    parameters: {
      question: 'Which documentation format should I use?',
      options: ['API reference', 'Architecture overview']
    }
  };
  assert.deepEqual(normalizeLocalCoderToolPayload(payload), {
    tool: 'ask_user',
    question: 'Which documentation format should I use?',
    options: ['API reference', 'Architecture overview']
  });
  assert.equal(cloudToolCallContent({
    message: {
      tool_calls: [{
        function: {
          name: 'ask_user',
          arguments: JSON.stringify(payload.parameters)
        }
      }]
    }
  }, supportedTools), JSON.stringify({ name: 'ask_user', arguments: payload.parameters }));
});

test('normalizes namespaced project file names to workspace-relative read_file paths', () => {
  const choice = name => ({
    message: {
      tool_calls: [{
        function: {
          name,
          arguments: '{}'
        }
      }]
    }
  });

  assert.equal(cloudToolCallContent(choice('AronaScada.Application:AronaScada.Application.csproj'), [...supportedTools, 'read_file']),
    '{"name":"read_file","arguments":{"path":"AronaScada.Application/AronaScada.Application.csproj"}}');
  assert.equal(cloudToolCallContent(choice('AronaScada.Domain:Users/User.cs'), [...supportedTools, 'read_file']),
    '{"name":"read_file","arguments":{"path":"Users/User.cs"}}');
});
