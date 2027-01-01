// The APP's manifest.
const string = {type: 'string'}, integer = {type: 'integer'}, boolean = {type: 'boolean'};
const object = (properties = {}, required = []) => ({type: 'object', additionalProperties: false, ...(required.length ? {required} : {}), properties});
const describe = (schema, description) => ({...schema, description});
const key = describe({type: 'string', minLength: 1, maxLength: 256}, 'The key of the session, as the rules make it.');
const names = {anyOf: [string, {type: 'array', items: string}]};
const events = describe({anyOf: [string, {type: 'array', items: string}, {type: 'object'}]}, 'A name, a list of names or {NAME: SCHEMA of the data}, as in permissions.');
const chat = describe({type: 'object'}, '`app`, `model`, `effort`, `instructions`, `cwd`, `project`, `skills`; only for a new session.');
const track = describe(object({key: string, absent: {enum: ['enqueue', 'ignore']}, pending: {enum: ['enqueue', 'replace', 'remove', 'ignore']}, processing: {enum: ['enqueue', 'steer', 'ignore']}}), 'What to do when the original record is unknown, waits or is in the running turn.');

const DOC = `The router leads events of other APPs into sessions of agents. A rule gives every event a key; each key has one session, and events with the same key go there one turn after another.

The agent works with the rights of this APP narrowed by the \`lease\` of its entry in \`apps\`. **Whoever can cause an event that a rule lets through drives an agent with these rights**, so filter by chat and sender. All keys of one entry share its rights: use separate entries for people who must not see each other's data.

## Configure

\`router.terminal\` is a terminal for people: sessions, agents, rules and settings. Whoever may call it may do everything in it. \`router.config.set\` replaces the configuration and answers with \`warnings\`:

\`\`\`json
{"config": {
  "apps": {"codex": {"node": "AGENT_APP", "lease": {"rpc": [{"node": "BOT_APP", "methods": "telegram.message.send"}], "files": {"open": [{"origin": "..", "key": "workspace", "action": "open"}]}, "exec": true}}},
  "defaults": {"app": "codex", "cwd": "/workspace/project", "rotate": {"maxTokens": 200000, "maxSize": "50MB", "maxAge": "7d", "renewFrom": 0.5}},
  "rules": [{
    "id": "message", "node": "BOT_APP",
    "events": {"telegram.message.created": {"properties": {"chatId": {"enum": ["CHAT_ID"]}, "message": {"properties": {"outgoing": {"const": false}}, "required": ["outgoing"]}}, "required": ["chatId", "message"]}},
    "key": "tg:{{data.chatId}}", "reason": "A Telegram message. Reply with BOT_APP telegram.message.send({chatId, text})."
  }]
}}
\`\`\`

## Permissions of this APP

| Rule | For |
| --- | --- |
| \`{"node": "AGENT_APP", "lease": true, "methods": "agent.**", "events": "agent.**"}\` | each agent APP |
| \`{"node": "BOT_APP", "events": …}\` | the events of the rules and of the agents' subscriptions |
| what \`lease.rpc\` of the entries gives | the agents: a lease never gives more than this APP has |

\`router.status\` names what is missing.

## For agents

The lease of every entry opens \`router.agent.**\`, see the document \`router.agent\`. Nobody else can use these methods.`;

const AGENT = `These methods work only from a session of this router; the lease of the session opens them, and the router decides what is possible at the moment.

- \`router.agent.me\` shows the key, the rules and subscriptions, \`context\`, \`size\` and \`age\` with their limits, and \`renew\`: \`disabled\`, \`not_due\`, \`available\` or \`asked\`.
- \`router.agent.subscriptions.*\` bring more events to this session.
- \`router.agent.renew\` replaces the session after the turn: it writes a summary, and a new session reads it. The key, the subscriptions and the waiting events stay. It works from \`rotate.renewFrom\` of a limit on; without this setting it answers \`renew_not_allowed\`, earlier \`renew_not_due\`.
- \`router.agent.compact\` replaces the history in the context by a summary after the turn. The session stays and its size does not shrink. The agent gets no turn after it until the next event.

From \`renewFrom\` on, events come with \`"notice": {"size": "52MB", "limit": "100MB"}\` (or \`tokens\`, \`age\`), once and once more at 90%. At the limit the router replaces the session itself.`;

/**
 * @param {string} root the absolute path of this package
 * @param {string} node the path of Node
 */
export function manifest(root, node) {
  const method = (description, properties, required, extra = {}) => ({type: 'method', handler: 'main', description, ...extra, schema: {input: object(properties, required)}});
  const read = {readOnly: true}, long = {timeoutMs: null};
  return {
    handlers: {
      main: {run: {command: node, args: ['--no-warnings', `${root}/src/main.mjs`]}, persistent: true, autorun: true, concurrency: 256},
      // Works through the methods of the APP.
      terminal: {run: {command: node, args: ['--experimental-ffi', '--no-warnings', `${root}/src/terminal/main.mjs`]}, timeoutMs: null},
    },
    features: {
      router: {type: 'document', description: 'How to lead events into sessions of agents, and the permissions it needs.', doc: DOC},
      'router.terminal': {...method('Open the router in a terminal: the sessions, the agents, the rules and the settings.', {}, []), handler: 'terminal', streams: {terminal: 'required'}, timeoutMs: null},
      'router.status': method('Read the state of the agent APPs, the keys that wait and the missing permissions.', {}, [], read),
      'router.config.get': method('Read the configuration.', {}, [], read),
      'router.config.set': method('Replace the configuration; answers with warnings about missing permissions.', {
        config: object({apps: {type: 'object'}, defaults: {type: 'object'}, rules: {type: 'array', items: {type: 'object'}}}), baseVersion: {type: 'integer', minimum: 0},
        strict: describe(boolean, 'Refuse a configuration that would give warnings.')}, ['config']),
      'router.sessions': {type: 'document', description: 'The keys and their sessions: read, clear, move or delete them.', doc: 'A key is made by a rule or by `router.chat.send`. Each has one session of an agent APP; `clear` and `switch` give it a new one. A session that moves takes along what its agent has read, also to another provider; `transfer` of an entry in `apps` limits that: `full` (default), `history` or `handoff`, which is only a summary. `router.terminal` shows them all.'},
      'router.sessions.list': method('List the keys with their sessions, the last used first.', {cursor: string, limit: {...integer, minimum: 1, maximum: 100}}, [], read),
      'router.sessions.get': method('Read the state of a key.', {key}, ['key'], read),
      'router.sessions.history': method('Read the messages and actions in the present session of a key, by pages from the end.', {key,
        from: describe(string, '"start", "end" (default) or a cursor from an earlier page.'), direction: {enum: ['forward', 'backward']}, limit: {...integer, minimum: 1, maximum: 200}}, ['key'], read),
      'router.sessions.interrupt': method('Interrupt the running turn of a key. Its events are not sent again.', {key}, ['key']),
      'router.sessions.subscriptions': {type: 'document', description: 'The events that agents have subscribed their sessions to.', doc: 'Agents make them with `router.agent.subscriptions.add`. Those of the rules are in the configuration.'},
      'router.sessions.subscriptions.list': method('List the subscriptions that agents made, of all keys or of one.', {key, cursor: string, limit: {...integer, minimum: 1, maximum: 100}}, [], read),
      'router.sessions.subscriptions.delete': method('Delete a subscription that an agent made.', {key, id: string}, ['key', 'id']),
      'router.sessions.clear': method('Start a key anew. With `handoff` the new session gets a summary and the subscriptions stay.', {key, handoff: boolean}, ['key'], long),
      'router.sessions.switch': method('Move a key to another agent with its session: whole, or else with its history, or else with a summary. Answers which: `transfer` is `full`, `history` or `handoff`; `warnings` tell of a model that the agent does not list.', {key,
        app: describe(string, 'The name of an entry in `apps`, not a node. With the present one only the model changes.'), model: describe({type: 'string', minLength: 1}, 'For this key from now on. Without it the key takes the one that it had there, or the usual one of the agent.')}, ['key', 'app'], long),
      'router.sessions.delete': method('Delete a key with its session, queue and subscriptions.', {key}, ['key'], long),
      'router.chat.send': method('Write to the agent of a key as a person: the text goes as it is. A new key gets a session.', {key, text: {type: 'string', minLength: 1}, chat}, ['key', 'text']),
      'router.sessions.changed': {type: 'event', description: 'A key got a session (`bound`), another one (`rebound`) or lost it (`unbound`).',
        schema: {data: {type: 'object', properties: {key: string, change: {enum: ['bound', 'rebound', 'unbound']}, app: string, session: {type: ['string', 'null']}}}}},
      'router.agent': {type: 'document', description: 'For agents: what a session of this router can do for itself.', doc: AGENT},
      'router.agent.me': method('For agents: read the key of this session, its rules and subscriptions, and how full its context and the session are.', {}, [], read),
      'router.agent.renew': method('For agents: go on in a new session that starts from a summary, after this turn. Only near a limit, when the router allows it.', {}, []),
      'router.agent.compact': method('For agents: replace the history in your context by a summary, after this turn.', {}, []),
      'router.agent.subscriptions': {type: 'document', description: 'For agents: the events that come to this session.', doc: 'A subscription brings only events that the lease of the session may receive. It stays when the session is replaced.'},
      'router.agent.subscriptions.list': method('For agents: list the subscriptions of this session.', {}, [], read),
      'router.agent.subscriptions.add': method('For agents: receive more events in this session.', {node: names, events, reason: describe(string, 'Comes with every event: what to do with it.'), track}, ['node', 'events']),
      'router.agent.subscriptions.delete': method('For agents: delete a subscription of this session.', {id: string}, ['id']),
    },
  };
}
