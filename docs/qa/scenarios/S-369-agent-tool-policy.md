---
id: S-369
title: Agents — Control tool access and confirmations
persona: solo-developer
area: agents
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli, studio, api]
---

## User value

As a developer I can choose how much autonomy an agent has and understand when a tool needs my approval.

## Prerequisites

Select Agents with a deterministic test provider and harmless tools representing read, write and restricted operations. Configure a small model for uncertain risk classification.

## Steps

| # | Action | Expected |
|---|---|---|
| S-369.1 | Run the same allowed read and write under Ask, Auto and Full access. Write and validate a session plan under Ask, including when the project root is a symbolic link. | Ask permits reads and session-scoped plan writing and validation. Other permitted writes and shell commands wait for a one-time decision in Ask. A linked root resolves to its actual project directory. Auto permits policy-approved operations and requests confirmation for potentially destructive ones. Full access skips discretionary prompts and still respects hard restrictions. |
| S-369.2 | Request a prohibited operation in each mode, including with a permissive classifier result. Attempt persistent memory writes under Ask and during planning. | Deterministic restrictions block execution in every mode. No side effect occurs. Persistent memory writes require write authority. |
| S-369.3 | Submit an operation whose risk is uncertain. Inspect classification and its usage, then decline confirmation. | A small model returns one structured risk assessment through the required assess_tool_risk tool. The decision and cost are visible. Uncertain operations never run silently. Declining prevents execution. |
| S-369.4 | Make native tool calling unavailable or return plain text, multiple assessments or an invalid risk value. Let a confirmation expire. | Uncertain operations fail closed or wait for explicit authorized confirmation. Expired or missing confirmation cannot execute a tool. |
| S-369.5 | In Studio select Ask, run a shell command, decline it and repeat with approval. Switch to Auto, then Full access. | A visible request identifies the operation and waits for a decision. Decline prevents execution. Approval runs it once. The access menu distinguishes all three policies from model routing. |
| S-369.6 | Under Auto read a file, make a scoped edit, run a low-risk shell command and then submit a risky command. | Rules handle ordinary reads and scoped edits without a model call. Ambiguous shell operations receive a risk assessment. Low risk can proceed within policy, high or uncertain risk requires confirmation. Hard restrictions always apply. |
| S-369.7 | In Ask approve a routine shell command with Remember for this project checked. Open another chat in the same project, repeat it, then change the arguments, working directory or project. | The unchecked default approves once. An explicit saved permission applies across chats only to the exact command in the approved project and working directory. Other commands and risky operations still require a decision. Declining never creates a permission. |
| S-369.8 | Open Tool access, review the saved command and directory, revoke it and repeat the command in another chat. | The list reflects project permissions. The next attempt requires approval. Revocation and storage failures cannot silently grant access. |
| S-369.9 | Open Agent settings → Command permissions from Tool access or project settings. Enter a routine command and a project-relative directory, add it, reload, then remove it. Try an unsupported operation, wildcard and outside directory. | The exact command and directory appear in the project list and apply to new chats. Manual grants require a human decision. Invalid or unsafe entries show a reason and grant nothing. Removal takes effect on the next call. |
| S-369.10 | In secured Studio answer an agent approval in chat and another from Activity using a verified signed-in browser session. Repeat through a machine or API token. | A verified user session can answer within its existing project permissions. Machine and API tokens cannot satisfy a human-only request. |
| S-369.11 | In local mode answer a tool request from the same-origin Studio on the local Gateway and manage project commands. Try an ordinary machine, a cross-origin request and a human-only Activity request. | Local tool decisions accept the local Studio operator. This grants no human identity. Machine credentials and cross-origin requests cannot manage grants or approve tools. Human-only Activity still requires verified human identity. |
| S-369.12 | Start a new Ask chat on the development stand, request a harmless shell command and wait before answering. Deny it, then repeat and allow it once. Include a command with `--maxWorkers=1 --reporter=verbose` and a secret argument. Repeat with Activity unavailable or the request expired. | The installed runner and Studio show a pending decision until answered or expired. Numeric worker limits, standard test reporter names and the literal Node option --input-type=module stay visible while the secret remains masked. Only approval executes the command. The timeline distinguishes a user's denial from expiry and delivery failure without exposing internal error details. |
| S-369.13 | In Ask mode, request a shell command and inspect the composer in light, dark and narrow layouts. | A single rounded approval surface shows a shield, “Allow this command?”, the command in monospace, a nonroot working directory when relevant, and decision controls. Waiting for approval remains visible until a decision is sent. Legacy requests remain readable. |
| S-369.14 | Open the Studio notification bell with a pending tool request. Follow the request to its chat. Reopen the same request from Activity after it is answered or expires, then try a reference without permission. | The bell and Activity details open the originating chat in the selected project through an authorized reference. The chat retains the operation history. Activity uses a readable shell approval prompt without internal tool IDs, command arguments, or operation digests. Unavailable references keep the user in Activity. |
| S-369.15 | Submit an approval or denial while the response is delayed. Fail the response and retry while the request remains valid. Repeat with another pending request. | The submitted approval disappears immediately. A failed submission restores the request with a safe retry message and preserves the remembered choice. Other pending requests remain usable. Duplicate submissions are prevented. |
| S-369.16 | Delay one Activity answer poll until it times out. Repeat with a transient read error that has no transport code. Approve once. Repeat with persistent timeouts, an expired answer and a denial. | A single transient read failure retries the same interaction within its original deadline. Only a confirmed decision runs the tool once. A persistent transport failure identifies the missing answer and tells the user to retry. The agent neither creates another prompt nor retries the tool or acknowledgement. |
| S-369.17 | In a local Dev chat with Ask, write a plugin page, data and tests together with fs_write. Inspect all paths and decline, then approve a fresh request. Retry with another plugin, hidden or linked targets, a duplicate, traversal, or an oversized file. | One decision covers only the exact listed source files under one .kb/plugins/<slug>/src directory. The prompt shows every path and no contents. Declining writes nothing. Invalid groups fail before writing. Each completed write has its own change entry. Reporting those paths immediately after writing requires no redundant tool read. A changed, missing or unlisted file cannot use that evidence. An explicit code inspection still requires a read. Another operation requires a fresh decision, even in the same project. Shell commands and connecting the plugin remain separate. Native and Codex follow the same rules. |
