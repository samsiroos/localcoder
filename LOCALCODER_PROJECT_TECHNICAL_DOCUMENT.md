# LocalCoder Project Technical Document

## Document purpose

This document describes the current LocalCoder project, its runtime architecture, supported AI providers, workspace tools, cloud-provider compatibility, security model, installation, testing, and operational behavior.

## 1. Project summary

LocalCoder is a VS Code coding-agent extension that can use either:

- a local GGUF model served by llama.cpp, or
- an OpenAI-compatible cloud chat-completion service.

The agent operates against the open VS Code workspace. It can discover files, read source code, search content, create and update text files, rename or delete files, inspect Git state, run approved Git operations, run .NET, Node.js, React, and Docker project commands, open browser pages, inspect browser DOM, make HTTP requests, and download files.

The project is implemented as:

- a Node.js local control service,
- a VS Code webview extension,
- Markdown-based skills and project details,
- workspace and Git safety handlers,
- lexical local RAG storage,
- OpenAI-compatible cloud provider integration.

## 2. Repository layout

| Path | Responsibility |
|---|---|
| `server/index.js` | Local HTTP API, llama-server process control, skills, chat, and RAG |
| `vscode-extension/extension.js` | VS Code activation, chat loop, tool dispatch, confirmations, workspace checks |
| `vscode-extension/cloud-tool-calls.js` | Cloud tool-name and JSON payload normalization |
| `vscode-extension/git-command.js` | Git subcommand allowlist and mutation classification |
| `vscode-extension/media/main.js` | Webview UI and user interaction |
| `vscode-extension/skills/*.md` | Built-in coding, Git, browser, API, and project instructions |
| `models/` | Local GGUF model files |
| `tools/llama.cpp/` | llama-server runtime |
| `.localcoder/` | Configuration, RAG data, global skills |
| `start-localcoder.bat` | Windows model setup and service startup |
| `TECHNICAL_DOCUMENT.md` | General project architecture document |
| `TOOL_PROTOCOL_TECHNICAL_DOCUMENT.md` | Provider and tool-payload compatibility document |

## 3. Local runtime

The local control service listens on `127.0.0.1:11436` by default. Its llama-server subprocess can use a configurable host and port, defaulting to `127.0.0.1:11435`.

The local server supports:

- runtime and model status;
- model load and unload;
- persistent inference configuration;
- chat completions;
- global Markdown skills;
- RAG text ingestion and clearing;
- recent llama-server log storage.

Local chat requests read the latest user message, retrieve relevant RAG chunks with lexical cosine-style overlap, add active skills, and send the combined messages to llama-server.

## 4. VS Code extension

The extension contributes:

- the LocalCoder Activity Bar view;
- the open-chat command;
- the configuration command;
- project and skill management commands;
- agent settings for workspace, edits, runs, and step limits.

The webview maintains user-visible chat events and conversation state for the workspace. Workspace state stores conversation history and cloud-provider profiles. Cloud API keys are stored in VS Code SecretStorage rather than workspace settings.

## 5. Provider selection

The extension supports a local provider and saved OpenAI-compatible cloud providers.

Cloud providers use:

- `<baseUrl>/models` to discover available chat models;
- `<baseUrl>/chat/completions` for chat;
- `stream: false`;
- bearer API-key authentication when configured.

The built-in pwaapps.com provider uses `https://licence.pwaapps.com/airelay/api/v1`.

Local mode sends the request to `/api/chat` on the bundled Node.js service. Cloud mode sends conversation and workspace context directly to the selected provider and applies the same LocalCoder tool validation after the response is received.

## 6. Agent loop

For every request:

1. Add the user message to conversation history.
2. Load built-in skills and workspace/project instructions.
3. Fit the conversation to the provider or local-model context budget.
4. Send the request to the selected provider.
5. Parse text or one tool call.
6. Validate the tool name and arguments.
7. Apply workspace and Git boundaries.
8. Ask for confirmation when required.
9. Execute the real tool and record its result.
10. Continue until the model produces a final response or the step limit is reached.

The agent does not treat a model's claimed tool transcript as proof that an operation occurred. Only a successful tool result is reported as verified.

## 7. Workspace tools

### File tools

| Tool | Behavior |
|---|---|
| `list_files` | Recursively lists workspace files, with generated/dependency directories excluded |
| `read_file` | Reads a concrete workspace-relative file |
| `write_file` | Creates or replaces a complete text file |
| `delete_file` | Moves an existing file to trash when supported |
| `rename_file` | Moves or renames a file inside the workspace |
| `search` | Searches workspace text and reports file and line matches |

All relative paths resolve against the first open workspace folder. Absolute paths outside that root and parent traversal are rejected.

Existing files must be read before edit, rename, or delete. `write_file` replaces the whole file and does not implement append or insert behavior.

### Git tool

`git_command` receives an argument array without the leading `git`, for example:

```json
{"tool":"git_command","args":["status","--short","--branch"]}
```

Read-only subcommands include `status`, `diff`, `log`, `branch`, `show`, `ls-files`, and limited `rev-parse` checks. Supported mutation subcommands include staging, commit, branch, switch, merge, rebase, restore, pull, push, fetch, and tag operations.

Repository override flags and configuration override flags are prohibited. The command runner verifies that the Git root is inside the open workspace. Mutating operations require confirmation.

### Project tools

`project_command` supports dotnet, Node.js, React, and Docker operations:

- SDK checks and installation;
- project creation;
- build;
- run;
- publish.

Project paths must be workspace-relative directories. .NET project creation follows SDK verification and `dotnet new` scaffolding before source edits.

### Application, browser, and network tools

The extension can start or stop Node.js, Python, and .NET applications. Browser tools support:

- URL opening;
- local HTML opening;
- screenshots;
- DOM inspection;
- clicks, fills, hover, upload, download, and CSS changes.

HTTP requests and file downloads are available through validated tool handlers. External actions use modal confirmations or explicit auto-approval settings where configured.

## 8. Cloud tool compatibility

The provider boundary normalizes several tool forms:

- OpenAI `tool_calls[].function`;
- `{"tool":"..."}` JSON;
- `{"name":"...","parameters":{...}}` JSON;
- `{"name":"...","arguments":{...}}` JSON;
- `{"name":"...","input":{...}}` JSON;
- XML read/write/list forms.

Directory names are normalized:

- `list_dir` -> `list_files`;
- `list_directory` -> `list_files`;
- `list_directory_contents` -> `list_files`;
- `workspace_tree` -> `list_files`.

Git names are normalized:

- `git_status` -> `git_command`;
- `git-workflow:git_status` -> `git_command`.

The normalizer maps directory parameter names such as `directory`, `directory_path`, `folder`, and `dir` to `path` when needed. It rejects unknown tool names and malformed argument containers before dispatch.

## 9. Malformed cloud function-call recovery

Some providers can return `function_call_filter: MALFORMED_FUNCTION_CALL` even when the text is otherwise valid. LocalCoder:

1. logs the provider finish reason;
2. retries with `tool_choice: "none"`;
3. adds a text-only system instruction;
4. parses returned plain JSON through the same LocalCoder normalizer;
5. executes only validated tools.

This recovery does not disable workspace restrictions or confirmations.

## 10. Skills and project context

Skills are Markdown documents containing reusable instructions:

- project details in `<workspace>/.localcoder/project.md`;
- workspace skills in `<workspace>/.localcoder/skills/*.md`;
- global skills in the LocalCoder application `.localcoder/global-skills/*.md`;
- built-in extension skills in `vscode-extension/skills/*.md`.

Skills are reloaded for requests. Built-in skills currently cover workspace files, Git, web development, browser behavior, API testing, private browser tools, and project lifecycle operations.

## 11. Security model

### Workspace security

- file operations are limited to the open workspace;
- the LocalCoder installation and extension directories are outside the permitted file boundary;
- project directories are inspected rather than passed to file-only operations;
- existing files require read verification before mutation;
- placeholder paths are rejected.

### Confirmation security

Unless explicitly configured for auto-approval, LocalCoder asks for confirmation before:

- editing or deleting files;
- renaming files;
- starting or stopping applications;
- running mutating project or Git commands;
- opening external URLs;
- browser actions;
- HTTP mutations;
- downloads;
- .NET SDK installation or project creation.

### Git security

Git mutation commands require confirmation. Repository override flags, configuration overrides, and unsupported subcommands are rejected. Destructive operations such as hard reset and clean are not part of the supported tool policy.

### Cloud privacy

Cloud mode sends model conversation and relevant workspace context to the configured provider. API keys are stored in SecretStorage. Diagnostic logs record provider, model, HTTP status, response fields, finish reasons, and tool names, while prompt text, API keys, and tool arguments are omitted.

## 12. Data and state

The extension persists:

- chat history;
- recent events;
- cloud-provider selections;
- non-secret provider configuration;
- database settings;
- filesystem change snapshots.

The local service persists:

- runtime configuration;
- RAG chunks;
- global skill Markdown files;
- recent llama-server output.

Change snapshots allow the VS Code diff view to show before and after content for verified writes, creates, renames, and deletions.

## 13. Installation

Requirements:

- Windows, macOS, or Linux for the extension;
- VS Code 1.90 or newer;
- Node.js 20 or newer;
- llama.cpp runtime and GGUF model for local mode;
- internet access for cloud mode or model download.

Windows setup scripts download or reuse the configured GGUF model, configure the local service, and install the VSIX.

Package and install:

```powershell
npm run package:extension
code --install-extension vscode-extension\localcoder-0.15.12.vsix --force
```

## 14. Validation and testing

Run:

```powershell
npm run check
npm --prefix vscode-extension test
git diff --check
```

The focused test suite covers:

- cloud directory-tool aliases;
- `workspace_tree`;
- namespaced Git status calls;
- plain JSON `name`/`parameters` payloads;
- text-only malformed-call fallback messages;
- unknown tools;
- malformed arguments;
- read-only versus mutating Git commands;
- Git repository override and unsupported-command rejection.

## 15. Recent operational progress

The cloud integration has progressed from basic chat completion to a compatibility-normalized agent protocol. Recent observations include successful provider responses containing plain JSON tool payloads such as `name/list_dir/parameters`, `name/read_file/parameters`, and `name/git_command/parameters`.

In a live project session:

- `list_files` worked for workspace discovery;
- `read_file` successfully opened `AronaScada.Web/Program.cs`;
- `read_file` successfully opened `AronaScada.Infrastructure/Users/AppDbContext.cs`;
- the model then identified startup configuration, authentication and authorization setup, schema/bootstrap behavior, entity mappings, and offered to help with schema, startup configuration, feature, or issue work.

This result demonstrates that cloud plain-JSON tool payload normalization can reach real workspace files and retain enough context for project-specific analysis.

## 16. Known provider constraints

Cloud behavior depends on provider implementation. A provider may:

- produce `MALFORMED_FUNCTION_CALL`;
- omit tool-call fields;
- return plain JSON text instead of native tool calls;
- choose provider-specific tool names;
- repeat a tool call;
- stop after partial inspection.

LocalCoder mitigates these cases through text-only retries, payload normalization, supported-tool checks, duplicate-signature suppression, and corrective tool-result messages. Provider model quality and function-call reliability may still affect completion quality.

## 17. Operational checklist

Before asking the agent to modify a project:

1. open the correct workspace folder;
2. select Local or Cloud;
3. confirm the model or cloud API-key configuration;
4. add project details for architecture and conventions;
5. ask for a concrete, bounded request;
6. review edit and Git confirmations;
7. inspect the final diff and status;
8. build or test the project after code changes.
