function cloudToolCallContent(choice, supportedTools) {
  const toolCalls = choice?.message?.tool_calls;
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
  const call = toolCalls[0];
  const name = call?.function?.name;
  const toolAliases = {
    list_dir: 'list_files',
    list_directory: 'list_files',
    list_directory_contents: 'list_files',
    workspace_tree: 'list_files',
    'git-workflow:git_status': 'git_command',
    git_status: 'git_command'
  };
  const normalizedName = String(name || '').trim().toLowerCase();
  let tool = toolAliases[normalizedName] || name;
  let args = call?.function?.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  if (!args || typeof args !== 'object') args = {};
  if (Array.isArray(args)) {
    throw new Error(`Cloud AI returned invalid arguments for ${name}; expected a JSON object.`);
  }
  const namespaced = normalizeNamespacedPayload(normalizedName, args, name);
  if (namespaced) {
    tool = namespaced.tool;
    args = namespaced.args;
  }
  if (!supportedTools.includes(tool)) {
    throw new Error(`Cloud AI requested unsupported tool "${name || '(missing name)'}".`);
  }
  if (typeof call?.function?.arguments === 'string') {
    try { JSON.parse(call.function.arguments); }
    catch { throw new Error(`Cloud AI returned invalid JSON arguments for ${name}.`); }
  }
  if (tool === 'git_command' && normalizedName.endsWith('git_status')) {
    args = { args: ['status', '--short', '--branch'] };
  }
  if (tool === 'list_files' && typeof args.path !== 'string') {
    const directory = args.directory ?? args.directory_path ?? args.folder ?? args.dir;
    if (typeof directory === 'string') args = { ...args, path: directory };
  }
  return JSON.stringify({ name: tool, arguments: args });
}

function normalizeNamespacedPayload(normalizedName, args, originalName = '') {
  const original = String(originalName || normalizedName).trim();
  const colon = original.indexOf(':');
  if (colon < 0) return null;
  const namespace = original.slice(0, colon).replace(/\\/g, '/');
  let suffix = original.slice(colon + 1).trim().replace(/\\/g, '/');
  const suffixAliases = {
    git_status: 'git_command',
    gitstatus: 'git_command',
    readfile: 'read_file',
    listdir: 'list_files',
    listdirectory: 'list_files',
    listdirectorycontents: 'list_files',
    workspacetree: 'list_files'
  };
  const baseSuffix = suffix.replace(/[^a-z0-9/_.-]/gi, '').toLowerCase();
  const aliasTool = suffixAliases[baseSuffix];
  if (aliasTool) {
    if (aliasTool === 'git_command') return { tool: aliasTool, args: { args: ['status', '--short', '--branch'] } };
    if (aliasTool === 'read_file') return { tool: aliasTool, args };
    return { tool: aliasTool, args };
  }
  if (/\.(?:csproj|slnx?|fsproj|vbproj|json|md|txt|cs|cshtml|css|js|tsx?|jsx?|html?)$/i.test(suffix)) {
    const originalNamespace = namespace.split('/').pop();
    const path = suffix.includes('/') ? suffix : `${originalNamespace}/${suffix}`;
    return { tool: 'read_file', args: { ...args, path } };
  }
  return null;
}

function buildMalformedFunctionFallback(messages) {
  const systems = messages.filter(message => message?.role === 'system');
  const conversation = messages.filter(message => message?.role !== 'system').slice(-12);
  return [
    ...systems,
    {
      role: 'system',
      content: 'Text-only fallback mode: native function calling is disabled. Do not emit tool_calls, function calls, provider-native tool names, or Markdown fences. Answer with plain text, or emit exactly one LocalCoder JSON tool object only when the AGENT_PROMPT requires a tool. Valid tools use names such as read_file, list_files, search, write_file, ask_user, git_command, or project_command.'
    },
    ...conversation
  ];
}

function normalizeLocalCoderToolPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rawName = value.tool ?? value.name ?? value.function?.name ?? value.tool_calls?.[0]?.function?.name;
  if (typeof rawName !== 'string') return null;
  const normalizedName = rawName.trim().toLowerCase();
  const aliases = {
    list_dir: 'list_files',
    list_directory: 'list_files',
    list_directory_contents: 'list_files',
    workspace_tree: 'list_files',
    'git-workflow:git_status': 'git_command',
    git_status: 'git_command'
  };
  const tool = aliases[normalizedName] || normalizedName;
  let args = value.parameters ?? value.arguments ?? value.input
    ?? value.function?.arguments ?? value.tool_calls?.[0]?.function?.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
  const namespaced = normalizeNamespacedPayload(normalizedName, args, rawName);
  if (namespaced) {
    return { tool: namespaced.tool, ...namespaced.args };
  }
  if (tool === 'git_command' && normalizedName.endsWith('git_status')) {
    args = { ...args, args: ['status', '--short', '--branch'] };
  }
  if (tool === 'git_command' && !Array.isArray(args.args)) {
    return { tool, args: [] };
  }
  if (tool === 'list_files' && typeof args.path !== 'string') {
    const directory = args.directory ?? args.directory_path ?? args.folder ?? args.dir;
    if (typeof directory === 'string') args = { ...args, path: directory };
  }
  return { tool, ...args };
}

module.exports = { cloudToolCallContent, buildMalformedFunctionFallback, normalizeLocalCoderToolPayload };
