# pappai-app-router

A [pappai](https://github.com/flinbein/pappai) APP that leads events of other APPs into sessions of agents: a Telegram chat, an issue or a schedule each gets a session of its own that goes on for as long as you like. It works with every agent APP that follows the contract of [pappai-agent-kit](https://github.com/flinbein/pappai-agent-kit), such as [pappai-app-codex](https://github.com/flinbein/pappai-app-codex).

**Whoever can cause an event that a rule lets through drives an agent with the rights of its lease.** Name the chats or senders in the rule, and lend the agent only what these people may use.

## Install

The package needs Node 26.4 or later inside pappai. Install it once in a folder of the workspace, for example `/workspace/pkgs`:

```sh
npm install --prefix /workspace/pkgs @flinbein/pappai-app-router
```

Create an APP that can read this folder, with a private folder as `HOME` that no other node opens: the configuration and the waiting events are kept there, in `.pappai-router/NODE_ID`. For example, with the file keys `code` (`/pkgs`, `R`) and `home` (a folder of its own, `RW`):

```json
{"vars": {"HOME": [{"$key": "home"}]}}
```

Then configure and start it:

```sh
pappai setup APP -- node /workspace/pkgs/node_modules/@flinbein/pappai-app-router/bin/setup.mjs
pappai call APP '$.lifecycle.start'
```

To update, install the new version, run `setup.mjs` again and restart the APP. A clone of the APP starts empty.

## Permissions

| Rule | For |
| --- | --- |
| `{"node": "AGENT_APP", "lease": true, "methods": "agent.**", "events": "agent.**"}` | each agent APP |
| `{"node": "BOT_APP", "events": "telegram.message.*"}` | the events of the rules |
| `{"node": "BOT_APP", "methods": "telegram.message.send"}` | what the agents do: a lease never gives more than the router has |

The router also needs the folders that it lends, opened or as file keys of its own. `router.status` and the answer of `router.config.set` name the missing permissions.

## The terminal

`router.terminal` shows and changes all of the router. Press **Run** at the method in the panel, or:

```sh
pappai call ROUTER_APP router.terminal --tty
```

| Page | |
| --- | --- |
| Sessions | the keys with their state, context and size. Open one to read its history, write to the agent, interrupt the turn, renew, clear or delete the session, go on with another agent or model |
| Subscriptions | the events that agents have subscribed their sessions to |
| Agents | `apps`: the APP, what its agents may call and hear, their folders and programs, limits of their own |
| Rules | events, conditions, keys, instructions |
| Settings | `defaults`: the settings of new sessions and the limits |

Sessions and subscriptions change at once. Agents, rules and settings are a draft until `Ctrl+S`; a change that somebody else saves meanwhile is taken into it. Conditions are lists of fields and values: they become `enum` or `const` with `required`. A schema that says more is edited as JSON.

**Whoever may call `router.terminal` may do everything in it.** It reads nodes, models and folders with the permissions of the router. Two more make it easier to use, and without them IDs and names are typed:

| Rule | For |
| --- | --- |
| `{"node": true, "discover": true}` | the names of nodes, and the tree to choose from |
| `{"node": ".", "methods": "$.files.state"}` | the file keys that an agent can get |

## Example: Telegram

```sh
pappai call ROUTER_APP router.config.set @router.json
```

```json
{"config": {
  "apps": {
    "codex": {
      "node": "AGENT_APP",
      "lease": {
        "rpc": [{"node": "BOT_APP", "methods": {"telegram.message.send": {"properties": {"chatId": {"enum": ["CHAT_ID"]}}, "required": ["chatId"]}}}],
        "files": {"open": [{"origin": "..", "key": "project", "action": "open"}]},
        "exec": true
      }
    }
  },
  "defaults": {"app": "codex", "cwd": "/workspace/project"},
  "rules": [
    {
      "id": "message", "node": "BOT_APP",
      "events": {"telegram.message.created": {"properties": {"chatId": {"enum": ["CHAT_ID"]}, "message": {"properties": {"outgoing": {"const": false}}, "required": ["outgoing"]}}, "required": ["chatId", "message"]}},
      "key": "tg:{{data.chatId}}:{{data.topicId|0}}",
      "reason": "A Telegram message. Reply with telegram.message.send({chatId, topicId, text}) of BOT_APP."
    },
    {
      "id": "edited", "node": "BOT_APP",
      "events": {"telegram.message.edited": {"properties": {"chatId": {"enum": ["CHAT_ID"]}, "message": {"properties": {"outgoing": {"const": false}}, "required": ["outgoing"]}}, "required": ["chatId", "message"]}},
      "key": "tg:{{data.chatId}}:{{data.topicId|0}}",
      "reason": "The message was edited."
    }
  ]
}}
```

**Keep `"outgoing": {"const": false}` in every rule for messages and edits.** The bot reports its own messages and edits too; without the filter the agent answers itself without end.

## Configuration

`apps` lists the agent APPs. The router creates one lease for each and changes it with the entry. An entry that is removed has its lease suspended; its sessions wait until it returns. All keys of an entry share its lease, so **make separate entries for people who must not see each other's data**.

`defaults` and `chat` of a rule hold the settings of a new session: `app`, `model`, `effort`, `instructions`, `cwd`, `project`, `skills`. Instructions of both are joined. `model` and `effort` count only for the `app` named beside them, so a chat with another `app` gets the model of that APP. Without `cwd` the agent loads no `AGENTS.md` and no skills.

`transfer` of an entry in `apps` says how much of a session may come to it from another agent: `"full"` (default), `"history"` or `"handoff"`, see [Another agent](#another-agent).

A rule:

| Field | Meaning |
| --- | --- |
| `node`, `events` | as in a subscription: a name, a list or `{NAME: SCHEMA of the data}` |
| `key` | which session: a template over `data.…`, `from` and `name`. `{{data.topicId\|0}}` gives a value for a missing field; otherwise such an event is skipped |
| `reason` | tells the agent why it gets the event and what to do |
| `track` | what to do while an earlier record waits or is being worked on, see below |
| `batch.key` | only events with the same value travel together. Events of one source that come within 200 ms are one message, up to ten |
| `chat` | settings for a new session |

### Track

| `track` | The original is | Default | Also |
| --- | --- | --- | --- |
| `absent` | unknown | `enqueue` | `ignore` |
| `pending` | waiting | `enqueue` | `replace`, `remove`, `ignore` |
| `processing` | in the running turn | `steer`: joins the turn | `enqueue`, `ignore` |

Without `track.key` the original is the last record of the session, so a new message joins the running turn. With it, records are matched by this template. To let an edit replace the message that still waits, give both rules `"key": "{{data.message.messageId}}"`, and the rule for edits `"absent": "ignore", "pending": "replace"`. A rule for messages with such a key no longer joins the running turn: each message is a new original.

### Rotation

After a turn, a session above one of the limits in `defaults.rotate` (`maxTokens` 200000, never more than 80% of the model's window; `maxSize` `"50MB"`; `maxAge` `"7d"`) is replaced: it writes a summary, a new session reads it, and the old one is deleted. This takes a short turn of the agent. The summary is not stored by the router.

An entry of `apps` may have a `rotate` of its own; what it leaves out comes from `defaults.rotate`.

`renewFrom` lets the agent choose the moment. With `"rotate": {"maxSize": "100MB", "renewFrom": 0.5}` the next events after the first half of any limit carry `"notice": {"size": "52MB", "limit": "100MB"}` (or `tokens`, `age`), and once more from 90% on. The agent finishes its work and calls `router.agent.renew`; at the limit the router replaces the session anyway. Without `renewFrom` there are no notices, and the agent cannot renew its session.

Codex keeps up to 64,000 tokens of the latest user messages when it compacts a context, and the events of the router are such messages. So `router.agent.compact` frees little in a session that consists mostly of events; there `renew` helps.

Tokens often run out before megabytes. For long sessions raise `maxTokens` too, and keep `maxSize` below `maxSessionSize` of the agent APP.

## Work with sessions

| Method | |
| --- | --- |
| `router.sessions.list`, `router.sessions.get({key})` | the keys with their sessions, queues and problems |
| `router.sessions.history({key, from?, direction?, limit?})` | the messages and actions of the present session, by pages from the end |
| `router.sessions.interrupt({key})` | end the running turn; its events are not sent again |
| `router.sessions.subscriptions.list({key?})`, `router.sessions.subscriptions.delete({key, id})` | what agents have subscribed to |
| `router.chat.send({key, text})` | write to the agent yourself; a new key gets a session |
| `router.sessions.clear({key, handoff?})` | start anew: without `handoff` the history and the subscriptions of the agent go, with it a summary and the subscriptions stay |
| `router.sessions.switch({key, app, model?})` | go on with another agent or another model, see [Another agent](#another-agent) |
| `router.sessions.delete({key})` | delete the key with its session and queue |
| `router.status` | the agent APPs, waiting keys and missing permissions |

A session that is no longer needed is deleted when its APP can be reached; until then `router.status` counts it as `undeleted`.

### Another agent

`router.sessions.switch({key, app, model?})` leads the session of a key to another entry of `apps`; `app` is the name of the entry. As much goes over as both APPs allow, and the answer says what it was:

| `transfer` | When | What stays behind |
| --- | --- | --- |
| `full` | the same kind of agent at the same provider | the instructions |
| `history` | other agents and providers | also the reasoning of the model and pictures |
| `handoff` | nothing else works, or the session is over `maxTokens` or `maxSize` of the new entry | everything but a summary |

The new session first learns in a short turn that it has moved; then the old one is deleted. Events wait meanwhile. When the new APP or its provider does not take the session itself, for example because it is too long for the model, the router takes the next way and writes that to its log. After any other failure it asks twice more within about a minute, and then the move ends with an error: the key and its session stay where they are. To let only a summary go over, set `"transfer": "handoff"` on the new entry.

**The history holds everything that the agent has read, and the new agent and its provider get it,** also what the lease of the new entry does not open. Set `"transfer": "handoff"` on an entry that must not get it. Subscriptions that the new lease does not allow are deleted.

`model` holds for this key from now on, also after a rotation. With the present `app` only the model changes and the session stays. Without `model` the key takes the one that it had in the new entry before, or the usual one of the agent. A model that the agent does not list is taken with a warning in `warnings`.

### What the agent can do

The router opens these methods in every lease that it makes. They work only from its sessions:

| Method | |
| --- | --- |
| `router.agent.me` | the key, rules and subscriptions, how full the context and the session are, and whether `renew` is possible |
| `router.agent.subscriptions.add`, `list`, `delete` | more events for this session. It gets only events that its lease may receive, so add `events` to `lease.rpc`. Subscriptions stay when the session is replaced |
| `router.agent.renew` | go on in a new session after this turn, see [Rotation](#rotation) |
| `router.agent.compact` | replace the history in the context by a summary after this turn. The agent gets no turn afterwards until the next event. The agent APP needs `agent.session.compact` |


When somebody deletes a session at its agent APP, the key stays with its waiting events and subscriptions, and the next event opens a new session. The turn that ran is over: its events are not sent again. With the first events the agent gets `"handoff": null`, which says that an earlier history is lost. To start anew on purpose, use `router.sessions.clear`.

While a person has a session of Claude open in `claude.terminal`, nothing else can work in it. The events of its key wait and are delivered when the terminal is closed. Until then the session is not replaced, and `router.sessions.switch` answers `agent.session_in_use`.

## What can get lost

- Events that come while the APP is stopped or restarts on command, and after a crash those that pappai sends before it notices the end of the process. That is usually a few milliseconds, on a busy disk it can be seconds. Once the router has got an event, it is stored and survives a crash.
- An event of a subscription that an agent made is stored only after its permission check, a moment after it came.
- An event whose delivery was in doubt is sent again with `"repeated": true`. So are the events of a turn that failed or was lost with the lease of its session, twice at most; then they count as `dropped`. A turn that somebody interrupted is over.
- While an agent APP is away or has no account, events wait: up to 1000 for a key. Later ones and data over 256 KiB are dropped and counted as `dropped`.

## Develop

`npm test` runs the tests. `sh test/linux/run.sh PAPPAI_SOURCE` tests the packages in the controller's image with the real Codex and stand-ins for OpenAI and Telegram; it needs Docker, and `pappai-agent-kit`, `pappai-tui` and `pappai-app-codex` next to this folder. Decisions are in [docs/dev](docs/dev/README.md).
