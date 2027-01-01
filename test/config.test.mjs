import assert from 'node:assert/strict';
import test from 'node:test';
import { levelsOf, parseAge, rotateOf, validateRouterConfig } from '../src/config.mjs';
import { render } from '../src/template.mjs';

const lease = {rpc: [{node: 'BOT', methods: 'telegram.message.send'}], files: {open: ['workspace']}, exec: true};
const example = () => ({
  apps: {codex: {node: 'PROFILE', lease: structuredClone(lease)}},
  defaults: {app: 'codex', effort: 'medium', cwd: '/workspace/project', rotate: {maxTokens: 100000}},
  rules: [
    {id: 'new', node: 'BOT', events: {'telegram.message.created': {properties: {message: {properties: {outgoing: {const: false}}}}}}, key: 'tg:{{data.chatId}}:{{data.topicId|0}}',
      reason: 'Telegram message.', track: {key: '{{data.message.messageId}}'}, batch: {key: '{{data.chatId}}'}, chat: {instructions: 'Be brief.'}},
    {id: 'edit', node: 'BOT', events: 'telegram.message.edited', key: 'tg:{{data.chatId}}:{{data.topicId|0}}', track: {key: '{{data.message.messageId}}', absent: 'ignore', pending: 'replace', processing: 'steer'}},
  ],
});
const rejects = (change, path) => {
  const value = example();
  change(value);
  assert.throws(() => validateRouterConfig(value), e => { assert.deepEqual([e.code, e.data.path], ['invalid_config', path]); return true; });
};

test('a configuration gets its defaults', () => {
  assert.deepEqual(validateRouterConfig({}), {apps: {}, defaults: {rotate: {maxTokens: 200000, maxSize: '50MB', maxAge: '7d'}}, rules: []});
  const c = validateRouterConfig(example());
  assert.deepEqual(c.defaults.rotate, {maxTokens: 100000, maxSize: '50MB', maxAge: '7d'});
  assert.deepEqual(c.rules[0].track, {key: '{{data.message.messageId}}', absent: 'enqueue', pending: 'enqueue', processing: 'steer'});
  assert.deepEqual(c.rules[1].track, {key: '{{data.message.messageId}}', absent: 'ignore', pending: 'replace', processing: 'steer'});
  assert.deepEqual(validateRouterConfig(c), c, 'a configuration that was read can be set again');
});

test('an entry changes the limits for its own sessions', () => {
  const c = example();
  c.apps.codex.rotate = {maxSize: '100MB', renewFrom: 0.5};
  const valid = validateRouterConfig(c);
  assert.deepEqual(valid.apps.codex.rotate, {maxSize: '100MB', renewFrom: 0.5}, 'as it was written');
  assert.deepEqual(rotateOf(valid, 'codex'), {maxTokens: 100000, maxSize: '100MB', maxAge: '7d', renewFrom: 0.5});
  assert.deepEqual(rotateOf(valid, 'gone'), {maxTokens: 100000, maxSize: '50MB', maxAge: '7d'});
});

test('an entry says how much of a session may come to it', () => {
  const at = transfer => { const c = example(); if (transfer) c.apps.codex.transfer = transfer; return levelsOf(validateRouterConfig(c), 'codex'); };
  assert.deepEqual([at(), at('full'), at('history'), at('handoff')], [['full', 'history', 'handoff'], ['full', 'history', 'handoff'], ['history', 'handoff'], ['handoff']]);
});

test('a wrong field is named by its path', () => {
  for (const wrong of ['all', null, 'constructor']) rejects(c => { c.apps.codex.transfer = wrong; }, '/apps/codex/transfer');
  rejects(c => { c.extra = 1; }, '/extra');
  rejects(c => { delete c.apps.codex.node; }, '/apps/codex/node');
  rejects(c => { c.apps['a b'] = c.apps.codex; }, '/apps/a b');
  rejects(c => { c.apps.codex.lease.delegate = true; }, '/apps/codex/lease/delegate');
  rejects(c => { c.defaults.app = 'claude'; }, '/defaults/app');
  rejects(c => { c.defaults.cwd = 'project'; }, '/defaults/cwd');
  rejects(c => { c.defaults.rotate.maxAge = 'soon'; }, '/defaults/rotate/maxAge');
  rejects(c => { c.defaults.rotate.maxTokens = 0; }, '/defaults/rotate/maxTokens');
  for (const renewFrom of [0, 1, '50%', null]) rejects(c => { c.defaults.rotate.renewFrom = renewFrom; }, '/defaults/rotate/renewFrom');
  rejects(c => { c.apps.codex.rotate = {maxSize: 'big'}; }, '/apps/codex/rotate/maxSize');
  rejects(c => { c.apps.codex.rotate = {maxTurns: 5}; }, '/apps/codex/rotate/maxTurns');
  rejects(c => { c.rules[1].id = 'new'; }, '/rules/1/id');
  rejects(c => { c.rules[0].id = 'a:b'; }, '/rules/0/id');
  rejects(c => { delete c.rules[0].node; }, '/rules/0/node');
  rejects(c => { delete c.rules[0].events; }, '/rules/0/events');
  rejects(c => { c.rules[0].key = 'tg:{{data.chatId'; }, '/rules/0/key');
  rejects(c => { c.rules[0].key = 'tg:{{chatId}}'; }, '/rules/0/key');
  rejects(c => { c.rules[0].chat.app = 'claude'; }, '/rules/0/chat/app');
  rejects(c => { c.rules[0].track.absent = 'steer'; }, '/rules/0/track/absent');
  rejects(c => { c.rules[0].track.pending = 'steer'; }, '/rules/0/track/pending');
  rejects(c => { c.rules[0].track.processing = 'drop'; }, '/rules/0/track/processing');
  rejects(c => { delete c.defaults.app; }, '/rules/0/chat/app');
});

test('a template takes strings and numbers of the event', () => {
  const event = {name: 'telegram.message.created', from: 'BOT', data: {chatId: '-5', message: {messageId: 7, text: ''}, long: 'x'.repeat(300), flag: true}};
  assert.equal(render('tg:{{data.chatId}}:{{ data.message.messageId }}', event), 'tg:-5:7');
  assert.equal(render('{{from}}/{{name}}', event), 'BOT/telegram.message.created');
  assert.equal(render('tg:{{data.topicId|0}}', event), 'tg:0');
  for (const t of ['{{data.topicId}}', '{{data.message}}', '{{data.message.text}}', '{{data.flag}}', '{{data.long}}', '{{data.constructor.name}}', '{{data.__proto__}}', '{{data.chatId.length}}']) assert.equal(render(t, event), null, t);
});

test('ages', () => assert.deepEqual(['7d', '12h', '30m', '1w', 5].map(parseAge), [6048e5, 432e5, 18e5, null, null]));
