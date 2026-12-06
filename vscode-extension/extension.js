'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { cloudToolCallContent, buildMalformedFunctionFallback, normalizeLocalCoderToolPayload } = require('./cloud-tool-calls');
const { prepareGitCommand } = require('./git-command');
const { inferMarkdownFilePath, extractGeneratedMarkdown } = require('./file-generation');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const changeHistory = new Map();
const runningApps = new Map();
let browserSession;
let visibleBrowserSession;
const browserPages = new Map();
const previewServers = new Map();
const browserProfiles = {
  desktop: { width: 1440, height: 900, isMobile: false },
  tablet: { width: 768, height: 1024, isMobile: true },
  mobile: { width: 390, height: 844, isMobile: true }
};
const PRIVATE_BROWSER_TOOLS = [
  { url: 'https://itools4u.com/imagetools/imagecompressor/', matches: /\bimage\s*compressor\b|\bimage\s*compress\s+(?:(?:all|the|that|this|these)\s+)*(?:images?|image\s+files?)\b|\bcompress(?:ing|ion)?\s+(?:(?:all|the|that|this|these)\s+)*(?:images?|image\s+files?)\b/i },
  { url: 'https://itools4u.com/imagetools/base64/', matches: /\b(?:use|open|launch|show)\b.{0,25}\bbase64\b|\b(?:encode|decode|convert)\b.{0,30}\bbase64\b/i },
  { url: 'https://itools4u.com/media/recorder/', matches: /\bmedia\s+recorder\b|\b(?:record|recording)\b.{0,30}\b(?:audio|voice|video|media)\b|\b(?:audio|voice|video|media)\b.{0,30}\b(?:record|recording|recorder)\b/i },
  { url: 'https://itools4u.com/media/voiceconvertor/', matches: /\bvoice\s*convertor\b|\b(?:convert|change|transform)\b.{0,30}\b(?:voice|audio|speech)\b|\b(?:voice|audio|speech)\b.{0,30}\b(?:convert|converter|convertor|conversion)\b/i },
  { url: 'https://itools4u.com/media/SoundEditor/', matches: /\bsound\s*editor\b|\b(?:edit|trim|cut|join|merge)\b.{0,30}\b(?:sound|audio)\b|\b(?:sound|audio)\b.{0,30}\b(?:edit|editor|trim|cut)\b/i },
  { url: 'https://itools4u.com/imagetools/backgroundremover/', matches: /\b(?:remove|erase)\b.{0,30}\b(?:image\s+)?background\b|\bbackground\s+(?:remover|removal)\b/i },
  { url: 'https://itools4u.com/imagetools/pngtoico/', matches: /\b(?:png\s+to\s+ico|create|make|convert)\b.{0,30}\bico\b/i },
  { url: 'https://itools4u.com/imagetools/imageconvertor/', matches: /\b(?:convert|change)\b.{0,30}\bimage\b|\bimage\s+(?:convert|converter|conversion)\b/i },
  { url: 'https://itools4u.com/text/markdown/', matches: /\b(?:edit|format|preview)\b.{0,30}\bmarkdown\b|\bmarkdown\s+(?:editor|edit)\b/i }
];

function makeChange(filePath, before, after, kind) {
  const beforeLines = before ? before.split(/\r?\n/) : [];
  const afterLines = after ? after.split(/\r?\n/) : [];
  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < beforeLines.length - prefix && suffix < afterLines.length - prefix && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]) suffix++;
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const preview = [
    ...removed.slice(0, 80).map(line => `- ${line}`),
    ...added.slice(0, 80).map(line => `+ ${line}`)
  ];
  if (removed.length + added.length > 160) preview.push('… diff preview truncated; open the full diff to inspect everything');
  const change = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    path: filePath, kind, before, after,
    removed: removed.length, added: added.length,
    preview: preview.join('\n') || '(no textual difference)'
  };
  changeHistory.set(change.id, change);
  return change;
}

class SnapshotProvider {
  provideTextDocumentContent(uri) {
    const id = uri.path.split('/').filter(Boolean)[0];
    const change = changeHistory.get(id);
    if (!change) return 'Snapshot is no longer available.';
    return uri.scheme === 'localcoder-before' ? change.before : change.after;
  }
}

function snapshotUri(scheme, change) {
  return vscode.Uri.from({ scheme, path: `/${change.id}/${path.basename(change.path)}` });
}

const AGENT_PROMPT = `You are LocalCoder, an autonomous coding agent inside VS Code.
You may inspect and change the open workspace using tools. Be concise and preserve existing code.
For workspace changes, find concrete paths, read each existing target, and write complete files. Do not print proposed content instead of editing; preserve unrelated content and report only verified operations.
For clarification questions, call ask_user with a concise question and 2-5 concrete options. LocalCoder will offer those choices plus an "Other" option for a typed answer. Do not ask clarification questions only as plain prose.
When asked to create a Markdown/documentation file without a filename, use TECHNICAL_DOCUMENTATION.md for technical documentation or DOCUMENTATION.md otherwise. Put the complete document in write_file; do not only print a fenced document in chat.
Before changing, renaming, or deleting an existing file, you MUST call read_file for that exact path during the current request.
write_file always replaces the whole file, so its content must contain the complete final file. The tools insert and append do not exist.
Use git_command with an args array that contains only the Git arguments (for example ["status", "--short", "--branch"]) to inspect Git state or make Git changes. Supported subcommands are status, diff, log, branch, show, ls-files, rev-parse, add, commit, switch, checkout, merge, rebase, cherry-pick, restore, pull, push, fetch, and tag. Commands run at the repository root only when it is inside the open workspace; every Git mutation requires user confirmation. Never use repository override/configuration flags or run Git operations the user did not request.
Paths shown in tool documentation are examples. Never use literal placeholders such as relative/path, path/to/file, or optional/relative/directory. Choose a concrete filename based on the user's request.
The open workspace is the only location available to file tools. Resolve all relative paths from the workspace root and reject every path outside it, including paths in the LocalCoder installation or extension folders. Create new applications and projects inside the open workspace, using workspace-relative paths and workspace-root project commands.
For a request to create an application, implement the complete requested project across all required files; do not stop after creating only the entry point. Continue using tool calls until the requested files are created and any requested build/validation is complete, or report the specific blocker.
For .NET creation, first check the SDK; install if missing and recheck. Then scaffold with project_command (action "create", template in args), implement all requested files, and build before claiming success. Never hand-write a substitute .csproj. Inspect project directories with list_files, never read_file or delete a directory. Do not use browser tools during .NET creation unless requested. Avoid changing only Program.cs unless a single file was requested.
For existing .NET projects, inspect the .sln/.csproj, build the intended project, fix errors, and run only after a successful build. For Docker, inspect its build/compose configuration, build before running, pass required options, and report only verified results.
Before implementing a feature, inspect its entry point and package/configuration files to identify the runtime. Browser JavaScript cannot use Node.js modules or write arbitrary local files; use a download, browser storage, or backend as appropriate.
When you need a tool, respond with ONLY one valid JSON object. Do not use Markdown fences and do not add explanation:
{"tool":"read_file","path":"relative/path"}
{"tool":"list_files","path":"relative/directory"}
{"tool":"search","query":"text","path":"optional/relative/directory"}
{"tool":"ask_user","question":"Which option should I use?","options":["Option A","Option B"]}
{"tool":"write_file","path":"relative/path","content":"complete new file content"}
{"tool":"delete_file","path":"relative/path"}
{"tool":"rename_file","path":"current/relative/path","newPath":"new/relative/path"}
{"tool":"start_app","runtime":"node|python|dotnet","entry":"relative/path","args":[]}
{"tool":"stop_app","processId":12345}
{"tool":"project_command","ecosystem":"dotnet|node|react|docker","action":"check-sdk|install-sdk|create|run|build|publish","path":"relative/project/directory","args":[]}
{"tool":"open_url","url":"https://example.com"}
{"tool":"open_local_file","path":"profile.html"}
{"tool":"browser_screenshot","url":"https://example.com","profile":"desktop|tablet|mobile","fullPage":true}
{"tool":"browser_inspect","url":"https://example.com","selector":"optional CSS selector"}
{"tool":"browser_action","url":"https://example.com","action":"click|fill|hover|upload|download","selector":"CSS selector","value":"text for fill","path":"workspace/file path for upload or download","visible":true}
{"tool":"browser_set_css","url":"https://example.com","selector":"CSS selector","css":"color: red; display: block"}
{"tool":"http_request","method":"GET|POST|PUT|PATCH|PUSH|DELETE","url":"https://api.example.com/items","headers":{"content-type":"application/json"},"body":"optional request body"}
{"tool":"download_file","url":"https://example.com/file.zip","path":"downloads/file.zip"}
For create/edit operations, prefer this delimiter format because code does not need JSON escaping:
<write_file path="relative/path">
complete file content
</write_file>
For reading, this XML form is also accepted: <read_file path="relative/path"/>
When the task is complete, answer normally with a brief summary. Never print the labels "Tool call:" or "Tool result:" and never invent tool results or claim a file changed unless a real tool result confirmed it.`;

let activeApiUrl = '';
function apiUrls() {
  const configured = vscode.workspace.getConfiguration('localcoder').get('apiUrl', 'http://127.0.0.1:11436').replace(/\/$/, '');
  return [...new Set([activeApiUrl, configured, 'http://127.0.0.1:11436'].filter(Boolean))];
}
async function api(route, options = {}) {
  let lastError;
  const { timeoutMs, signal, ...fetchOptions } = options;
  const requestTimeout = timeoutMs ?? (route === '/api/chat' ? 300000 : 5000);
  for (const base of apiUrls()) {
    try {
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]) : AbortSignal.timeout(requestTimeout);
      const response = await fetch(base + route, { ...fetchOptions, headers: { 'content-type': 'application/json', ...(fetchOptions.headers || {}) }, signal: requestSignal });
      const text = await response.text(); let data;
      try { data = JSON.parse(text); } catch { data = { error: text }; }
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      activeApiUrl = base;
      return data;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error?.name === 'TimeoutError'
        ? new Error(`Local model request timed out after ${Math.round(requestTimeout / 1000)} seconds`)
        : error;
    }
  }
  throw lastError || new Error('LocalCoder API is unavailable');
}
async function exists(file) { try { await fs.access(file); return true; } catch { return false; } }
async function findAppRoot(context) {
  const configured = vscode.workspace.getConfiguration('localcoder').get('appPath', '').trim();
  const candidates = [
    configured,
    path.resolve(context.extensionPath, '..'),
    ...(vscode.workspace.workspaceFolders || []).map(folder => folder.uri.fsPath)
  ].filter(Boolean);
  for (const candidate of candidates) if (await exists(path.join(candidate, 'server', 'index.js'))) return candidate;
  throw new Error('Cannot find LocalCoder server. Set localcoder.appPath to the LocalCoder folder.');
}
async function ensureLocalCoder(context) {
  let status;
  let modelStartError = '';
  try { status = await api('/api/status'); } catch { /* start the bundled service */ }
  if (!status) {
    const root = await findAppRoot(context);
    const child = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
      cwd: root, detached: true, windowsHide: true, stdio: 'ignore'
    });
    child.unref();
  }
  for (let i = 0; i < 45; i++) {
    try {
      status = await api('/api/status');
      if (status.ready) return status;
      if (!status.running) {
        try { await api('/api/model/load', { method: 'POST', body: '{}' }); }
        catch (error) {
          if (!String(error.message).includes('already running')) {
            modelStartError = error.message;
            break;
          }
        }
      }
    } catch { /* still starting */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (status && !status.running) {
    throw new Error(`The LocalCoder service started, but llama-server is not running. Run start-localcoder.bat to download the default model and start the server.${modelStartError ? ` ${modelStartError}` : ''}`);
  }
  if (status) return status;
  throw new Error('LocalCoder did not start. Check that Node.js is installed and localcoder.appPath is correct.');
}
function workspaceRoot() {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error('Open a workspace folder first');
  return folder.uri.fsPath;
}
function safePath(relative = '.') {
  const root = workspaceRoot();
  const result = path.resolve(root, String(relative).replace(/^[\\/]+/, ''));
  const rel = path.relative(root, result);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Path is outside the workspace');
  return result;
}
function isWithinPath(directory, target) {
  const relative = path.relative(directory, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
function safeSkillName(name) {
  const clean = String(name || '').trim().replace(/[^a-zA-Z0-9_-]/g, '-');
  if (!clean) throw new Error('Skill name is required');
  return clean;
}
function explicitOpenUrl(text) {
  if (!/\b(?:open|browse|visit|navigate)\b/i.test(text)) return '';
  const match = /https?:\/\/[^\s<>"'`]+/i.exec(text);
  return match ? match[0].replace(/[),.;!?]+$/, '') : '';
}
function requestedPrivateToolUrl(text) {
  return PRIVATE_BROWSER_TOOLS.find(tool => tool.matches.test(String(text)))?.url || '';
}
function requestedScreenshotProfile(text) {
  if (!/\b(?:screen\s*shot|capture)\b/i.test(text)) return '';
  if (/\bmobile\b/i.test(text)) return 'mobile';
  if (/\btablet\b/i.test(text)) return 'tablet';
  return 'desktop';
}
function requestedBackgroundColor(text) {
  const match = /\bbackground(?:\s+color)?(?:\s+to)?\s+(#[0-9a-f]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|[a-z]+)\b/i.exec(text);
  return match ? match[1] : '';
}
function isPlaceholderPath(value) {
  return /^(?:relative\/path|path\/to\/(?:file|directory)|optional\/relative\/directory)$/i.test(String(value || '').replace(/\\/g, '/'));
}
function inferredCreatePath(request, content) {
  const explicit = /(?:^|\s)([a-zA-Z0-9_.-]+\.(?:html?|css|jsx?|tsx?|json|md|txt|xml|ya?ml|py|cs|java|go|rs|php|sql))(?:\s|$)/i.exec(request);
  if (explicit) return explicit[1];
  const markdownPath = inferMarkdownFilePath(request, content);
  if (markdownPath) return markdownPath;
  if (/\bprofile\b/i.test(request) && /\bhtml?\b/i.test(request)) return 'profile.html';
  if (/\b(?:home\s?page|landing\s?page)\b/i.test(request) && /\bhtml?\b/i.test(request)) return 'index.html';
  if (/\bhtml?\b/i.test(request) || /^\s*<!doctype html/i.test(String(content || ''))) return 'index.html';
  return '';
}
function requestedLocalBrowserFile(text) {
  if (!/\bopen\b/i.test(text) || !/\b(?:local|internal)\s+browser\b/i.test(text)) return '';
  const match = /(?:^|\s)([a-zA-Z0-9_./\\-]+\.(?:html?|svg|xml|txt|json))(?:\s|$)/i.exec(text);
  return match ? match[1].replace(/\\/g, '/') : '';
}
function generatedFileContent(request, answer) {
  if (!/\b(?:create|make|add|generate|write|update|edit|modify|change|use|apply)\b/i.test(request)) return '';
  if (!inferredCreatePath(request, answer)) return '';
  const markdown = extractGeneratedMarkdown(request, answer);
  if (markdown) return markdown;
  const blocks = [...String(answer || '').matchAll(/```[^\r\n]*\r?\n([\s\S]*?)```/g)].map(match => match[1].replace(/\r?\n$/, ''));
  return blocks.sort((left, right) => right.length - left.length)[0] || '';
}
async function openMarkdown(file, initialContent) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (!(await exists(file))) await fs.writeFile(file, initialContent, 'utf8');
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  await vscode.window.showTextDocument(document, { preview: false });
}
async function markdownFiles(directory) {
  try { return (await fs.readdir(directory)).filter(name => name.toLowerCase().endsWith('.md')).sort(); }
  catch { return []; }
}
const SUPPORTED_TOOLS = ['read_file', 'list_files', 'search', 'write_file', 'delete_file', 'rename_file', 'start_app', 'stop_app', 'project_command', 'git_command', 'ask_user', 'open_url', 'open_local_file', 'browser_screenshot', 'browser_inspect', 'browser_action', 'browser_set_css', 'http_request', 'download_file'];

function parseTool(text) {
  const raw = String(text).trim();
  const simpleXml = /<(read_file|list_files|delete_file|rename_file|open_url|open_local_file|browser_screenshot|browser_inspect|browser_action|browser_set_css|download_file)\s+([^>]*)\s*\/?>/i.exec(raw);
  if (simpleXml) {
    const tool = simpleXml[1].toLowerCase();
    const attributes = {}; for (const match of simpleXml[2].matchAll(/(\w+)=(['"])(.*?)\2/g)) attributes[match[1]] = match[3];
    if (attributes.path || attributes.newPath || attributes.url) return { tool, ...(attributes.path ? { path: attributes.path } : {}), ...(attributes.newPath ? { newPath: attributes.newPath } : {}), ...(attributes.url ? { url: attributes.url } : {}) };
  }
  const searchXml = /<search\s+query=(['"])(.*?)\1(?:\s+path=(['"])(.*?)\3)?\s*\/?>/i.exec(raw);
  if (searchXml) return { tool: 'search', query: searchXml[2], ...(searchXml[4] ? { path: searchXml[4] } : {}) };
  const block = /<write_file\s+path=(['"])(.*?)\1\s*>([\s\S]*?)<\/write_file>/i.exec(raw);
  if (block) return { tool: 'write_file', path: block[2], content: block[3].replace(/^\r?\n|\r?\n$/g, '') };
  const candidates = [raw];
  for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(match[1].trim());
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    for (const version of [candidate, repairJson(candidate)]) {
      try {
        const value = JSON.parse(version);
        if (value && typeof value === 'object') {
          if (typeof value.tool === 'string') {
            if (value.tool.trim().toLowerCase() === 'git_status') return { tool: 'git_command', args: ['status', '--short', '--branch'] };
            return value;
          }
          const parameterPayload = normalizeLocalCoderToolPayload(value);
          if (parameterPayload?.tool && SUPPORTED_TOOLS.includes(parameterPayload.tool)) return parameterPayload;
          const functionCall = value.function || value.tool_calls?.[0]?.function;
          const inferredName = value.name || functionCall?.name;
          const inferredArguments = value.arguments || functionCall?.arguments;
          if (SUPPORTED_TOOLS.includes(inferredName)) {
            let args = inferredArguments;
            if (typeof args === 'string') { try { args = JSON.parse(repairJson(args)); } catch { args = {}; } }
            return { tool: inferredName, ...(args && typeof args === 'object' ? args : {}) };
          }
          if (typeof value.path === 'string' && typeof value.content === 'string') return { tool: 'write_file', path: value.path, content: value.content };
        }
      } catch { /* try the next representation */ }
    }
  }
  return parseLooseTool(raw);
}
function repairJson(text) {
  let result = ''; let inString = false; let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (!inString) {
      if (char === '"') inString = true;
      result += char;
      continue;
    }
    if (escaped) { result += char; escaped = false; continue; }
    if (char === '\\') {
      const next = text[i + 1];
      if ('"\\/bfnrtu'.includes(next || '')) { result += char; escaped = true; }
      else result += '\\\\';
      continue;
    }
    if (char === '"') { inString = false; result += char; continue; }
    if (char === '\n') { result += '\\n'; continue; }
    if (char === '\r') { result += '\\r'; continue; }
    if (char === '\t') { result += '\\t'; continue; }
    result += char;
  }
  return result.replace(/,\s*([}\]])/g, '$1');
}
function looseString(text, key) {
  const start = new RegExp(`["']${key}["']\\s*:\\s*(["'\\x60])`, 'i').exec(text);
  if (!start) return undefined;
  const quote = start[1]; const offset = start.index + start[0].length;
  let value = ''; let escaped = false;
  for (let i = offset; i < text.length; i++) {
    const char = text[i];
    if (escaped) { value += `\\${char}`; escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === quote && /^\s*(?:,|})/.test(text.slice(i + 1))) {
      try { return JSON.parse(`"${repairJson(value).replace(/"/g, '\\"')}"`); }
      catch { return value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\'); }
    }
    value += char;
  }
  return undefined;
}
function parseLooseTool(text) {
  const tool = looseString(text, 'tool') || /["']tool["']\s*:\s*["']([^"']+)["']/i.exec(text)?.[1];
  if (tool?.trim().toLowerCase() === 'git_status') return { tool: 'git_command', args: ['status', '--short', '--branch'] };
  if (!tool || !SUPPORTED_TOOLS.includes(tool)) return null;
  const value = { tool };
  for (const key of ['path', 'query', 'question', 'options', 'content', 'newPath', 'url', 'method', 'action', 'runtime', 'entry', 'selector', 'value', 'css', 'ecosystem', 'body', 'profile', 'args']) {
    const field = looseString(text, key);
    if (field !== undefined) value[key] = field;
  }
  if (value.options === undefined) {
    const optionsMatch = /["']options["']\s*:\s*\[([\s\S]*?)\]/i.exec(text);
    if (optionsMatch) value.options = [...optionsMatch[1].matchAll(/["']((?:\\.|[^"'\\])*)["']/g)]
      .map(match => decodeLooseString(match[1]));
  }
  if (tool === 'write_file' && value.content === undefined) {
    const marker = /["']content["']\s*:\s*["'`]/i.exec(text);
    const finalBrace = text.lastIndexOf('}');
    const finalQuote = text.lastIndexOf('"', finalBrace);
    if (marker && finalQuote >= marker.index + marker[0].length) {
      value.content = decodeLooseString(text.slice(marker.index + marker[0].length, finalQuote));
    }
  }
  if (tool === 'write_file' && (typeof value.path !== 'string' || typeof value.content !== 'string')) return null;
  if (tool === 'rename_file' && (typeof value.path !== 'string' || typeof value.newPath !== 'string')) return null;
  return value;
}
function decodeLooseString(value) {
  return value
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}
function resemblesToolCall(text) {
  return /["']tool["']\s*:\s*["'][^"']+["']/i.test(String(text)) || /\bTool (?:call|result):/i.test(String(text)) || /<(?:read_file|list_files|search|write_file|delete_file)\b/i.test(String(text));
}
function fabricatedToolTranscript(text) {
  const value = String(text);
  return /\bTool (?:call|result):/i.test(value) || /["']tool["']\s*:\s*["'](?:insert|append|replace|edit_file)["']/i.test(value);
}
function fitChatMessages(messages, maxCharacters = 24000) {
  const systems = messages.filter(message => message.role === 'system');
  const primaryLimit = Math.min(7000, Math.floor(maxCharacters * 0.35));
  const extraLimit = Math.min(6000, Math.floor(maxCharacters * 0.25));
  const primarySystem = String(systems[0]?.content || '').slice(0, primaryLimit);
  const extraSystem = systems.slice(1).map(message => String(message.content || '')).join('\n\n').slice(0, extraLimit);
  const result = [{ role: 'system', content: primarySystem }];
  if (extraSystem) result.push({ role: 'system', content: extraSystem });
  let remaining = Math.max(1200, maxCharacters - primarySystem.length - extraSystem.length);
  const selected = [];
  const conversation = messages.filter(message => message.role !== 'system');
  for (let index = conversation.length - 1; index >= 0 && remaining > 0; index--) {
    const message = conversation[index];
    let content = String(message.content || '');
    // Tool requests can contain an entire file and consume the small local model's
    // context. Its verified result is retained in the following user message.
    if (message.role === 'assistant' && resemblesToolCall(content)) continue;
    if (content.length > Math.min(6000, remaining)) content = content.slice(0, Math.min(6000, remaining)) + '\n[truncated]';
    if (content.length > remaining && selected.length) break;
    selected.unshift({ role: message.role, content });
    remaining -= content.length;
  }
  return [...result, ...selected];
}
async function collectFiles(dir, root, result, limit = 500) {
  if (result.length >= limit) return;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (result.length >= limit) break;
    if (['.git', 'node_modules', 'dist', 'bin', 'obj'].includes(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await collectFiles(full, root, result, limit); else result.push(path.relative(root, full));
  }
}
async function approve(label) {
  if (vscode.workspace.getConfiguration('localcoder').get('agent.autoApproveEdits', false)) return true;
  return (await vscode.window.showWarningMessage(label, { modal: true }, 'Apply')) === 'Apply';
}

function cleanTerminalOutput(value) {
  return String(value || '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
    .trim();
}

async function visibleTerminalCommand(executable, args, cwd, label, detach = false) {
  const terminal = vscode.window.createTerminal({ name: `LocalCoder: ${label}`, cwd });
  terminal.show(true);
  let integration = terminal.shellIntegration;
  if (!integration) {
    integration = await new Promise(resolve => {
      const timeout = setTimeout(() => { subscription.dispose(); resolve(undefined); }, 5000);
      const subscription = vscode.window.onDidChangeTerminalShellIntegration(event => {
        if (event.terminal !== terminal) return;
        clearTimeout(timeout); subscription.dispose(); resolve(event.shellIntegration);
      });
    });
  }
  if (!integration) {
    terminal.dispose();
    return { error: new Error('VS Code terminal shell integration is unavailable. Enable terminal shell integration and retry.') };
  }
  const execution = integration.executeCommand(executable, args);
  const output = [];
  const reader = (async () => {
    for await (const data of execution.read()) {
      output.push(String(data));
      if (output.join('').length > 40000) output.shift();
    }
  })();
  if (detach) {
    const started = await Promise.race([
      execution.exitCode.then(code => ({ code })),
      new Promise(resolve => setTimeout(() => resolve({ running: true }), 1200))
    ]);
    if (!started.running) { await reader; return { code: started.code ?? 0, output: cleanTerminalOutput(output.join('').slice(-30000)), terminal }; }
    return { running: true, output, terminal, execution };
  }
  const code = await execution.exitCode;
  await reader;
  return { code: code ?? 0, output: cleanTerminalOutput(output.join('').slice(-30000)), terminal };
}
async function automatedPage(url, profile = 'desktop', visible = false) {
  const viewport = browserProfiles[profile] || browserProfiles.desktop;
  let activeBrowser = visible ? visibleBrowserSession : browserSession;
  if (!activeBrowser) {
    const candidates = process.platform === 'win32'
      ? ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe']
      : undefined;
    const executablePath = candidates?.find(candidate => require('fs').existsSync(candidate));
    activeBrowser = await chromium.launch({ headless: !visible, ...(executablePath ? { executablePath } : {}) });
    if (visible) visibleBrowserSession = activeBrowser; else browserSession = activeBrowser;
  }
  const key = `${visible ? 'visible' : 'headless'}:${profile}:${url}`;
  const existing = browserPages.get(key);
  if (existing && !existing.page.isClosed()) return { ...existing, viewport };
  const context = await activeBrowser.newContext({ viewport: { width: viewport.width, height: viewport.height }, isMobile: viewport.isMobile, acceptDownloads: true });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  browserPages.set(key, { page, context });
  return { page, context, viewport };
}
async function waitForPageReady(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready;
    await Promise.all([...document.images].map(image => {
      if (image.complete) return image.decode?.().catch(() => {});
      return new Promise(resolve => {
        image.addEventListener('load', resolve, { once: true });
        image.addEventListener('error', resolve, { once: true });
        setTimeout(resolve, 10000);
      }).then(() => image.decode?.().catch(() => {}));
    }));
  });
  await page.waitForTimeout(500);
}
async function runCurl(args, maximumOutput = 100000) {
  return new Promise(resolve => {
    const executable = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const child = spawn(executable, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = []; const stderr = [];
    let stdoutLength = 0; let stderrLength = 0;
    child.stdout.on('data', data => { if (stdoutLength < maximumOutput) { stdout.push(data); stdoutLength += data.length; } });
    child.stderr.on('data', data => { if (stderrLength < 20000) { stderr.push(data); stderrLength += data.length; } });
    child.once('error', error => resolve({ error }));
    child.once('close', code => resolve({ code, stdout: Buffer.concat(stdout).toString('utf8').slice(0, maximumOutput), stderr: Buffer.concat(stderr).toString('utf8').slice(0, 20000) }));
  });
}
async function workspacePreviewUrl(root, relativePath) {
  let preview = previewServers.get(root);
  if (!preview) {
    const token = crypto.randomBytes(18).toString('hex');
    const contentTypes = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2' };
    const server = http.createServer(async (request, response) => {
      try {
        const requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
        const prefix = `/${token}/`;
        if (!requestUrl.pathname.startsWith(prefix)) { response.writeHead(404); response.end('Not found'); return; }
        const relative = decodeURIComponent(requestUrl.pathname.slice(prefix.length));
        let target = path.resolve(root, relative);
        const boundary = path.relative(root, target);
        if (boundary.startsWith('..') || path.isAbsolute(boundary)) { response.writeHead(403); response.end('Forbidden'); return; }
        let stat = await fs.stat(target);
        if (stat.isDirectory()) { target = path.join(target, 'index.html'); stat = await fs.stat(target); }
        if (!stat.isFile()) { response.writeHead(404); response.end('Not found'); return; }
        response.writeHead(200, { 'content-type': contentTypes[path.extname(target).toLowerCase()] || 'application/octet-stream', 'content-length': stat.size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        fsSync.createReadStream(target).pipe(response);
      } catch { response.writeHead(404); response.end('Not found'); }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    preview = { server, token, port: server.address().port };
    previewServers.set(root, preview);
  }
  const encodedPath = relativePath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
  return `http://127.0.0.1:${preview.port}/${preview.token}/${encodedPath}`;
}
async function runTool(call, onChange = () => {}, readPaths = new Set()) {
  const root = workspaceRoot();
  if (call.tool === 'ask_user') {
    const question = String(call.question || '').trim();
    const options = Array.isArray(call.options)
      ? [...new Set(call.options.filter(option => typeof option === 'string').map(option => option.trim()).filter(Boolean))].slice(0, 5)
      : [];
    if (!question) return 'Tool error: ask_user requires a concise question.';
    if (!options.length) return 'Tool error: ask_user requires at least one selectable option.';
    const otherLabel = 'Other (type your own answer)…';
    const selected = await vscode.window.showQuickPick(
      [...options.map(label => ({ label, value: label })), { label: otherLabel, value: 'other' }],
      { title: 'LocalCoder needs clarification', placeHolder: question, ignoreFocusOut: true }
    );
    if (!selected) return 'User cancelled the clarification.';
    if (selected.value !== 'other') return `User answer: ${selected.value}`;
    const answer = await vscode.window.showInputBox({
      title: 'LocalCoder needs clarification',
      prompt: question,
      placeHolder: 'Type your answer',
      ignoreFocusOut: true
    });
    return answer?.trim() ? `User answer: ${answer.trim()}` : 'User cancelled the clarification.';
  }
  if (call.tool === 'read_file') {
    const target = safePath(call.path);
    const targetStat = await fs.stat(target).catch(() => null);
    if (!targetStat) return `Tool error: File does not exist: ${call.path}`;
    if (targetStat.isDirectory()) return `Tool error: ${call.path} is a directory, not a file. Use list_files with path "${call.path}" and then read concrete files inside it.`;
    const content = (await fs.readFile(target, 'utf8')).slice(0, 80000);
    readPaths.add(path.relative(root, target).toLowerCase());
    return content;
  }
  if (call.tool === 'list_files') {
    const directory = safePath(call.path || '.');
    const files = []; await collectFiles(directory, root, files);
    return files.join('\n');
  }
  if (call.tool === 'search') {
    const directory = safePath(call.path || '.');
    const files = []; await collectFiles(directory, root, files);
    const hits = [];
    for (const file of files) {
      try {
        const content = await fs.readFile(path.join(root, file), 'utf8');
        content.split(/\r?\n/).forEach((line, i) => { if (line.toLowerCase().includes(String(call.query).toLowerCase()) && hits.length < 200) hits.push(`${file}:${i + 1}: ${line.trim()}`); });
      } catch { /* binary/unreadable */ }
    }
    return hits.join('\n') || 'No matches';
  }
  if (call.tool === 'git_command') {
    let command;
    try { command = prepareGitCommand(call.args); }
    catch (error) { return `Tool error: ${error.message}`; }
    const repository = await visibleTerminalCommand('git', ['rev-parse', '--show-toplevel'], root, 'locate Git repository');
    if (repository.error || repository.code !== 0) return `Tool error: The workspace is not inside a Git repository.\n${repository.output || repository.error?.message || ''}`;
    const gitRoot = path.resolve(repository.output);
    if (!isWithinPath(root, gitRoot)) return 'Tool error: The Git repository root is outside the open workspace.';
    const displayCommand = `git ${command.args.join(' ')}`;
    if (command.mutating) {
      const approved = (await vscode.window.showWarningMessage(
        `LocalCoder wants to run ${displayCommand} in ${path.relative(root, gitRoot) || '.'}.`,
        { modal: true, detail: 'Git commands can change repository state or contact a remote. Review the exact command before approving.' },
        'Run'
      )) === 'Run';
      if (!approved) return `User denied Git command: ${displayCommand}`;
    }
    const result = await visibleTerminalCommand('git', command.args, gitRoot, displayCommand);
    if (result.error) return `Tool error: Could not start ${displayCommand}: ${result.error.message}`;
    return `${displayCommand} exited with code ${result.code}.\n${result.output || '(no output)'}`;
  }
  if (call.tool === 'write_file') {
    if (isPlaceholderPath(call.path)) return `Tool error: Refused placeholder file path: ${call.path}`;
    const target = safePath(call.path);
    const uri = vscode.Uri.file(target); let old = ''; let existed = true;
    try { old = await fs.readFile(target, 'utf8'); } catch { existed = false; }
    const relativeTarget = path.relative(root, target).toLowerCase();
    if (existed && !readPaths.has(relativeTarget)) return `Tool error: Existing file ${call.path} must be read first. Call read_file for exactly ${call.path}, then retry with its complete updated content.`;
    let next = String(call.content || '');
    const nestedWrite = /^\s*<write_file\s+path=(['"])(.*?)\1\s*>\s*([\s\S]*?)\s*<\/write_file>\s*$/i.exec(next);
    if (nestedWrite && path.relative(safePath(call.path), safePath(nestedWrite[2])) === '') next = nestedWrite[3];
    if (next.includes('\u0000')) return `Tool error: Refused to write binary content through the text-file tool: ${call.path}`;
    if (existed && old === next) return `No change: ${call.path} already contains exactly the requested content.`;
    if (existed && old.trim() && !next.trim()) return `Tool error: Refused to replace non-empty ${call.path} with empty content.`;
    if (!(await approve(`LocalCoder wants to write ${call.path}`))) return 'User denied the edit';
    await fs.mkdir(path.dirname(target), { recursive: true });
    await vscode.workspace.fs.writeFile(uri, Buffer.from(next, 'utf8'));
    onChange(makeChange(call.path, old, next, existed ? 'edited' : 'created'));
    return `Verified filesystem operation: ${existed ? 'Edited existing file' : 'Created new file'} ${call.path}`;
  }
  if (call.tool === 'delete_file') {
    if (isPlaceholderPath(call.path)) return `Tool error: Refused placeholder file path: ${call.path}`;
    const target = safePath(call.path);
    const targetStat = await fs.stat(target).catch(() => null);
    if (!targetStat) return `Tool error: File does not exist: ${call.path}`;
    if (targetStat.isDirectory()) return `Tool error: Refused to delete directory ${call.path}. delete_file accepts files only; inspect project directories with list_files.`;
    const relativeTarget = path.relative(root, target).toLowerCase();
    if (!readPaths.has(relativeTarget)) return `Tool error: Existing file ${call.path} must be read first. Call read_file for exactly ${call.path}, then retry deletion.`;
    if (!(await approve(`LocalCoder wants to delete ${call.path}`))) return 'User denied deletion';
    const old = await fs.readFile(target, 'utf8');
    await vscode.workspace.fs.delete(vscode.Uri.file(target), { useTrash: true });
    onChange(makeChange(call.path, old, '', 'removed'));
    return `Verified filesystem operation: Removed existing file ${call.path} (moved to trash)`;
  }
  if (call.tool === 'rename_file') {
    if (isPlaceholderPath(call.path) || isPlaceholderPath(call.newPath)) return `Tool error: Refused placeholder rename path: ${call.path} -> ${call.newPath}`;
    const source = safePath(call.path);
    const destination = safePath(call.newPath);
    const relativeSource = path.relative(root, source).toLowerCase();
    if (!readPaths.has(relativeSource)) return `Tool error: Existing file ${call.path} must be read first. Call read_file for exactly ${call.path}, then retry the rename.`;
    if (!(await exists(source))) return `Tool error: Source file does not exist: ${call.path}`;
    if (await exists(destination)) return `Tool error: Destination already exists: ${call.newPath}`;
    const old = await fs.readFile(source, 'utf8');
    if (!(await approve(`LocalCoder wants to rename ${call.path} to ${call.newPath}`))) return 'User denied the rename';
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await vscode.workspace.fs.rename(vscode.Uri.file(source), vscode.Uri.file(destination), { overwrite: false });
    onChange(makeChange(call.path, old, '', 'removed'));
    onChange(makeChange(call.newPath, '', old, 'created'));
    return `Verified filesystem operation: Renamed ${call.path} to ${call.newPath}`;
  }
  if (call.tool === 'start_app') {
    const executables = { node: 'node', python: 'python', dotnet: 'dotnet' };
    const runtime = String(call.runtime || '').toLowerCase();
    if (!executables[runtime]) return 'Tool error: runtime must be node, python, or dotnet.';
    const entry = safePath(call.entry);
    if (!(await exists(entry))) return `Tool error: Entry file does not exist: ${call.entry}`;
    const args = Array.isArray(call.args) ? call.args.map(value => String(value)) : [];
    const approved = vscode.workspace.getConfiguration('localcoder').get('agent.autoApproveRuns', false)
      || (await vscode.window.showWarningMessage(`LocalCoder wants to start: ${runtime} ${call.entry} ${args.join(' ')}`.trim(), { modal: true }, 'Start')) === 'Start';
    if (!approved) return 'User denied starting the application.';
    const runtimeArgs = runtime === 'dotnet' && /\.csproj$/i.test(entry) ? ['run', '--project', entry, '--', ...args] : [entry, ...args];
    const started = await visibleTerminalCommand(executables[runtime], runtimeArgs, root, `${runtime} application`, true);
    if (started.error) return `Tool error: Could not start ${runtime}: ${started.error.message}`;
    if (!started.running) return `Tool error: Application exited with code ${started.code}.\n${started.output}`;
    const terminalId = await started.terminal.processId;
    runningApps.set(terminalId, { terminal: started.terminal, runtime, entry: call.entry, output: started.output });
    started.execution.exitCode.then(() => runningApps.delete(terminalId));
    return `Started ${runtime} application ${call.entry} in the visible VS Code terminal. Terminal process ID: ${terminalId}.`;
  }
  if (call.tool === 'project_command') {
    const ecosystem = String(call.ecosystem || '').toLowerCase();
    const action = String(call.action || '').toLowerCase();
    const projectDirectory = safePath(call.path || '.');
    const stat = await fs.stat(projectDirectory).catch(() => null);
    const extraArgs = Array.isArray(call.args) ? call.args.map(value => String(value)) : [];
    const dotnetSetupAction = ecosystem === 'dotnet' && ['check-sdk', 'install-sdk', 'create'].includes(action);
    if (!['dotnet', 'node', 'react', 'docker'].includes(ecosystem) || !['check-sdk', 'install-sdk', 'create', 'run', 'build', 'publish'].includes(action) || (!dotnetSetupAction && !['run', 'build', 'publish'].includes(action))) return 'Tool error: unsupported ecosystem or action.';
    if (!dotnetSetupAction && !stat?.isDirectory()) return `Tool error: Project directory does not exist: ${call.path || '.'}`;
    if (action === 'check-sdk') {
      const result = await visibleTerminalCommand('dotnet', ['--list-sdks'], root, 'dotnet SDK check');
      if (result.error || result.code !== 0 || !/\b\d+\.\d+\.\d+\b/.test(result.output || '')) return 'No .NET SDK was detected. Use project_command with ecosystem "dotnet" and action "install-sdk" before creating the project.';
      return `Installed .NET SDKs:\n${result.output.trim()}`;
    }
    if (action === 'install-sdk') {
      if (process.platform !== 'win32') return 'Tool error: Automatic .NET SDK installation is currently supported on Windows only. Install the required SDK from https://dotnet.microsoft.com/download and then run check-sdk again.';
      const major = /^\d+$/.test(extraArgs[0] || '') ? extraArgs[0] : '10';
      const packageId = `Microsoft.DotNet.SDK.${major}`;
      const approved = (await vscode.window.showWarningMessage(`LocalCoder needs to download and install the .NET ${major} SDK using Windows Package Manager (${packageId}).`, { modal: true }, 'Install')) === 'Install';
      if (!approved) return `User denied installation of ${packageId}.`;
      const commandArgs = ['install', '--id', packageId, '--exact', '--accept-package-agreements', '--accept-source-agreements'];
      const result = await visibleTerminalCommand('winget', commandArgs, root, `install .NET ${major} SDK`);
      if (result.error) return `Tool error: Could not start winget: ${result.error.message}`;
      return `winget ${commandArgs.join(' ')} exited with code ${result.code}.\n${result.output || '(no output)'}\nRun check-sdk next; restarting VS Code may be required before the new SDK is visible.`;
    }
    if (action === 'create') {
      const template = extraArgs.shift();
      if (!template || !/^[a-z0-9.-]+$/i.test(template)) return 'Tool error: dotnet create requires a template as the first args item, for example ["console"] or ["mvc"].';
      const parent = path.dirname(projectDirectory);
      await fs.mkdir(parent, { recursive: true });
      if (stat && !stat.isDirectory()) return `Tool error: Project destination is an existing file: ${call.path || '.'}`;
      if (stat) {
        const existingEntries = await fs.readdir(projectDirectory);
        const hasProject = existingEntries.some(name => /\.(?:csproj|fsproj|vbproj|sln)$/i.test(name));
        if (hasProject) return `Tool error: A .NET project already exists at ${call.path || '.'}. Keep it, inspect it with list_files, and continue editing its concrete files; do not delete the directory.`;
        if (existingEntries.length && !extraArgs.includes('--force')) return `Tool error: Project destination is not empty: ${call.path || '.'}. Choose a new directory or retry creation with --force after confirming these are incomplete scaffold files; do not delete the directory.`;
      }
      const sdkCheck = await visibleTerminalCommand('dotnet', ['--list-sdks'], root, 'verify .NET SDK');
      if (sdkCheck.error || sdkCheck.code !== 0 || !/\b\d+\.\d+\.\d+\b/.test(sdkCheck.output || '')) return 'Tool error: Cannot create the project because no .NET SDK is installed. Run install-sdk, then check-sdk, and retry.';
      const relativeOutput = path.relative(root, projectDirectory);
      const commandArgs = ['new', template, '--output', relativeOutput, ...extraArgs];
      const approved = vscode.workspace.getConfiguration('localcoder').get('agent.autoApproveRuns', false)
        || (await vscode.window.showWarningMessage(`LocalCoder wants to create a .NET ${template} project at ${relativeOutput}: dotnet ${commandArgs.join(' ')}`, { modal: true }, 'Create')) === 'Create';
      if (!approved) return `User denied project creation: dotnet ${commandArgs.join(' ')}`;
      const result = await visibleTerminalCommand('dotnet', commandArgs, root, `create ${template} project`);
      if (result.error) return `Tool error: Could not start dotnet new: ${result.error.message}`;
      return `dotnet ${commandArgs.join(' ')} exited with code ${result.code}.\n${result.output || '(no output)'}`;
    }
    if (ecosystem === 'docker' && action === 'publish' && !extraArgs.length) return 'Tool error: Docker publish requires an image tag in args, for example ["registry.example.com/team/app:1.0.0"].';
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    let executable; let commandArgs;
    if (ecosystem === 'dotnet') [executable, commandArgs] = ['dotnet', [action, ...extraArgs]];
    if (ecosystem === 'node' || ecosystem === 'react') {
      const defaultScript = ecosystem === 'react' ? 'dev' : 'start';
      [executable, commandArgs] = action === 'run'
        ? [npm, ['run', extraArgs.shift() || defaultScript, ...extraArgs]]
        : action === 'build' ? [npm, ['run', 'build', ...extraArgs]] : [npm, ['publish', ...extraArgs]];
    }
    if (ecosystem === 'docker') {
      const composeFiles = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
      const hasCompose = (await Promise.all(composeFiles.map(file => fs.stat(path.join(projectDirectory, file)).catch(() => null)))).some(fileStat => fileStat?.isFile());
      const hasDockerfile = (await fs.stat(path.join(projectDirectory, 'Dockerfile')).catch(() => null))?.isFile();
      if (action !== 'publish' && !hasCompose && !hasDockerfile) return 'Tool error: No Dockerfile or Docker Compose file exists in the selected project directory.';
      const defaultImage = `localcoder-${path.basename(projectDirectory).toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'app'}`;
      if (action === 'run') {
        [executable, commandArgs] = hasCompose
          ? ['docker', ['compose', 'up', ...extraArgs]]
          : ['docker', ['run', '--rm', ...extraArgs, defaultImage]];
      } else if (action === 'build') {
        [executable, commandArgs] = hasCompose
          ? ['docker', ['compose', 'build', ...extraArgs]]
          : ['docker', ['build', '-t', defaultImage, ...extraArgs, '.']];
      } else {
        [executable, commandArgs] = ['docker', ['push', ...extraArgs]];
      }
    }
    const displayPath = path.relative(root, projectDirectory) || '.';
    const displayCommand = `${executable} ${commandArgs.join(' ')}`.trim();
    const approved = vscode.workspace.getConfiguration('localcoder').get('agent.autoApproveRuns', false)
      || (await vscode.window.showWarningMessage(`LocalCoder wants to ${action} ${ecosystem} project ${displayPath}: ${displayCommand}`, { modal: true }, 'Run')) === 'Run';
    if (!approved) return `User denied project command: ${displayCommand}`;
    if (action === 'run') {
      const started = await visibleTerminalCommand(executable, commandArgs, projectDirectory, `${ecosystem} run`, true);
      if (started.error) return `Tool error: Could not start ${displayCommand}: ${started.error.message}`;
      if (!started.running) return `Tool error: ${displayCommand} exited with code ${started.code}.\n${started.output}`;
      const terminalId = await started.terminal.processId;
      runningApps.set(terminalId, { terminal: started.terminal, runtime: ecosystem, entry: displayPath, output: started.output });
      started.execution.exitCode.then(() => runningApps.delete(terminalId));
      return `Started ${displayCommand} in the visible VS Code terminal. Terminal process ID: ${terminalId}.`;
    }
    const result = await visibleTerminalCommand(executable, commandArgs, projectDirectory, `${ecosystem} ${action}`);
    if (result.error) return `Tool error: Could not start ${displayCommand}: ${result.error.message}`;
    return `${displayCommand} exited with code ${result.code}.\n${result.output || '(no output)'}`;
  }
  if (call.tool === 'open_url') {
    let target;
    try { target = new URL(String(call.url || '')); }
    catch { return `Tool error: Invalid URL: ${call.url || '(empty)'}`; }
    if (!['http:', 'https:'].includes(target.protocol)) return 'Tool error: Only HTTP and HTTPS URLs can be opened.';
    const approved = (await vscode.window.showWarningMessage(`LocalCoder wants to open this address in VS Code's internal browser:\n${target.href}`, { modal: true }, 'Open')) === 'Open';
    if (!approved) return `User denied opening ${target.href}`;
    await vscode.commands.executeCommand('simpleBrowser.show', target.href);
    return `Opened ${target.href} in VS Code's internal browser.`;
  }
  if (call.tool === 'open_local_file') {
    if (isPlaceholderPath(call.path)) return `Tool error: Refused placeholder local file path: ${call.path}`;
    const target = safePath(call.path);
    const stat = await fs.stat(target).catch(() => null);
    if (!stat?.isFile()) return `Tool error: Workspace file does not exist: ${call.path}`;
    const relative = path.relative(root, target);
    const previewUrl = await workspacePreviewUrl(root, relative);
    await vscode.commands.executeCommand('simpleBrowser.show', previewUrl);
    return `Opened verified workspace file ${relative} in VS Code's internal browser at ${previewUrl}`;
  }
  if (['browser_screenshot', 'browser_inspect', 'browser_action', 'browser_set_css'].includes(call.tool)) {
    let target;
    try { target = new URL(String(call.url || '')); }
    catch { return `Tool error: Invalid URL: ${call.url || '(empty)'}`; }
    if (!['http:', 'https:'].includes(target.protocol)) return 'Tool error: Browser automation supports only HTTP and HTTPS URLs.';
    const profile = String(call.profile || 'desktop').toLowerCase();
    if (!browserProfiles[profile]) return 'Tool error: profile must be desktop, tablet, or mobile.';
    const mutating = call.tool === 'browser_action' || call.tool === 'browser_set_css';
    const action = String(call.action || '').toLowerCase();
    let filePath;
    let existingDownload = false;
    if (mutating) {
      if (call.tool === 'browser_action' && !['click', 'fill', 'hover', 'upload', 'download'].includes(action)) {
        return 'Tool error: browser_action action must be click, fill, hover, upload, or download.';
      }
      if (call.tool === 'browser_action' && ['upload', 'download'].includes(action)) {
        if (isPlaceholderPath(call.path)) return `Tool error: Refused placeholder file path: ${call.path}`;
        filePath = safePath(call.path);
        if (action === 'upload') {
          let stat = null;
          try { stat = await fs.stat(filePath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (!stat?.isFile()) return `Tool error: Upload source is not a workspace file: ${call.path}`;
        } else {
          let stat = null;
          try { stat = await fs.stat(filePath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (stat?.isDirectory()) return `Tool error: Download destination is a directory: ${call.path}`;
          existingDownload = !!stat;
        }
      }
      const description = call.tool === 'browser_set_css'
        ? `change CSS for ${call.selector} on ${target.href}`
        : action === 'upload'
          ? `upload workspace file ${call.path} through ${call.selector} on ${target.href}`
          : action === 'download'
            ? `click ${call.selector} on ${target.href} and save its download as ${call.path}${existingDownload ? ' (replacing the existing file)' : ''}`
            : `${action} ${call.selector} on ${target.href}`;
      const approved = (await vscode.window.showWarningMessage(`LocalCoder wants to ${description}`, { modal: true }, 'Allow')) === 'Allow';
      if (!approved) return `User denied browser operation: ${description}`;
    }
    const { page, context, viewport } = await automatedPage(target.href, profile, call.visible === true);
    try {
      if (call.tool === 'browser_screenshot') {
        await waitForPageReady(page);
        const directory = safePath('.localcoder/screenshots');
        await fs.mkdir(directory, { recursive: true });
        const file = path.join(directory, `${Date.now()}-${profile}.png`);
        await page.screenshot({ path: file, fullPage: call.fullPage !== false });
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
        return `Captured ${profile} screenshot at ${path.relative(root, file)} (${viewport.width}x${viewport.height}).`;
      }
      const selector = String(call.selector || 'body');
      const locator = page.locator(selector).first();
      if (call.tool === 'browser_inspect') {
        const elements = await page.locator(selector).evaluateAll(nodes => nodes.slice(0, 100).map((node, index) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return { index, tag: node.tagName.toLowerCase(), id: node.id || undefined, classes: [...node.classList].slice(0, 8), text: (node.innerText || node.textContent || '').trim().slice(0, 240), attributes: Object.fromEntries([...node.attributes].slice(0, 12).map(attribute => [attribute.name, attribute.value])), box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }, css: { display: style.display, position: style.position, color: style.color, backgroundColor: style.backgroundColor, fontSize: style.fontSize } };
        }));
        return JSON.stringify(elements, null, 2);
      }
      if (call.tool === 'browser_set_css') {
        const count = await page.locator(selector).count();
        if (!count) return `Tool error: No elements matched ${selector}`;
        await page.locator(selector).evaluateAll((nodes, css) => nodes.forEach(node => { node.style.cssText += `;${css}`; }), String(call.css || ''));
        const computed = await page.locator(selector).first().evaluate(node => ({ backgroundColor: getComputedStyle(node).backgroundColor, color: getComputedStyle(node).color }));
        return `Applied temporary CSS to ${count} element(s) matching ${selector}. Verified computed styles: ${JSON.stringify(computed)}. The change remains available for later inspection or screenshots in this session.`;
      }
      if (action === 'click') await locator.click();
      else if (action === 'fill') await locator.fill(String(call.value || ''));
      else if (action === 'hover') await locator.hover();
      else if (action === 'upload') {
        await locator.setInputFiles(filePath);
        return `Uploaded workspace file ${call.path} through ${selector} on ${target.href}.`;
      } else if (action === 'download') {
        const [download] = await Promise.all([
          page.waitForEvent('download', { timeout: 30000 }),
          locator.click()
        ]);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await download.saveAs(filePath);
        const stat = await fs.stat(filePath);
        return `Downloaded ${download.suggestedFilename()} from ${target.href} to ${call.path} (${stat.size} bytes).`;
      }
      return `Completed browser ${action} on ${selector}. Current URL: ${page.url()}`;
    } catch (error) { return `Tool error: Browser operation failed: ${error.message}`; }
  }
  if (call.tool === 'http_request') {
    let target;
    try { target = new URL(String(call.url || '')); }
    catch { return `Tool error: Invalid URL: ${call.url || '(empty)'}`; }
    if (!['http:', 'https:'].includes(target.protocol)) return 'Tool error: REST requests support only HTTP and HTTPS URLs.';
    const method = String(call.method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'PUSH', 'DELETE'].includes(method)) return 'Tool error: method must be GET, POST, PUT, PATCH, PUSH, or DELETE.';
    if (method !== 'GET') {
      const approved = (await vscode.window.showWarningMessage(`LocalCoder wants to send ${method} ${target.href}`, { modal: true, detail: 'This request can change data on the remote service.' }, 'Send request')) === 'Send request';
      if (!approved) return `User denied ${method} request to ${target.href}`;
    }
    const args = ['--silent', '--show-error', '--location', '--include', '--max-time', '60', '--request', method];
    const headers = call.headers && typeof call.headers === 'object' && !Array.isArray(call.headers) ? call.headers : {};
    for (const [name, value] of Object.entries(headers)) args.push('--header', `${name}: ${String(value)}`);
    if (call.body !== undefined && call.body !== null) args.push('--data-binary', typeof call.body === 'string' ? call.body : JSON.stringify(call.body));
    args.push(target.href);
    const result = await runCurl(args);
    if (result.error) return `Tool error: Could not start curl: ${result.error.message}`;
    return `curl ${method} ${target.href} exited with code ${result.code}.\n${result.stdout}${result.stderr ? `\nStandard error:\n${result.stderr}` : ''}`;
  }
  if (call.tool === 'download_file') {
    let target;
    try { target = new URL(String(call.url || '')); }
    catch { return `Tool error: Invalid URL: ${call.url || '(empty)'}`; }
    if (!['http:', 'https:'].includes(target.protocol)) return 'Tool error: Downloads support only HTTP and HTTPS URLs.';
    if (isPlaceholderPath(call.path)) return `Tool error: Refused placeholder download path: ${call.path}`;
    const destination = safePath(call.path);
    const relativeDestination = path.relative(root, destination);
    const approved = (await vscode.window.showWarningMessage(`LocalCoder wants to download ${target.href}`, { modal: true, detail: `The file will be saved as ${relativeDestination}. An existing file will be replaced.` }, 'Download')) === 'Download';
    if (!approved) return `User denied downloading ${target.href}`;
    await fs.mkdir(path.dirname(destination), { recursive: true });
    const temporary = path.join(path.dirname(destination), `.localcoder-download-${process.pid}-${Date.now()}.tmp`);
    const result = await runCurl(['--silent', '--show-error', '--location', '--fail', '--max-time', '300', '--output', temporary, target.href], 1000);
    if (result.error) return `Tool error: Could not start curl: ${result.error.message}`;
    if (result.code !== 0) {
      await fs.unlink(temporary).catch(() => {});
      return `Tool error: Download failed with curl exit code ${result.code}.\n${result.stderr}`;
    }
    await fs.copyFile(temporary, destination);
    await fs.unlink(temporary).catch(() => {});
    const stat = await fs.stat(destination);
    return `Downloaded ${target.href} to ${relativeDestination} (${stat.size} bytes).`;
  }
  if (call.tool === 'stop_app') {
    const processId = Number(call.processId);
    const running = runningApps.get(processId);
    if (!running) return `Tool error: Process ${call.processId} is not a running application started by LocalCoder in this VS Code session.`;
    const approved = vscode.workspace.getConfiguration('localcoder').get('agent.autoApproveRuns', false)
      || (await vscode.window.showWarningMessage(`LocalCoder wants to stop process ${processId} (${running.runtime} ${running.entry})`, { modal: true }, 'Stop')) === 'Stop';
    if (!approved) return 'User denied stopping the application.';
    if (running.child) running.child.kill(); else running.terminal?.dispose();
    runningApps.delete(processId);
    return `Stopped process ${processId} (${running.runtime} ${running.entry}).`;
  }
  return `Unknown tool: ${call.tool}`;
}

function modelSupportsChat(model) {
  const capabilities = model.capabilities || model.capability || {};
  const declared = capabilities.chat ?? capabilities.chat_completions ?? capabilities.chatCompletion
    ?? model.supports_chat ?? model.supports_chat_completions;
  if (declared != null) return declared === true;
  const type = String(model.type || model.object_type || model.task || '').toLowerCase();
  if (type) {
    if (/chat|text-generation|completion/.test(type)) return true;
    if (/embedding|rerank|image|audio|speech|transcri|moderation/.test(type)) return false;
  }
  return !/(^|[-_.])(embed(ding)?s?|rerank(er)?|whisper|tts|speech|transcri(?:be)?|moderation|dall-?e|image|audio|live|robotics|computer-use|antigravity|deep-research|lyria|aqa|genie|decision)([-_.]|$)/i.test(model.id);
}

function cloudTextLength(value) {
  if (typeof value === 'string') return value.length;
  if (!Array.isArray(value)) return 0;
  return value.reduce((length, part) => length
    + (typeof part === 'string' ? part.length
      : typeof part?.text === 'string' ? part.text.length
        : typeof part?.content === 'string' ? part.content.length : 0), 0);
}

function summarizeCloudResponse(result) {
  const choices = Array.isArray(result?.choices) ? result.choices : [];
  return {
    topLevelKeys: result && typeof result === 'object' ? Object.keys(result) : [],
    choiceCount: choices.length,
    choices: choices.map((choice, index) => {
      const message = choice?.message;
      const content = message?.content;
      const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
      return {
        index,
        finishReason: choice?.finish_reason || null,
        messageKeys: message && typeof message === 'object' ? Object.keys(message) : [],
        contentType: Array.isArray(content) ? 'array' : content === null ? 'null' : typeof content,
        contentLength: cloudTextLength(content),
        textLength: cloudTextLength(choice?.text),
        toolCalls: toolCalls.map(call => ({
          type: call?.type || null,
          functionName: call?.function?.name || null,
          argumentsLength: cloudTextLength(call?.function?.arguments)
        }))
      };
    }),
    outputTextLength: cloudTextLength(result?.output_text),
    output: Array.isArray(result?.output) ? result.output.map(item => ({
      type: item?.type || null,
      status: item?.status || null,
      contentTypes: Array.isArray(item?.content) ? item.content.map(part => part?.type || typeof part) : []
    })) : undefined,
    responseTextLength: cloudTextLength(result?.response),
    textLength: cloudTextLength(result?.text)
  };
}

class ChatProvider {
  constructor(context) {
    this.context = context;
    this.storageKey = 'localcoder.conversation.v1';
    this.saveChain = Promise.resolve();
    this.output = vscode.window.createOutputChannel('LocalCoder');
    context.subscriptions.push(this.output);
    const saved = context.workspaceState.get(this.storageKey, {});
    this.history = Array.isArray(saved.history) && saved.history.length ? saved.history : [{ role: 'system', content: AGENT_PROMPT }];
    this.events = Array.isArray(saved.events) ? saved.events : [];
    for (const event of this.events) if (event.type === 'change' && event.change?.id) changeHistory.set(event.change.id, event.change);
  }
  resolveWebviewView(view) {
    this.view = view;
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    view.webview.html = html(view.webview, mediaRoot, this.context.extension.packageJSON.version);
    view.webview.onDidReceiveMessage(message => this.receive(message));
  }
  post(value) { this.view?.webview.postMessage(value); }
  emit(event) {
    this.events.push(event);
    if (this.events.length > 200) this.events = this.events.slice(-200);
    this.post(event);
    this.persist();
  }
  persist() {
    if (this.history.length > 100) this.history = [this.history[0], ...this.history.slice(-99)];
    const snapshot = { history: this.history, events: this.events };
    this.saveChain = this.saveChain.then(() => this.context.workspaceState.update(this.storageKey, snapshot));
    return this.saveChain;
  }
  async refreshStatus(autoStart = false) {
    const refresh = this.statusRefresh = Symbol();
    const cloud = this.cloudSettings();
    if (cloud.active) {
      const provider = cloud.providers.find(item => item.id === cloud.active);
      this.post({ type: 'status', value: { ready: !!provider, label: provider?.name || 'Select a cloud service' } });
      return;
    }
    this.post({ type: 'status', value: { starting: true } });
    try {
      const value = autoStart ? await ensureLocalCoder(this.context) : await api('/api/status');
      if (this.statusRefresh === refresh) this.post({ type: 'status', value });
    }
    catch (e) {
      if (this.statusRefresh !== refresh) return;
      const message = `LocalCoder server is unavailable: ${e.message}. Download the LocalCoder project from GitHub and run start-localcoder.bat: https://github.com/samsiroos/localcoder`;
      this.post({ type: 'status', value: { ready: false, error: message } });
      if (autoStart) {
        const action = await vscode.window.showErrorMessage(message, 'Open GitHub');
        if (action === 'Open GitHub') await vscode.env.openExternal(vscode.Uri.parse('https://github.com/samsiroos/localcoder'));
      }
    }
  }
  async receive(message) {
    try {
      if (message.type === 'ready') {
        this.postCloudSettings();
        this.post({ type: 'restore', events: this.events });
        await this.refreshStatus(true);
      }
      if (message.type === 'send') await this.agent(String(message.text || ''));
      if (message.type === 'stop') this.currentController?.abort();
      if (message.type === 'copy') await vscode.env.clipboard.writeText(String(message.text || ''));
      if (message.type === 'manageSkills') await this.manageSkills();
      if (message.type === 'loadDatabase') await this.loadDatabase();
      if (message.type === 'cloudSettings') this.postCloudSettings(true);
      if (message.type === 'openExternal' && message.url === 'https://licence.pwaapps.com/') await vscode.env.openExternal(vscode.Uri.parse(message.url));
      if (['selectAi', 'saveCloud', 'removeCloud'].includes(message.type)) await this.updateCloudSettings(message);
      if (message.type === 'saveDatabase') await this.saveDatabase(message.value || {});
      if (message.type === 'testDatabase') await this.testDatabase(message.value || {});
      if (message.type === 'clear') {
        const confirmation = await vscode.window.showWarningMessage(
          'Clear the saved LocalCoder conversation for this workspace?',
          { modal: true, detail: 'Messages, tool activity, and stored diff snapshots for this workspace will be removed.' },
          'Clear conversation'
        );
        if (confirmation !== 'Clear conversation') return;
        for (const event of this.events) if (event.type === 'change' && event.change?.id) changeHistory.delete(event.change.id);
        this.history = [{ role: 'system', content: AGENT_PROMPT }];
        this.events = [];
        await this.saveChain;
        await this.context.workspaceState.update(this.storageKey, undefined);
        this.post({ type: 'cleared' });
      }
      if (message.type === 'refresh') await this.refreshStatus(true);
      if (message.type === 'openHomepage') await vscode.commands.executeCommand('simpleBrowser.show', 'https://pwaapps.com');
      if (message.type === 'openDiff') await this.openDiff(String(message.id || ''));
    } catch (e) { this.emit({ type: 'error', text: e.message }); }
  }
  cloudSettings() {
    const saved = this.context.workspaceState.get('localcoder.ai.v1', { active: '', providers: [] });
    const savedPreset = saved.providers.find(item => item.id === 'pwaapps-cloud-ai') || {};
    const preset = { ...savedPreset, id: 'pwaapps-cloud-ai', name: 'pwaapps.com Cloud AI', baseUrl: 'https://licence.pwaapps.com/airelay/api/v1', preset: 'pwaapps' };
    return { ...saved, providers: [preset, ...saved.providers.filter(item => item.id !== preset.id)] };
  }
  postCloudSettings(open = false) { this.post({ type: 'cloudSettings', ...this.cloudSettings(), open }); }
  async updateCloudSettings(message) {
    if (this.currentController || this.updatingCloud) return;
    this.updatingCloud = true;
    try {
      const { active, providers } = this.cloudSettings();
      const next = { active, providers: [...providers] };
      const existing = providers.find(item => item.id === message.id);
      if (message.type === 'selectAi') {
        if (message.id && !existing) throw new Error('Select a saved cloud service.');
        next.active = existing?.id || '';
      } else if (message.type === 'removeCloud' && existing) {
        if (existing.preset) throw new Error('Built-in cloud services cannot be removed.');
        next.providers = providers.filter(item => item.id !== existing.id);
        if (active === existing.id) next.active = '';
      } else if (message.type === 'saveCloud') {
        if (existing?.preset === 'pwaapps') {
          const apiKey = String(message.apiKey || '').trim();
          const storedKey = await this.context.secrets.get(`localcoder.cloud.${existing.id}`);
          const key = apiKey || storedKey;
          if (!key) throw new Error('Enter your pwaapps.com Cloud AI API key.');
          const models = await this.pwaChatModels(existing, key);
          if (apiKey) await this.context.secrets.store(`localcoder.cloud.${existing.id}`, apiKey);
          const requestedModel = String(message.model || '').trim();
          const model = models.includes(requestedModel) ? requestedModel : models[0];
          next.providers = [{ ...existing, model, models }, ...providers.filter(item => item.id !== existing.id)];
          next.active = existing.id;
        } else {
        const name = String(message.name || '').trim();
        const model = String(message.model || '').trim();
        const endpoint = new URL(String(message.baseUrl || '').trim());
        if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
          throw new Error('Enter an HTTPS API base URL without credentials, a query, or a fragment.');
        }
        if (!name || !model) throw new Error('Enter a service name and model.');
        const baseUrl = endpoint.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
        const provider = { id: existing?.id || crypto.randomUUID(), name, model, baseUrl };
        const apiKey = String(message.apiKey || '').trim();
        if (apiKey) await this.context.secrets.store(`localcoder.cloud.${provider.id}`, apiKey);
        else if (existing && existing.baseUrl !== baseUrl) await this.context.secrets.delete(`localcoder.cloud.${provider.id}`);
        next.providers = [...providers.filter(item => item.id !== provider.id), provider];
        }
      }
      await this.context.workspaceState.update('localcoder.ai.v1', next);
      if (message.type === 'removeCloud' && existing) await this.context.secrets.delete(`localcoder.cloud.${existing.id}`);
      this.postCloudSettings();
      this.post({ type: 'cloudResult', text: message.type === 'saveCloud' ? 'Service saved.' : '' });
      if (active !== next.active || next.active) void this.refreshStatus(true);
    } catch (error) {
      this.post({ type: 'cloudResult', text: error.message });
      if (message.type === 'selectAi') this.postCloudSettings();
    } finally { this.updatingCloud = false; }
  }
  async pwaChatModels(provider, key, signal = AbortSignal.timeout(30000)) {
    const response = await fetch(`${provider.baseUrl}/models`, {
      redirect: 'error', signal,
      headers: { authorization: `Bearer ${key}` }
    });
    if (!response.ok) throw new Error(`pwaapps.com Cloud AI returned HTTP ${response.status} while loading models. Check the API key.`);
    const result = await response.json();
    const models = (Array.isArray(result?.data) ? result.data : [])
      .filter(item => item && typeof item.id === 'string' && modelSupportsChat(item))
      .map(item => item.id);
    if (!models.length) throw new Error('pwaapps.com Cloud AI returned no models that support chat completions.');
    return [...new Set(models)];
  }
  async cloudChat(provider, messages, signal) {
    const key = await this.context.secrets.get(`localcoder.cloud.${provider.id}`);
    if (provider.preset === 'pwaapps' && !key) throw new Error('Configure pwaapps.com Cloud AI and enter your API key.');
    let model = provider.model;
    if (provider.preset === 'pwaapps') {
      if (!model) model = (await this.pwaChatModels(provider, key, AbortSignal.any([signal, AbortSignal.timeout(30000)])))[0];
    }
    const request = (requestMessages, textOnly = false) => fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model,
        messages: requestMessages,
        stream: false,
        ...(textOnly ? { tool_choice: 'none' } : {})
      })
    });
    let requestMessages = messages;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.output.appendLine(`[${new Date().toISOString()}] cloud request ${JSON.stringify({
        provider: provider.name,
        model,
        attempt: attempt + 1,
        messages: requestMessages.map(message => ({
          role: message?.role || 'unknown',
          contentLength: cloudTextLength(message?.content)
        }))
      })}`);
      let response;
      try {
        response = await request(requestMessages, attempt > 0);
      } catch (error) {
        this.output.appendLine(`[${new Date().toISOString()}] cloud request failed ${JSON.stringify({
          provider: provider.name,
          model,
          attempt: attempt + 1,
          errorName: error?.name || 'Error',
          error: error?.message || String(error)
        })}`);
        throw error;
      }
      const responseText = await response.text();
      let result;
      try { result = responseText ? JSON.parse(responseText) : {}; }
      catch {
        this.output.appendLine(`[${new Date().toISOString()}] cloud response invalid JSON ${JSON.stringify({
          provider: provider.name,
          model,
          attempt: attempt + 1,
          status: response.status,
          contentType: response.headers.get('content-type'),
          responseLength: responseText.length
        })}`);
        throw new Error(`${provider.name} returned an invalid JSON response (HTTP ${response.status}).`);
      }
      this.output.appendLine(`[${new Date().toISOString()}] cloud response ${JSON.stringify({
        provider: provider.name,
        model,
        attempt: attempt + 1,
        status: response.status,
        contentType: response.headers.get('content-type'),
        requestId: response.headers.get('x-request-id'),
        ...summarizeCloudResponse(result)
      })}`);
      if (!response.ok) {
        const detail = result?.error?.message || result?.message || result?.detail;
        throw new Error(`${provider.name} returned HTTP ${response.status}${detail ? `: ${detail}` : '. Check the URL, model, and API key.'}`);
      }
      const choices = Array.isArray(result?.choices) ? result.choices : [];
      const choice = choices.find(item => item?.message?.tool_calls?.length)
        || choices.find(item => item?.message?.content || item?.text)
        || choices[0];
      const malformedFunctionCall = /MALFORMED_FUNCTION_CALL/i.test(String(choice?.finish_reason || ''));
      if (malformedFunctionCall) {
        this.output.appendLine(`[${new Date().toISOString()}] cloud malformed function-call response ${JSON.stringify({
          provider: provider.name,
          model,
          attempt: attempt + 1,
          finishReason: choice?.finish_reason
        })}`);
        if (attempt < 2) {
          requestMessages = buildMalformedFunctionFallback(messages);
          continue;
        }
      }
      const content = choice?.message?.content;
      const contentParts = Array.isArray(content)
        ? content.map(part => typeof part === 'string' ? part : part?.text || part?.content).filter(part => typeof part === 'string').join('')
        : undefined;
      const toolCallContent = cloudToolCallContent(choice, SUPPORTED_TOOLS);
      const outputParts = Array.isArray(result?.output)
        ? result.output.flatMap(item => Array.isArray(item?.content) ? item.content : [])
          .map(part => part?.text || part?.content).filter(part => typeof part === 'string').join('')
        : undefined;
      const answer = [
        toolCallContent,
        typeof content === 'string' ? content : undefined,
        contentParts,
        choice?.text,
        result?.output_text,
        outputParts,
        result?.response,
        result?.text
      ].find(value => typeof value === 'string' && value.trim().length > 0);
      if (answer) {
        result.choices = [{ ...(choice || {}), message: { ...(choice?.message || {}), content: answer } }];
        if (toolCallContent) {
          this.output.appendLine(`[${new Date().toISOString()}] cloud function call accepted ${JSON.stringify({
            provider: provider.name,
            model,
            tool: choice?.message?.tool_calls?.[0]?.function?.name,
            additionalCalls: Math.max(0, (choice?.message?.tool_calls?.length || 0) - 1)
          })}`);
        }
        return result;
      }
      if (provider.preset === 'pwaapps' && attempt === 0) continue;
      const detail = result?.error?.message || result?.message || result?.detail;
      const finishReason = choice?.finish_reason || result?.status;
      this.output.show(true);
      throw new Error(detail
        ? `${provider.name} returned no chat completion text: ${detail}. See Output > LocalCoder for response diagnostics.`
        : `${provider.name} returned no chat completion text${finishReason ? ` (${finishReason})` : ''}. Try another chat model or retry the request. See Output > LocalCoder for response diagnostics.`);
    }
  }
  databaseKey() { return 'localcoder.database.v1'; }
  normalizeDatabase(value) {
    const type = String(value.type || 'postgresql').toLowerCase();
    const defaults = { mariadb: 3306, mysql: 3306, mssql: 1433, postgresql: 5432 };
    if (!['sqlite', 'mariadb', 'mysql', 'mssql', 'postgresql'].includes(type)) throw new Error('Unsupported database type.');
    const config = { type, name: String(value.name || '').trim(), host: String(value.host || '').trim(), port: value.port ? Number(value.port) : defaults[type], auth: String(value.auth || 'password'), user: String(value.user || '').trim(), file: String(value.file || '').trim() };
    if (type === 'sqlite') {
      if (!config.file) throw new Error('Choose a SQLite database file.');
    } else {
      if (!config.host) throw new Error('Database address is required.');
      if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Port must be between 1 and 65535.');
      if (config.auth !== 'integrated' && !config.user) throw new Error('User name is required for password authentication.');
    }
    return config;
  }
  async loadDatabase() {
    const config = this.context.workspaceState.get(this.databaseKey(), { type: 'postgresql', auth: 'password' });
    const password = await this.context.secrets.get(`${this.databaseKey()}.password`) || '';
    this.post({ type: 'databaseConfig', value: { ...config, password } });
  }
  async saveDatabase(value) {
    try {
      const config = this.normalizeDatabase(value);
      await this.context.workspaceState.update(this.databaseKey(), config);
      if (value.password) await this.context.secrets.store(`${this.databaseKey()}.password`, String(value.password));
      else await this.context.secrets.delete(`${this.databaseKey()}.password`);
      this.post({ type: 'databaseResult', ok: true, saved: true, text: 'Database connection settings saved securely.' });
    } catch (error) { this.post({ type: 'databaseResult', ok: false, text: error.message }); }
  }
  async testDatabase(value) {
    try {
      const config = this.normalizeDatabase(value);
      if (config.type === 'sqlite') {
        const target = path.isAbsolute(config.file) ? config.file : path.join(workspaceRoot(), config.file);
        await fs.access(path.dirname(target));
        const existing = await fs.stat(target).catch(() => null);
        if (existing && !existing.isFile()) throw new Error('SQLite path is not a file.');
        this.post({ type: 'databaseResult', ok: true, text: existing ? 'SQLite database file is accessible.' : 'SQLite folder is accessible; the database file can be created.' });
        return;
      }
      await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: config.host, port: config.port });
        const timeout = setTimeout(() => socket.destroy(new Error('Connection timed out.')), 5000);
        socket.once('connect', () => { clearTimeout(timeout); socket.end(); resolve(); });
        socket.once('error', error => { clearTimeout(timeout); reject(error); });
      });
      this.post({ type: 'databaseResult', ok: true, text: `Server is reachable at ${config.host}:${config.port}. Save the settings to use this connection.` });
    } catch (error) { this.post({ type: 'databaseResult', ok: false, text: `Connection failed: ${error.message}` }); }
  }
  async openDiff(id) {
    const change = changeHistory.get(id);
    if (!change) throw new Error('This change snapshot is no longer available');
    await vscode.commands.executeCommand(
      'vscode.diff',
      snapshotUri('localcoder-before', change),
      snapshotUri('localcoder-after', change),
      `LocalCoder: ${change.path} (before ↔ after)`,
      { preview: true }
    );
  }
  async manageSkills(action) {
    const selected = action || await vscode.window.showQuickPick([
      { label: 'Edit project details', value: 'project' },
      { label: 'Add workspace skill', value: 'workspace-add' },
      { label: 'Edit workspace skill', value: 'workspace-edit' },
      { label: 'Add global skill', value: 'global-add' },
      { label: 'Edit global skill', value: 'global-edit' }
    ], { title: 'LocalCoder skills', placeHolder: 'Choose what to manage' });
    const value = typeof selected === 'string' ? selected : selected?.value;
    if (!value) return;
    const root = workspaceRoot();
    if (value === 'project') {
      return openMarkdown(path.join(root, '.localcoder', 'project.md'), '# Project details\n\nDescribe the architecture, commands, conventions, constraints, and goals for this workspace.\n');
    }
    const global = value.startsWith('global-');
    const directory = global
      ? path.join(await findAppRoot(this.context), '.localcoder', 'global-skills')
      : path.join(root, '.localcoder', 'skills');
    let name;
    if (value.endsWith('-add')) {
      const entered = await vscode.window.showInputBox({ title: `New ${global ? 'global' : 'workspace'} skill`, prompt: 'Skill name', placeHolder: 'testing-rules' });
      if (entered === undefined) return;
      name = safeSkillName(entered);
    } else {
      const files = await markdownFiles(directory);
      if (!files.length) throw new Error(`No ${global ? 'global' : 'workspace'} skills exist yet`);
      const picked = await vscode.window.showQuickPick(files, { title: `Edit ${global ? 'global' : 'workspace'} skill` });
      if (!picked) return;
      name = picked.slice(0, -3);
    }
    return openMarkdown(path.join(directory, `${name}.md`), `# ${name}\n\nDescribe the instructions LocalCoder should follow.\n`);
  }
  async messagesForRequest(cloud = false) {
    const messages = [...this.history];
    const root = workspaceRoot();
    const contextParts = [];
    const bundledSkillsDirectory = path.join(this.context.extensionPath, 'skills');
    for (const file of await markdownFiles(bundledSkillsDirectory)) {
      const content = await fs.readFile(path.join(bundledSkillsDirectory, file), 'utf8');
      contextParts.push(`## Built-in global skill: ${file.slice(0, -3)}\n${content}`);
    }
    try {
      const globalSkillsDirectory = path.join(await findAppRoot(this.context), '.localcoder', 'global-skills');
      for (const file of await markdownFiles(globalSkillsDirectory)) {
        const content = await fs.readFile(path.join(globalSkillsDirectory, file), 'utf8');
        contextParts.push(`## Global skill: ${file.slice(0, -3)}\n${content}`);
      }
    } catch { /* app root may be unavailable while only the extension is installed */ }
    const projectFile = path.join(root, '.localcoder', 'project.md');
    if (await exists(projectFile)) contextParts.push(`## Project details\n${(await fs.readFile(projectFile, 'utf8')).slice(0, 30000)}`);
    const skillsDirectory = path.join(root, '.localcoder', 'skills');
    for (const file of await markdownFiles(skillsDirectory)) {
      const content = await fs.readFile(path.join(skillsDirectory, file), 'utf8');
      contextParts.push(`## Workspace skill: ${file.slice(0, -3)}\n${content}`);
      if (contextParts.join('\n').length > 50000) break;
    }
    if (contextParts.length) messages.splice(1, 0, { role: 'system', content: contextParts.join('\n\n').slice(0, 50000) });
    if (cloud) return fitChatMessages(messages, 24000);
    let characterBudget = 12000;
    try {
      const status = await api('/api/status');
      const contextSize = Number(status.config?.contextSize || 4096);
      const maxTokens = Number(status.config?.maxTokens || 1024);
      characterBudget = Math.max(8000, Math.min(24000, Math.floor((contextSize - maxTokens - 512) * 3)));
    } catch { /* use conservative fallback */ }
    return fitChatMessages(messages, characterBudget);
  }
  async agent(text) {
    if (!text.trim()) return;
    if (this.currentController || this.updatingCloud) return;
    const settings = this.cloudSettings();
    const cloud = settings.providers.find(item => item.id === settings.active);
    if (settings.active && !cloud) throw new Error('Select a saved cloud AI service.');
    this.currentController = new AbortController();
    const agentStartedAt = Date.now();
    this.history.push({ role: 'user', content: text });
    this.emit({ type: 'user', text });
    this.post({ type: 'busy', value: true, startedAt: agentStartedAt });
    const maxSteps = vscode.workspace.getConfiguration('localcoder').get('agent.maxSteps', 30);
    let malformedRetries = 0;
    let lastToolSignature = '';
    let lastToolOutput = '';
    let repeatedToolCount = 0;
    const readPaths = new Set();
    let successfulChanges = 0;
    let successfulDotnetBuild = false;
    let dotnetBuildReminderSent = false;
    let dotnetImplementationReminderCount = 0;
    let dotnetFeatureReminderCount = 0;
    let dotnetCreationProjectPath = '';
    const requiresDotnetCreation = /\b(?:create|make|scaffold|generate)\b/i.test(text)
      && /\b(?:app|application|project|website|web app)\b/i.test(text)
      && /\b(?:dotnet|\.net(?:\s*core)?|netcore|asp\.net|c#|\.csproj)\b/i.test(text);
    const requiresDotnetBuild = /\b(?:create|build|make|implement|scaffold|generate)\b/i.test(text)
      && /\b(?:app|application|project|website|web app)\b/i.test(text)
      && /\b(?:dotnet|\.net(?:\s*core)?|netcore|asp\.net|c#|\.csproj)\b/i.test(text);
    const verifiedChanges = [];
    try {
      if (requiresDotnetCreation) {
        const versionMatch = /\b(?:dotnet|\.net(?:\s*core)?|netcore|asp\.net)\s*(\d{1,2})\b/i.exec(text);
        const sdkMajor = versionMatch?.[1] || '10';
        const requestedName = /\b(?:named|called)\s+([a-z][a-z0-9_.-]*)\b/i.exec(text)?.[1];
        const appName = (requestedName || 'MyApp').replace(/[^a-zA-Z0-9_.-]/g, '') || 'MyApp';
        const projectPath = `src/${appName}`;
        dotnetCreationProjectPath = projectPath;
        const template = /\b(?:mvc|login|razor|web(?:site|\s*app)?|bootstrap)\b/i.test(text) ? 'mvc' : 'console';
        this.post({ type: 'phase', text: 'Checking the .NET SDK before project creation' });
        this.emit({ type: 'tool', text: 'project_command: dotnet check-sdk .' });
        let sdkOutput = await runTool({ tool: 'project_command', ecosystem: 'dotnet', action: 'check-sdk', path: '.', args: [] });
        this.history.push({ role: 'user', content: `Mandatory .NET SDK preflight result:\n${sdkOutput}` });
        const hasRequestedSdk = output => new RegExp(`(?:^|\\n)${sdkMajor}\\.\\d+\\.\\d+`, 'm').test(output);
        if (!hasRequestedSdk(sdkOutput)) {
          this.post({ type: 'phase', text: `Waiting for confirmation to install .NET ${sdkMajor} SDK` });
          this.emit({ type: 'tool', text: `project_command: dotnet install-sdk . ${sdkMajor}` });
          const installOutput = await runTool({ tool: 'project_command', ecosystem: 'dotnet', action: 'install-sdk', path: '.', args: [sdkMajor] });
          this.history.push({ role: 'user', content: `Mandatory .NET SDK installation result:\n${installOutput}` });
          if (!/exited with code 0\b/.test(installOutput)) {
            this.emit({ type: 'error', text: installOutput, durationMs: Date.now() - agentStartedAt });
            this.persist();
            return;
          }
          sdkOutput = await runTool({ tool: 'project_command', ecosystem: 'dotnet', action: 'check-sdk', path: '.', args: [] });
          this.history.push({ role: 'user', content: `Post-install .NET SDK check result:\n${sdkOutput}` });
        }
        if (!hasRequestedSdk(sdkOutput)) {
          const missingSdkMessage = `The required .NET ${sdkMajor} SDK is not available after installation. Restart VS Code if it was just installed, then retry.\n${sdkOutput}`;
          this.emit({ type: 'error', text: missingSdkMessage, durationMs: Date.now() - agentStartedAt });
          this.persist();
          return;
        }
        const projectTarget = safePath(projectPath);
        const projectEntries = await fs.readdir(projectTarget).catch(() => []);
        const existingProject = projectEntries.some(name => /\.(?:csproj|fsproj|vbproj|sln)$/i.test(name));
        if (!existingProject) {
          const createArgs = [template, '--framework', `net${sdkMajor}.0`, '--force'];
          this.post({ type: 'phase', text: `Creating ${template} project ${projectPath}` });
          this.emit({ type: 'tool', text: `project_command: dotnet create ${projectPath} ${createArgs.join(' ')}` });
          const createOutput = await runTool({ tool: 'project_command', ecosystem: 'dotnet', action: 'create', path: projectPath, args: createArgs });
          this.history.push({ role: 'user', content: `Mandatory dotnet new result for ${projectPath}:\n${createOutput}` });
          if (!/exited with code 0\b/.test(createOutput)) {
            this.emit({ type: 'error', text: createOutput, durationMs: Date.now() - agentStartedAt });
            this.persist();
            return;
          }
        } else {
          this.history.push({ role: 'user', content: `A scaffolded .NET project already exists at ${projectPath}. It was preserved. Inspect its concrete files and implement the requested features there.` });
          this.emit({ type: 'tool', text: `Verified existing .NET project: ${projectPath}` });
        }
        const scaffoldFiles = [];
        await collectFiles(projectTarget, workspaceRoot(), scaffoldFiles);
        this.history.push({ role: 'user', content: `ORIGINAL REQUEST:\n${text}\n\nThe .NET project scaffold is ready at ${projectPath}. Existing files:\n${scaffoldFiles.slice(0, 80).join('\n')}\n\nScaffolding did NOT implement the original request. Begin implementation now. Your next response must be exactly one tool call: read_file for a concrete relevant scaffold file under ${projectPath} (usually Program.cs, appsettings.json, a controller, or a Razor view). After each real tool result, continue with one read_file or one complete write_file. Implement every requested controller/model/view/configuration/static asset. Do not answer with prose and do not claim completion. The extension performs the final build only after verified file changes.` });
      }
      const privateToolUrl = requestedPrivateToolUrl(text);
      if (privateToolUrl) {
        this.post({ type: 'phase', text: 'Waiting for confirmation to open tool website' });
        this.emit({ type: 'tool', text: `open external browser: ${privateToolUrl}` });
        const approved = (await vscode.window.showWarningMessage(
          `LocalCoder wants to open this third-party tool in your default browser:\n${privateToolUrl}`,
          { modal: true, detail: 'The page is hosted by itools4u.com. You can choose files and save results yourself in the browser.' },
          'Open'
        )) === 'Open';
        let message = `Opening the tool was cancelled. No files were uploaded.\n${privateToolUrl}`;
        let failed = false;
        if (approved) {
          try {
            const opened = await vscode.env.openExternal(vscode.Uri.parse(privateToolUrl));
            if (!opened) throw new Error('VS Code could not open the default browser.');
            message = `Opened ${privateToolUrl} in your default browser. Choose the files and download results yourself. Verify the site's privacy information before uploading sensitive files.`;
          } catch (error) {
            failed = true;
            message = `Could not open ${privateToolUrl}: ${error.message}`;
          }
        }
        this.history.push({ role: 'assistant', content: message });
        this.emit({ type: failed ? 'error' : 'assistant', text: message, durationMs: Date.now() - agentStartedAt });
        this.persist();
        return;
      }
      const localBrowserPath = requestedLocalBrowserFile(text);
      if (localBrowserPath) {
        this.post({ type: 'phase', text: `Opening ${localBrowserPath} in local browser` });
        this.emit({ type: 'tool', text: `open_local_file: ${localBrowserPath}` });
        const output = await runTool({ tool: 'open_local_file', path: localBrowserPath });
        this.history.push({ role: 'assistant', content: output });
        this.emit({ type: output.startsWith('Tool error:') ? 'error' : 'assistant', text: output, durationMs: Date.now() - agentStartedAt });
        this.persist();
        return;
      }
      const directUrl = explicitOpenUrl(text);
      if (directUrl) {
        this.post({ type: 'phase', text: 'Waiting for confirmation to open URL' });
        this.emit({ type: 'tool', text: `open_url: ${directUrl}` });
        const outputs = [await runTool({ tool: 'open_url', url: directUrl })];
        if (outputs[0].startsWith('Opened ')) {
          const profile = requestedScreenshotProfile(text);
          const backgroundColor = requestedBackgroundColor(text);
          if (backgroundColor) {
            this.post({ type: 'phase', text: 'Waiting for confirmation to apply local CSS' });
            this.emit({ type: 'tool', text: `browser_set_css: body background ${backgroundColor}` });
            outputs.push(await runTool({ tool: 'browser_set_css', url: directUrl, profile: profile || 'desktop', visible: !profile, selector: 'html, body', css: `background: ${backgroundColor} !important; background-color: ${backgroundColor} !important` }));
          }
          if (profile) {
            this.post({ type: 'phase', text: `Capturing ${profile} screenshot` });
            this.emit({ type: 'tool', text: `browser_screenshot: ${directUrl} (${profile})` });
            outputs.push(await runTool({ tool: 'browser_screenshot', url: directUrl, profile, fullPage: true }));
          }
        }
        const finalText = outputs[0].startsWith('User denied')
          ? `The web address was not opened because confirmation was declined.\n${directUrl}`
          : outputs.join('\n\n');
        this.history.push({ role: 'assistant', content: finalText });
        this.emit({ type: 'assistant', text: finalText, durationMs: Date.now() - agentStartedAt });
        this.persist();
        return;
      }
      for (let step = 0; step < maxSteps; step++) {
        const label = cloud?.name || 'Local model';
        this.post({ type: 'phase', text: `${label} is ${step === 0 ? 'thinking' : 'continuing'}` });
        const messages = await this.messagesForRequest(!!cloud);
        const signal = this.currentController.signal;
        const result = cloud ? await this.cloudChat(cloud, messages, signal)
          : await api('/api/chat', { method: 'POST', body: JSON.stringify({ messages, useRag: true }), signal });
        const answer = result.choices?.[0]?.message?.content || '';
        this.output.appendLine(`[${new Date().toISOString()}] model response\n${answer}\n`);
        this.history.push({ role: 'assistant', content: answer });
        const tool = parseTool(answer);
        if (!tool && resemblesToolCall(answer)) {
          if (malformedRetries >= 1) {
            this.output.show(true);
            const rawPreview = answer.trim().slice(0, 4000) || '(empty response)';
            this.emit({ type: 'error', text: `The model returned an invalid tool call twice. The LocalCoder output panel has been opened. Raw response:\n\n${rawPreview}` });
            return;
          }
          malformedRetries++;
          const correction = fabricatedToolTranscript(answer)
            ? 'You invented a tool transcript or used unavailable tools. Do not write Tool call/Tool result text. insert and append do not exist. First call read_file for the existing file using one JSON object only. After its real result, use one write_file call containing the complete updated file.'
            : 'Your tool call could not be parsed. For a file write, retry using exactly <write_file path="relative/path"> followed by the complete raw file content and </write_file>. Do not use JSON or Markdown fences.';
          this.history.push({ role: 'user', content: correction });
          this.emit({ type: 'tool', text: 'Retrying malformed tool call' });
          this.persist();
          continue;
        }
        malformedRetries = 0;
        if (!tool) {
          if (requiresDotnetCreation && successfulChanges === 0) {
            if (dotnetImplementationReminderCount < 3) {
              dotnetImplementationReminderCount++;
              const programPath = `${dotnetCreationProjectPath}/Program.cs`;
              const programWasRead = readPaths.has(path.relative(workspaceRoot(), safePath(programPath)).toLowerCase());
              const requiredAction = programWasRead
                ? `Program.cs was already read. Do not read it again. Your next response must be one complete write_file tool call for a concrete file required by the original request. If Program.cs needs changes, write the complete updated ${programPath}; otherwise read a different concrete file.`
                : `Your next response must be exactly one tool call: {"tool":"read_file","path":"${programPath}"}.`;
              this.history.push({ role: 'user', content: `ORIGINAL REQUEST:\n${text}\n\nImplementation is still required (attempt ${dotnetImplementationReminderCount}/3). dotnet new only created the starter template. ${requiredAction} Continue reading different required files and writing complete implementations until every part of the original request is implemented.` });
              this.post({ type: 'phase', text: 'Implementing requested .NET features' });
              this.persist();
              continue;
            }
            const finalText = `The .NET project was scaffolded at ${dotnetCreationProjectPath}, but the local model did not produce any verified feature changes after three implementation retries. No completion is claimed.`;
            this.history[this.history.length - 1] = { role: 'assistant', content: finalText };
            this.emit({ type: 'error', text: finalText, durationMs: Date.now() - agentStartedAt });
            this.persist();
            return;
          }
          if (requiresDotnetCreation && successfulChanges > 0 && !successfulDotnetBuild) {
            const projectFiles = [];
            await collectFiles(safePath(dotnetCreationProjectPath), workspaceRoot(), projectFiles, 250);
            const projectTextParts = [];
            for (const file of projectFiles.filter(file => /\.(?:cs|cshtml|json|css|js|csproj)$/i.test(file))) {
              try { projectTextParts.push(`${file}\n${(await fs.readFile(safePath(file), 'utf8')).slice(0, 30000)}`); } catch { /* skip unreadable files */ }
            }
            const projectText = projectTextParts.join('\n');
            const gaps = [];
            if (/\b(?:login|log-in|sign\s*in|authentication)\b/i.test(text) && !/\blogin\b|sign\s*in/i.test(projectText)) gaps.push('a login/sign-in page and its controller or endpoint');
            if (/\bbootstrap\b/i.test(text) && !/bootstrap/i.test(projectText)) gaps.push('Bootstrap references or styling');
            if (/\bsa\b[\s\S]{0,40}\buser|\bpassword\b[\s\S]{0,40}\bappsettings?\b/i.test(text)) {
              const appSettingsText = projectTextParts.filter(part => /appsettings(?:\.\w+)?\.json/i.test(part)).join('\n');
              if (!/\bsa\b/i.test(appSettingsText) || !/password/i.test(appSettingsText)) gaps.push('the requested sa user and password configuration in appsettings.json');
            }
            if (gaps.length) {
              if (dotnetFeatureReminderCount < 3) {
                dotnetFeatureReminderCount++;
                this.history.push({ role: 'user', content: `The project is still missing requested functionality: ${gaps.join('; ')}. Do not build or summarize yet. Inspect concrete files and use complete write_file calls to implement these items. ORIGINAL REQUEST:\n${text}` });
                this.post({ type: 'phase', text: 'Completing missing .NET features' });
                this.persist();
                continue;
              }
              const incompleteText = `The starter project cannot be marked complete because these requested features are still missing: ${gaps.join('; ')}.`;
              this.history[this.history.length - 1] = { role: 'assistant', content: incompleteText };
              this.emit({ type: 'error', text: incompleteText, durationMs: Date.now() - agentStartedAt });
              this.persist();
              return;
            }
            this.post({ type: 'phase', text: `Building ${dotnetCreationProjectPath}` });
            this.emit({ type: 'tool', text: `project_command: dotnet build ${dotnetCreationProjectPath}` });
            const buildOutput = await runTool({ tool: 'project_command', ecosystem: 'dotnet', action: 'build', path: dotnetCreationProjectPath, args: [] });
            this.history.push({ role: 'user', content: `Mandatory final .NET build result:\n${buildOutput}` });
            if (/\bexited with code 0\b/.test(buildOutput)) {
              successfulDotnetBuild = true;
              this.post({ type: 'phase', text: 'Preparing verified completion summary' });
              this.persist();
              continue;
            }
            this.history.push({ role: 'user', content: 'The build failed. Inspect the reported compiler errors, fix the concrete project files, and let the extension build again. Do not claim completion.' });
            this.post({ type: 'phase', text: 'Fixing .NET build errors' });
            this.persist();
            continue;
          }
          if (requiresDotnetBuild && !successfulDotnetBuild) {
            if (!dotnetBuildReminderSent) {
              dotnetBuildReminderSent = true;
              this.history.push({ role: 'user', content: 'Do not claim this .NET application is complete yet. Inspect the workspace for its .csproj, create any missing project files and requested features, then run project_command with ecosystem "dotnet", action "build", and the project directory. Continue fixing build errors until the build exits with code 0. If blocked, report the concrete blocker without claiming success.' });
              this.post({ type: 'phase', text: 'Verifying the .NET project build' });
              this.persist();
              continue;
            }
            const verifiedSummary = verifiedChanges.length
              ? `\n\nVerified filesystem changes:\n${verifiedChanges.map(change => `- ${change.kind[0].toUpperCase() + change.kind.slice(1)} ${change.path}`).join('\n')}`
              : '';
            const finalText = `The .NET application is not marked complete because a successful project build was not verified. Check the project files and build errors, then retry.${verifiedSummary}`;
            this.history[this.history.length - 1] = { role: 'assistant', content: finalText };
            this.emit({ type: 'error', text: finalText, durationMs: Date.now() - agentStartedAt });
            this.persist();
            return;
          }
          const generatedContent = generatedFileContent(text, answer);
          const generatedPath = inferredCreatePath(text, generatedContent);
          if (generatedContent && generatedPath) {
            this.post({ type: 'phase', text: `Creating ${generatedPath}` });
            this.emit({ type: 'tool', text: `Recovered generated content and requested write_file: ${generatedPath}` });
            let output;
            try {
              const generatedTarget = safePath(generatedPath);
              if (await exists(generatedTarget)) {
                this.post({ type: 'phase', text: `Reading existing ${generatedPath} before update` });
                await runTool({ tool: 'read_file', path: generatedPath }, () => {}, readPaths);
                this.emit({ type: 'tool', text: `Verified existing file before update: ${generatedPath}` });
              }
              output = await runTool({ tool: 'write_file', path: generatedPath, content: generatedContent }, change => { successfulChanges++; verifiedChanges.push(change); this.emit({ type: 'change', change }); }, readPaths);
            }
            catch (error) { output = `Tool error: ${error.message}`; }
            this.history.push({ role: 'user', content: `Tool result:\n${output}` });
            if (requiresDotnetBuild) {
              this.persist();
              continue;
            }
            const finalText = output.startsWith('Verified filesystem operation:')
              ? `${output}\n\nCreated ${generatedPath} from the generated content.`
              : output;
            this.history.push({ role: 'assistant', content: finalText });
            this.emit({ type: output.startsWith('Tool error:') ? 'error' : 'assistant', text: finalText, durationMs: Date.now() - agentStartedAt });
            this.persist();
            return;
          }
          if (fabricatedToolTranscript(answer) && successfulChanges === 0) {
            this.emit({ type: 'error', text: 'The model claimed a file operation that was not executed. No file was changed. Retry with a smaller request; LocalCoder will require read_file before editing.' });
            return;
          }
          const internalOnly = /^\s*(?:\[Previous tool call omitted after execution\]|Tool (?:call|result):?)\s*$/i.test(answer);
          const verifiedSummary = verifiedChanges.length
            ? `Verified changes:\n${verifiedChanges.map(change => `- ${change.kind[0].toUpperCase() + change.kind.slice(1)} ${change.path}`).join('\n')}`
            : '';
          const finalText = internalOnly || !answer.trim() ? verifiedSummary || 'Completed.' : verifiedSummary ? `${answer.trim()}\n\n${verifiedSummary}` : answer;
          this.history[this.history.length - 1] = { role: 'assistant', content: finalText };
          this.emit({ type: 'assistant', text: finalText, sources: result.localcoder?.sources || [], durationMs: Date.now() - agentStartedAt }); return;
        }
        if (tool.tool === 'write_file' && isPlaceholderPath(tool.path)) {
          const inferredPath = inferredCreatePath(text, tool.content);
          if (inferredPath) {
            tool.path = inferredPath;
            this.emit({ type: 'tool', text: `Replaced placeholder path with inferred file name: ${inferredPath}` });
          } else {
            this.history.push({ role: 'user', content: 'Tool error: You used the literal example path relative/path. Choose a specific filename from the user request, such as index.html or src/app.js, and retry write_file with the complete content.' });
            this.emit({ type: 'tool', text: 'Rejected placeholder path; asking model for a specific filename' });
            continue;
          }
        }
        if (!SUPPORTED_TOOLS.includes(tool.tool)) {
          this.history.push({ role: 'user', content: `Tool error: ${tool.tool} is unavailable. Use read_file first, then write_file with the complete file content.` });
          this.emit({ type: 'tool', text: `Rejected unsupported tool: ${tool.tool}` });
          continue;
        }
        if (tool.tool === 'git_command' && (!Array.isArray(tool.args) || tool.args.length === 0)) {
          this.history.push({ role: 'user', content: 'Tool error: git_command requires args as a non-empty array of strings, for example {"tool":"git_command","parameters":{"args":["status","--short","--branch"]}}. Retry once with concrete arguments; do not repeat an empty command.' });
          this.emit({ type: 'tool', text: 'Rejected git_command without arguments' });
          this.persist();
          continue;
        }
        if (['read_file', 'write_file', 'delete_file', 'rename_file', 'open_local_file'].includes(tool.tool) && typeof tool.path !== 'string') {
          this.history.push({ role: 'user', content: `Tool error: ${tool.tool} requires a concrete workspace-relative file path. Retry with one valid tool object containing path; never omit it and never use an absolute path.` });
          this.emit({ type: 'tool', text: `Rejected ${tool.tool} without a file path` });
          this.persist();
          continue;
        }
        if (requiresDotnetBuild && ['open_url', 'open_local_file', 'browser_screenshot', 'browser_inspect', 'browser_action', 'browser_set_css', 'http_request', 'download_file'].includes(tool.tool)) {
          this.history.push({ role: 'user', content: `Tool error: ${tool.tool} is unrelated to this .NET project creation request and was not executed. Continue with project_command, list_files, read_file for concrete files, write_file, and the required dotnet build.` });
          this.emit({ type: 'tool', text: `Rejected unrelated ${tool.tool} during .NET project creation` });
          this.persist();
          continue;
        }
        if (requiresDotnetBuild && ['read_file', 'delete_file', 'rename_file'].includes(tool.tool)) {
          const target = safePath(tool.path || '.');
          const targetStat = await fs.stat(target).catch(() => null);
          if (targetStat?.isDirectory()) {
            if (tool.tool === 'read_file') {
              tool.tool = 'list_files';
              this.history.push({ role: 'user', content: `The requested path ${tool.path} is a directory, so LocalCoder safely changed read_file to list_files. Use the returned filenames and read concrete files next.` });
              this.emit({ type: 'tool', text: `Changed directory read to list_files: ${tool.path}` });
            } else {
            this.history.push({ role: 'user', content: `Tool error: ${tool.path} is a project directory, not a file. Do not use ${tool.tool} on it and do not delete it. Use list_files for that directory, then read or edit a concrete file such as its .csproj, Program.cs, appsettings.json, or Razor view.` });
            this.emit({ type: 'tool', text: `Rejected ${tool.tool} on project directory: ${tool.path}` });
            this.persist();
            continue;
            }
          }
        }
        this.history[this.history.length - 1] = { role: 'assistant', content: `Tool call: ${tool.tool} ${tool.path || tool.query || ''}`.trim() };
        if (tool.tool === 'write_file' && !isPlaceholderPath(tool.path)) {
          const writeTarget = safePath(tool.path);
          const relativeWriteTarget = path.relative(workspaceRoot(), writeTarget).toLowerCase();
          if (await exists(writeTarget) && !readPaths.has(relativeWriteTarget)) {
            this.post({ type: 'phase', text: `Reading existing ${tool.path} before update` });
            await runTool({ tool: 'read_file', path: tool.path }, () => {}, readPaths);
            this.emit({ type: 'tool', text: `Verified existing file before update: ${tool.path}` });
          }
        }
        const toolSignature = JSON.stringify(tool);
        if (toolSignature === lastToolSignature) {
          repeatedToolCount++;
          this.emit({ type: 'tool', text: `Duplicate ${tool.tool} was not executed again: ${tool.path || tool.query || ''}` });
          if (repeatedToolCount >= 3) {
            const finalText = `Stopped because the model repeated the same tool call ${repeatedToolCount} times without making progress. Last tool: ${tool.tool}${tool.path ? ` ${tool.path}` : ''}${tool.query ? ` ${tool.query}` : ''}.`;
            this.emit({ type: 'error', text: finalText, durationMs: Date.now() - agentStartedAt });
            this.persist();
            return;
          }
          const duplicateCorrection = tool.tool === 'read_file'
            ? `The file ${tool.path} was already read successfully. Do not read it again. Use the content below and make progress with exactly one write_file call containing the complete updated file, or read a different concrete file required by the user.\n\nExisting file content:\n${lastToolOutput || '(empty file)'}`
            : `Duplicate tool call was not executed. Original tool result:\n${lastToolOutput || 'No successful result was recorded.'}\nUse only that result as evidence; do not claim additional effects. If it reports an error or denial, address it instead of claiming success.`;
          this.history.push({ role: 'user', content: duplicateCorrection });
          this.persist();
          continue;
        }
        lastToolSignature = toolSignature;
        repeatedToolCount = 0;
        this.post({ type: 'phase', text: `Running tool: ${tool.tool}` });
        const toolDetails = tool.tool === 'project_command'
          ? `${tool.ecosystem || '?'} ${tool.action || '?'} ${tool.path || '.'}${Array.isArray(tool.args) && tool.args.length ? ` ${tool.args.join(' ')}` : ''}`
          : tool.tool === 'git_command'
            ? Array.isArray(tool.args) ? `git ${tool.args.join(' ')}` : 'git (invalid args)'
          : tool.tool === 'ask_user'
            ? String(tool.question || '').slice(0, 160)
          : tool.path || tool.query || '';
        this.emit({ type: 'tool', text: `${tool.tool}: ${toolDetails}` });
        let output;
        try { output = await runTool(tool, change => { successfulChanges++; verifiedChanges.push(change); this.emit({ type: 'change', change }); }, readPaths); } catch (e) { output = `Tool error: ${e.message}`; }
        lastToolOutput = output;
        if (tool.tool === 'project_command' && tool.ecosystem === 'dotnet' && tool.action === 'build' && /\bexited with code 0\b/.test(output)) {
          successfulDotnetBuild = true;
        }
        if (requiresDotnetBuild && ['write_file', 'delete_file', 'rename_file'].includes(tool.tool) && output.startsWith('Verified filesystem operation:')) {
          successfulDotnetBuild = false;
        }
        this.history.push({ role: 'user', content: `Tool result:\n${output}` });
        this.persist();
        if (output.startsWith('No change:') && !requiresDotnetBuild) {
          this.emit({ type: 'assistant', text: output, durationMs: Date.now() - agentStartedAt });
          return;
        }
      }
      this.emit({ type: 'error', text: `Agent stopped after ${maxSteps} steps. Increase localcoder.agent.maxSteps to continue longer.` });
    } catch (error) {
      if (this.currentController?.signal.aborted) this.emit({ type: 'tool', text: 'Stopped by user' });
      else throw error;
    } finally {
      this.currentController = null;
      this.post({ type: 'busy', value: false });
    }
  }
}

function html(webview, mediaRoot, version) {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.js'));
  return `<!doctype html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src ${webview.cspSource}"><style>
  body{padding:0;color:var(--vscode-foreground);font:13px var(--vscode-font-family);height:100vh;display:flex;flex-direction:column}header{padding:10px;border-bottom:1px solid var(--vscode-panel-border);display:flex;gap:8px;align-items:center}.header-spacer{flex:1}.header-button{margin:0;padding:5px 8px;min-width:30px;background:transparent;color:var(--vscode-foreground);font-size:16px;line-height:1}.header-button:hover{background:var(--vscode-toolbar-hoverBackground)}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#ef4444;flex:none}.dot.ok{background:#22c55e}#state{white-space:nowrap}.footer-status{display:inline-flex;align-items:center;gap:7px;margin-left:9px;color:var(--vscode-descriptionForeground);font-size:11px}.header-version{color:var(--vscode-descriptionForeground);font-size:12px;white-space:nowrap}#chat{flex:1;overflow:auto;padding:10px}.msg{margin:0 0 12px;padding:9px;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere}.user{background:var(--vscode-textBlockQuote-background)}.assistant{border:1px solid var(--vscode-panel-border)}.tool{opacity:.75;font-size:12px}.error{color:var(--vscode-errorForeground)}.change{margin:0 0 12px;border:1px solid var(--vscode-panel-border);border-radius:6px;overflow:hidden}.change-head{padding:8px;background:var(--vscode-editor-inactiveSelectionBackground);font-weight:600}.change-path{display:block;margin-top:3px;font-family:var(--vscode-editor-font-family);font-weight:400;word-break:break-all}.change-stats{padding:6px 8px;font-size:12px}.plus{color:var(--vscode-gitDecoration-addedResourceForeground,#3fb950)}.minus{color:var(--vscode-gitDecoration-deletedResourceForeground,#f85149)}.diff-preview{margin:0;padding:8px;max-height:220px;overflow:auto;background:var(--vscode-textCodeBlock-background);font:11px var(--vscode-editor-font-family);white-space:pre}.change button{margin:0 8px 8px}footer{padding:10px;border-top:1px solid var(--vscode-panel-border)}textarea{box-sizing:border-box;width:100%;min-height:72px;resize:vertical;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);padding:8px}button{margin-top:7px;padding:5px 11px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;border-radius:2px}button:disabled{opacity:.5}.secondary{float:right;background:var(--vscode-button-secondaryBackground)}small{opacity:.7}
  .ai-source-select,.ai-source-select option{color:#fff;background:#000}.pwa-cloud-help a{color:var(--vscode-textLink-foreground)}dialog{width:min(420px,calc(100% - 28px));box-sizing:border-box;color:var(--vscode-foreground);background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border);border-radius:7px;padding:16px}dialog::backdrop{background:#0008}dialog h2{margin:0 0 14px;font-size:16px}.form-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.form-grid label{display:flex;flex-direction:column;gap:4px}.form-grid .wide{grid-column:1/-1}.form-grid input,.form-grid select{box-sizing:border-box;width:100%;padding:7px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border)}.dialog-actions{display:flex;justify-content:flex-end;gap:7px;margin-top:14px}.form-status{min-height:18px;margin-top:10px}.form-status.success{color:var(--vscode-testing-iconPassed,#22c55e)}.form-status.error{color:var(--vscode-errorForeground)}[hidden]{display:none!important}
  </style></head><body><header><span class="header-version">v${version}</span><span class="header-spacer"></span><button id="refresh" class="header-button" title="Refresh model status" aria-label="Refresh model status">↻</button><button id="database" class="header-button" title="Database connection" aria-label="Database connection">🗄️</button><button id="skills" class="header-button" title="Manage skills" aria-label="Manage skills">🧩</button><button id="homepage" class="header-button" title="Open pwaapps.com" aria-label="Open pwaapps.com">🌐</button></header><div id="activity" style="display:none;padding:8px 10px;border-bottom:1px solid var(--vscode-panel-border);color:var(--vscode-descriptionForeground)"><span id="activityText">Local model is thinking</span><span id="activityTime" style="float:right;font-variant-numeric:tabular-nums">0.0s</span></div><main id="chat"></main><footer><textarea id="input" placeholder="Ask about code or request a change… (Shift+Enter for new line)"></textarea><button id="send">Send</button><button id="stop" disabled>Stop</button><span class="footer-status"><span id="dot" class="dot"></span><span id="state">Connecting…</span></span><button id="clear" class="secondary">Clear</button></footer><dialog id="databaseDialog"><form id="databaseForm"><h2>Database connection</h2><div class="form-grid"><label class="wide">Database type<select id="databaseType" name="type"><option value="sqlite">SQLite</option><option value="mariadb">MariaDB</option><option value="mysql">MySQL</option><option value="mssql">Microsoft SQL Server</option><option value="postgresql">PostgreSQL</option></select></label><label id="sqliteField" class="wide">Database file<input name="file" placeholder="data/app.db"></label><label class="server-field">Address<input name="host" placeholder="127.0.0.1"></label><label class="server-field">Port<input id="databasePort" name="port" type="number" min="1" max="65535"></label><label class="server-field wide">Database name<input name="name" placeholder="my_database"></label><label class="server-field wide">Authentication<select id="databaseAuth" name="auth"><option value="password">User and password</option><option value="integrated">Windows integrated</option></select></label><div id="credentials" class="wide form-grid"><label>User<input name="user" autocomplete="username"></label><label>Password<input name="password" type="password" autocomplete="current-password"></label></div></div><div id="databaseStatus" class="form-status" aria-live="polite"></div><div class="dialog-actions"><button id="databaseCancel" type="button" class="secondary">Cancel</button><button id="databaseTest" type="button" class="secondary">Test</button><button type="submit">Save</button></div></form></dialog><script src="${scriptUri}"></script></body></html>`;
}

function activate(context) {
  const provider = new ChatProvider(context);
  const snapshots = new SnapshotProvider();
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('localcoder-before', snapshots));
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('localcoder-after', snapshots));
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('localcoder.chat', provider));
  context.subscriptions.push(vscode.commands.registerCommand('localcoder.openChat', () => vscode.commands.executeCommand('workbench.view.extension.localcoder')));
  context.subscriptions.push(vscode.commands.registerCommand('localcoder.configure', () => vscode.commands.executeCommand('workbench.action.openSettings', 'localcoder')));
  context.subscriptions.push(vscode.commands.registerCommand('localcoder.manageSkills', () => provider.manageSkills()));
}
async function deactivate() {
  await browserSession?.close();
  await visibleBrowserSession?.close();
  for (const preview of previewServers.values()) preview.server.close();
}
module.exports = { activate, deactivate };
