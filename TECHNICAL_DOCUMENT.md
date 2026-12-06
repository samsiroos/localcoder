# LocalCoder Technical Document

## 1. Overview

LocalCoder is a local-first VS Code coding agent. It can use a local llama.cpp service or an OpenAI-compatible cloud provider to inspect and modify the open workspace. The extension translates model output into a small, validated tool protocol and executes file, Git, project, browser, HTTP, and download operations only through explicit handlers.

## 2. Main components

- `vscode-extension/extension.js`: VS Code activation, webview, chat loop, cloud/local provider integration, tool dispatch, confirmations, and workspace safety.
- `vscode-extension/cloud-tool-calls.js`: provider tool-name normalization and text-only malformed-function fallback message construction.
- `vscode-extension/git-command.js`: allowlisted Git subcommands and mutation classification.
- `vscode-extension/media/main.js`: chat webview UI and cloud settings interaction.
- `server/index.js`: local llama.cpp control service and chat API.
- `vscode-extension/skills/*.md`: reusable local coding, browser, Git, and project-lifecycle instructions.
- `tools/`: bundled runtimes and supporting executables.

## 3. Workspace model

The first VS Code workspace folder is the workspace root. File operations resolve relative paths against that root and reject absolute or parent traversal outside it. The file tools never operate in the LocalCoder installation directory, even if it is also open as a folder.

Existing files must be read before edit, rename, or delete operations. Writes replace the complete file and require confirmation unless the user enabled automatic edit approval. Deletes use the operating-system trash when available. Directory removal is not exposed as a file tool.

## 4. Agent loop

1. The extension stores the conversation and appends the workspace project details and skills.
2. It sends the request to the local API or configured cloud provider.
3. The model response is normalized into text or one tool call.
4. The tool name and arguments are validated.
5. Confirmations and workspace boundaries are applied.
6. The real tool result is added to the conversation.
7. The loop continues until the model returns a final answer or reaches the configured step limit.

The model protocol uses JSON objects or `<write_file ...>` blocks. Tool transcripts printed as text are not accepted as evidence; only a real tool result creates a filesystem change.

## 5. Tool surface

### Workspace tools

- `list_files`: recursively list workspace files, excluding `.git`, dependencies, build output, and generated directories.
- `read_file`: read a concrete file.
- `write_file`: create or replace a complete text file.
- `delete_file`: move an existing file to trash.
- `rename_file`: rename or move a file inside the workspace.
- `search`: search text across workspace files.

### Git tool

`git_command` accepts only a `args` array without the leading `git`. Read-only subcommands include `status`, `diff`, `log`, `branch`, `show`, `ls-files`, and limited `rev-parse` checks. Mutating subcommands require confirmation. Repository and work-tree override flags are rejected.

The Git command runner first verifies that `git rev-parse --show-toplevel` resolves inside the open workspace. Mutating operations run in the verified repository root.

### Project and application tools

- `project_command`: inspect SDKs or run dotnet, Node.js, React, or Docker build/run/publish operations.
- `start_app` / `stop_app`: start or stop an application from the visible terminal.

### Browser and network tools

- `open_url`, `open_local_file`, `browser_screenshot`, `browser_inspect`, `browser_action`, and `browser_set_css`.
- `http_request` and `download_file`.

External mutation, browser, download, and application operations use VS Code confirmations or configured auto-approval settings.

## 6. Cloud provider integration

The built-in pwaapps.com profile uses `/models` and `/chat/completions`. API keys are stored in VS Code SecretStorage. The extension sends no provider-native function schema; it requests text and decodes provider tool calls or JSON tool objects itself.

Provider-specific tool names are normalized at the cloud boundary:

- `list_dir`, `list_directory`, `list_directory_contents`, and `workspace_tree` become `list_files`.
- `git_status`, `git-workflow:git_status`, and surrounding whitespace become `git_command` with `["status", "--short", "--branch"]`.
- Unknown names are rejected and never sent directly to `runTool`.

Directory arguments such as `directory`, `directory_path`, `folder`, or `dir` are mapped to `path` for `list_files`.

### Tool payload compatibility

In addition to OpenAI `tool_calls[].function`, providers may return plain JSON text using `name` plus `parameters` or `input`. LocalCoder normalizes these payloads before dispatch. The parser accepts `arguments`, `parameters`, and `input`, then maps directory aliases and namespaced Git aliases to LocalCoder tool names.

Empty or incomplete payloads are rejected before execution. A `read_file` call requires a concrete `path`; a `git_command` call requires a non-empty string array in `args`. Duplicate tool signatures are suppressed only after a real tool call was executed successfully, preventing repeated empty Git calls from consuming the step budget.

## 7. Malformed cloud function-call recovery

Some OpenAI-compatible providers filter or reject a model's native function-call attempt before returning normal text. The `MALFORMED_FUNCTION_CALL` finish reason is detected explicitly.

On this response, the extension makes up to three total attempts:

1. The original chat request.
2. A text-only retry with `tool_choice: "none"` and a fallback system instruction.
3. A final text-only retry using the sanitized recent conversation.

The fallback disables provider-native function calls, removes older conversation data from the fallback context, and instructs the model to return plain text or exactly one JSON LocalCoder tool object. It does not bypass tool validation or confirmations.

If the provider rejects all attempts, the extension reports the finish reason and directs the user to the LocalCoder output panel instead of silently claiming success.

## 8. Git security policy

Supported mutating subcommands are allowlisted. `reset --hard`, `clean`, force push, branch deletion, history rewrites, repository override flags, and configuration override flags are blocked. Git mutations require confirmation and state-changing operations do not run outside the workspace repository.

The Git skill prevents staging unrelated files, printing or persisting credentials, and committing merely because a change was generated. Verification is recommended after status, commits, pushes, tags, releases, merges, rebases, and conflict resolution.

## 9. Local service

The Node.js server exposes status, configuration, model load/unload, chat, RAG, and skill APIs. It uses llama.cpp's `llama-server` process and GGUF model files. The VS Code extension starts the server when needed and falls back across configured API addresses.

## 10. Error diagnostics

Open **View > Output** and choose **LocalCoder** for cloud request and response diagnostics. Logs include provider, model, attempt, HTTP status, content type, request ID, finish reason, response field lengths, and normalized tool function names. Prompt text, API keys, and tool arguments are omitted.

## 11. Build and test

Run:

```powershell
npm run check
npm --prefix vscode-extension test
npm run package:extension
code --install-extension vscode-extension\localcoder-<version>.vsix --force
```

Focused tests cover cloud tool aliases, namespaced Git status calls, text-only fallback construction, unknown tool rejection, malformed arguments, and Git mutation policy.
