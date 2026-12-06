# LocalCoder Tool Protocol and Cloud Provider Compatibility

## Purpose

This document defines how LocalCoder converts model output into workspace-safe tools. It supplements `TECHNICAL_DOCUMENT.md` and covers provider responses that contain plain JSON tool payloads instead of native `tool_calls`.

## Supported payload forms

LocalCoder accepts:

```json
{"tool":"read_file","path":"src/App.cs"}
```

```json
{"name":"read_file","parameters":{"path":"src/App.cs"}}
```

```json
{"name":"git_command","parameters":{"args":["status","--short","--branch"]}}
```

```json
{"name":"list_dir","parameters":{}}
```

The parser also recognizes `arguments` and `input` as argument containers, XML `read_file`/`list_files` forms, and OpenAI-style `tool_calls[].function`.

## Normalization rules

- `read_file`: requires `parameters.path`, `arguments.path`, `input.path`, or `path`.
- `list_files`: accepts `directory`, `directory_path`, `folder`, or `dir` as a fallback for `path`.
- `list_dir`, `list_directory`, `list_directory_contents`, and `workspace_tree`: normalize to `list_files`.
- `git_status` and `git-workflow:git_status`: normalize to `git_command` with `["status","--short","--branch"]`.
- Unknown tool names are rejected. They are never passed to filesystem or process handlers.
- `parameters`, `arguments`, and `input` must describe an object. Arrays and malformed strings are rejected or reported as invalid tool calls.

## Git command policy

`git_command` uses:

```json
{"tool":"git_command","args":["status","--short","--branch"]}
```

Supported read-only subcommands include `status`, `diff`, `log`, `branch`, `show`, `ls-files`, and limited `rev-parse` checks. Mutating subcommands require confirmation. Repository override and configuration flags are rejected.

An empty Git argument array is an invalid tool call. It is not executed and is not considered a successful duplicate call.

## Duplicate-call protection

LocalCoder records a tool signature after a real tool call is dispatched. If the same signature appears again, it is suppressed and the model receives the original result.

The duplicate guard does not suppress malformed calls. Missing file paths and empty Git argument arrays are rejected immediately with a corrective tool-result message.

## Malformed cloud function calls

Some cloud providers return:

```text
finish_reason: function_call_filter: MALFORMED_FUNCTION_CALL
```

LocalCoder detects this response and retries with text-only function-call disabled. If the provider later returns plain JSON text, the normalizer parses it through the same validation and confirmation path used for native tool calls.

The fallback is not a bypass. Every normalized tool still passes workspace checks, supported-tool checks, existing-file read checks, and mutation confirmations.

## Security boundaries

- Files and directories resolve inside the open workspace.
- `read_file` is never called with a missing path.
- `write_file` replaces complete text files and does not support append or insert tools.
- Existing files must be read before edit, rename, or delete.
- Git repository operations execute only if `git rev-parse --show-toplevel` resolves inside the workspace.
- Mutating Git operations require explicit confirmation.

## Validation

The project tests cover:

- `name` plus `parameters` payload normalization.
- Directory alias normalization.
- Namespaced Git status normalization.
- Empty and malformed Git arguments.
- Unknown tool rejection.
- Malformed argument rejection.
- Text-only fallback message construction.
