// The pages Sessions and Subscriptions: the keys, the chat of one of them, and what agents have subscribed to. All of it
// changes at once, through the methods of the router.
import { theme } from '@flinbein/pappai-tui/ui';
import { rotateOf } from '../config.mjs';
import { measure } from '../rotation.mjs';
import { clean, cleanText } from './text.mjs';

const PAGE = 20, FIRST = 30, MOST = 400, LONGEST = 4000;
const MOVED = {full: 'whole', history: 'with its history', handoff: 'with a summary'};
const cut = (text, n) => text.length > n ? `${text.slice(0, n)}…` : text;
const ago = ms => { const m = Math.floor(ms / 60e3); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`; };
const count = n => n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);

/** A line of a chat: {text, fg, dim?}. What the router sends to an agent is shown as events, not as its JSON. */
function linesOf(item, nameOf) {
  if (item.kind === 'tool') {
    const files = item.files?.length ? ` ${item.files.map(f => f.path).join(', ')}` : '', failed = item.status === 'failed';
    return [{text: `› ${clean(item.name + files)}${failed ? '  failed' : item.status === 'inProgress' ? '  …' : ''}`, fg: failed ? theme.err : theme.faint}];
  }
  if (item.kind === 'action') return [{text: item.name === 'compact' ? '— the context was compacted —' : `— ${clean(item.name)} —`, fg: theme.faint}];
  const text = cut(cleanText(item.text ?? '').trim(), LONGEST);
  if (item.role !== 'user') return [{text, fg: item.final ? theme.text : theme.dim}];
  let sent;
  try { sent = JSON.parse(item.text); } catch { /* written by a person */ }
  const events = sent?.events ?? [], fits = typeof sent === 'object' && sent !== null && ('events' in sent || 'handoff' in sent || sent.moved in MOVED) && Array.isArray(events) && events.every(e => typeof e?.event === 'string');
  if (!fits) return [{text: `▸ ${text || '(an attachment)'}`, fg: theme.accent}];
  return [
    ...(sent.moved in MOVED ? [{text: `◇ The session moved here ${MOVED[sent.moved]}`, fg: theme.accent}] : []),
    ...(typeof sent.handoff === 'string' ? [{text: '◇ The summary of the earlier session', fg: theme.accent}, {text: cut(cleanText(sent.handoff).trim(), LONGEST), fg: theme.dim}] : sent.handoff === null ? [{text: '◇ The earlier history is lost', fg: theme.warn}] : []),
    ...(sent.notice ? [{text: `◇ Notice: ${clean(Object.entries(sent.notice).map(([k, v]) => `${k} ${v}`).join(', '))}`, fg: theme.warn}] : []),
    ...events.flatMap(e => [{text: `◇ ${clean(e.event)} from ${nameOf(e.from) || clean(e.from)}`, fg: theme.accent}, {text: `  ${cut(clean(JSON.stringify(e.data) ?? ''), 300)}`, fg: theme.dim}]),
  ];
}

export function sessionPages(app) {
  const {api} = app, shell = () => app.shell;
  let list = null, starts = [undefined], find = '', chat = null, fresh = null, subs = null, more = 1;
  const apps = () => Object.keys(app.stored.config.apps);
  const redraw = key => app.redraw('sessions', key);

  // ---- What a session is like now

  function stateOf(s) {
    if (s.problem) return {text: clean(s.problem.code).replace(/_/g, ' '), color: theme.err};
    if (s.renewing) return {text: 'renewing', color: theme.accent};
    if (s.turn) return {text: 'working', color: theme.accent};
    if (s.queued) return {text: `${s.queued} waiting`, color: theme.warn};
    return {text: s.session ? 'idle' : 'no session', color: theme.dim};
  }
  function fill(s) {
    if (!s.session) return s.lost ? 'its session was deleted at the agent APP; the next event starts a new one' : 'the next event starts a session';
    if (!s.usage && s.size === undefined) return 'the agent APP does not say more';
    const [context, size, age] = measure(s, s.createdAt ?? null, rotateOf(app.stored.config, s.app), Date.now()).map(m => m.show);
    return [s.usage && `context ${count(context[0])} of ${count(context[1])}`, `size ${size.join(' of ')}`, `age ${age.join(' of ')}`].filter(Boolean).join(' · ');
  }
  const rest = s => [s.queued && (s.turn || s.problem) ? `${s.queued} waiting` : '', s.dropped ? `${s.dropped} dropped` : ''].filter(Boolean);

  // ---- The keys

  async function readList() {
    const cursor = starts.at(-1), next = await api.own('router.sessions.list', {limit: PAGE, ...(cursor ? {cursor} : {})});
    if (cursor !== starts.at(-1)) return;
    const shown = l => l && JSON.stringify([l.cursor, l.sessions.map(s => [s.key, s.app, stateOf(s).text, fill(s), rest(s), s.updatedAt && ago(Date.now() - s.updatedAt)])]);
    const changed = shown(list) !== shown(next);
    list = next;
    if (changed && !chat && !fresh) redraw();
  }
  const turnPage = to => { starts = to; list = null; void app.act('Reading…', readList).then(() => redraw()); };

  function listPage(ui, page) {
    if (!apps().length) ui.callout(page, 'warn', 'The router has no agent yet: add one on the page Agents.');
    const row = ui.row(page, {alignItems: 'flex-end'});
    ui.button(row, {key: 'chat:new', label: '+ New chat', kind: 'primary', marginBottom: 1, onPress: () => { fresh = {key: '', app: app.stored.config.defaults.app ?? apps()[0] ?? '', text: ''}; shell().refresh('new:key'); }});
    // Few keys are all in sight.
    if (list?.cursor || starts.length > 1) {
      ui.input(row, {key: 'find', label: 'Open a key', value: find, placeholder: 'tg:-1001234', onInput: v => { find = v.trim(); }});
      ui.button(row, {key: 'find:open', label: 'Open', marginBottom: 1, onPress: async () => {
        if (!find) { ui.focusKey('find'); return; }
        const key = find;
        if (await app.act('Looking…', () => api.own('router.sessions.get', {key}))) { find = ''; open(key); }
      }});
    }
    if (!list) { ui.text(page, 'Reading the sessions…', {fg: theme.dim}); return; }
    if (!list.sessions.length) ui.text(page, starts.length > 1 ? 'No more keys.' : 'No sessions yet. An event that a rule lets through starts one, or a new chat.', {fg: theme.dim, wrapMode: 'word'});
    for (const s of list.sessions) {
      const state = stateOf(s);
      ui.card(page, {key: `key:${s.key}`, title: clean(s.key), badge: state, lines: [[clean(s.app), s.updatedAt ? ago(Date.now() - s.updatedAt) : '', ...rest(s)].filter(Boolean).join(' · '), fill(s)], onPress: () => open(s.key)});
    }
    if (!list.cursor && starts.length < 2) return;
    const pager = ui.row(page);
    if (starts.length > 1) ui.button(pager, {key: 'list:back', label: '‹ Later used', onPress: () => turnPage(starts.slice(0, -1))});
    if (list.cursor) ui.button(pager, {key: 'list:next', label: 'Earlier used ›', onPress: () => turnPage([...starts, list.cursor])});
  }

  function newPage(ui, page) {
    ui.button(page, {key: 'new:back', label: '‹ Sessions', marginBottom: 1, onPress: () => { fresh = null; shell().refresh('chat:new'); }});
    ui.input(page, {key: 'new:key', label: 'Key', value: fresh.key, placeholder: 'my-chat', hint: 'Any name. A key that a rule makes leads to the session of its events.', onInput: v => { fresh.key = v.trim(); }});
    ui.dropdown(page, {key: 'new:app', label: 'Agent', value: fresh.app, options: apps().map(name => ({name, value: name})), hint: 'A key that exists keeps its agent', onChange: v => { fresh.app = v; }});
    ui.textarea(page, {key: 'new:text', label: 'Message', value: fresh.text, onInput: v => { fresh.text = v; }});
    ui.button(page, {key: 'new:send', label: 'Send', kind: 'primary', onPress: async () => {
      const {key, text, app: name} = fresh;
      if (!key) { ui.setError('new:key', 'Name the chat'); ui.focusKey('new:key'); return; }
      if (!text.trim()) { ui.setError('new:text', 'Write the first message'); ui.focusKey('new:text'); return; }
      if (await app.act('Sending…', () => api.own('router.chat.send', {key, text, ...(name ? {chat: {app: name}} : {})}))) { fresh = null; open(key); }
    }});
  }

  // ---- The chat of a key

  function open(key) {
    chat = {key, state: null, session: undefined, items: new Map(), before: null, after: null, error: null, text: '', shown: ''};
    shell().refresh('');
    void readChat().then(() => { if (chat?.key === key) redraw('chat:text'); }, e => shell().note(clean(e.message), 'err'));
  }
  const close = () => { const key = `key:${chat?.key}`; chat = null; void readList().catch(() => {}); shell().refresh(key); };

  async function readChat() {
    const mine = chat, {key} = mine;
    let state;
    try { state = await api.own('router.sessions.get', {key}); } catch (e) {
      if (e.code !== 'key_not_found') throw e;
      if (chat === mine) { close(); shell().note('This key is gone.', 'warn'); }
      return;
    }
    if (chat !== mine) return;
    mine.state = state;
    if (mine.session !== state.session || mine.items.size > MOST) Object.assign(mine, {session: state.session, items: new Map(), before: null, after: null, paged: false});
    if (state.session) await readHistory(mine);
    if (chat !== mine) return;
    const shown = JSON.stringify([stateOf(state).text, fill(state), rest(state), state.app, mine.items.size, [...mine.items.values()].slice(-20), mine.error]);
    if (shown !== mine.shown) { mine.shown = shown; redraw(); }
  }
  async function readHistory(mine) {
    const {key, session, after} = mine;
    try {
      const page = await api.own('router.sessions.history', after ? {key, from: after, direction: 'forward', limit: 100} : {key, limit: FIRST});
      // Another session meanwhile: the next reading starts with it.
      if (page.session !== session || mine.after !== after) return;
      for (const i of page.items) mine.items.set(i.id, i);
      if (!after) mine.before = page.before;
      Object.assign(mine, {after: page.after, error: null});
    } catch (e) {
      mine.error = clean(e.message);
      if (e.code === 'agent.invalid_cursor') Object.assign(mine, {items: new Map(), before: null, after: null});
    }
  }
  async function readEarlier() {
    const mine = chat, {key, session, before} = mine, page = await app.act('Reading…', () => api.own('router.sessions.history', {key, from: before, direction: 'backward', limit: FIRST}));
    if (!page || chat !== mine || page.session !== session || mine.before !== before) return;
    mine.items = new Map([...page.items.map(i => [i.id, i]), ...mine.items]);
    Object.assign(mine, {before: page.before, paged: true});
    shell().refresh();
  }
  /** Commands that wait for a summary take a minute: the page stays usable. */
  const command = async (text, method, input, done) => { const mine = chat, result = await app.act(text, () => api.own(method, {key: mine.key, ...input})); if (result) { const warning = result.warnings?.[0]?.hint, said = typeof done === 'function' ? done(result) : done; shell().note(warning ? `${said} ${clean(warning)}.` : said, warning ? 'warn' : undefined); } if (chat === mine) await readChat().catch(() => {}); };

  /** Another agent, or another model of the same one. */
  function movePage(ui, page) {
    const mine = chat, {moving, state} = mine, same = moving.app === state?.app, options = (moving.models[moving.app] ?? []).map(m => ({name: clean(m.name ?? m.id), value: m.id, description: clean(m.description ?? '')}));
    const back = () => { mine.moving = null; shell().refresh('chat:move'); };
    ui.text(page, clean(mine.key), {fg: theme.text, wrapMode: 'word', marginBottom: 1});
    ui.dropdown(page, {key: 'move:app', label: 'Agent', value: moving.app, options: apps().map(name => ({name: name === state?.app ? `${name} · now` : name, value: name})), onChange: v => { Object.assign(moving, {app: v, model: ''}); readModels(mine); shell().refresh('move:app'); }});
    if (options.length && moving.model && !options.some(o => o.value === moving.model)) options.push({name: clean(moving.model), value: moving.model, description: 'Not in the list of the agent'});
    const model = {key: 'move:model', label: 'Model', value: moving.model}, usual = same ? 'As it is' : 'The usual one';
    if (options.length) ui.dropdown(page, {...model, options: [{name: usual, value: ''}, ...options], onChange: v => { moving.model = v; shell().refresh('move:model'); }}); else ui.input(page, {...model, placeholder: usual, onInput: v => { moving.model = v.trim(); }});
    ui.text(page, same ? 'Only the model changes: the session stays.' : 'As much of the session goes over as both agents allow: everything, or its messages and actions, or a summary. The new agent and its provider get what the present one has read. Subscriptions that the new agent may not have are deleted.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
    const row = ui.row(page, {columnGap: 1});
    ui.button(row, {key: 'move:go', label: same ? 'Change' : 'Move', kind: 'primary', onPress: async () => {
      const {app: to, model: wanted} = moving;
      if (same && !wanted) { shell().note('Choose another model or another agent.', 'warn'); return; }
      back();
      await command(same ? 'Changing the model…' : 'Moving…', 'router.sessions.switch', {app: to, ...(wanted ? {model: wanted} : {})}, ({transfer}) => same ? 'The model is changed.' : `Moved to ${to}${transfer ? ` ${MOVED[transfer]}` : ''}.`);
    }});
    ui.button(row, {key: 'move:back', label: 'Cancel', onPress: back});
  }
  function readModels(mine) {
    const {moving} = mine, {app: name} = moving, node = app.stored.config.apps[name]?.node;
    if (!node || moving.models[name]) return;
    moving.models[name] = [];
    void api.call(node, 'agent.models').then(({models}) => { moving.models[name] = models; if (chat === mine && mine.moving === moving) redraw(); }, () => {});
  }

  function chatPage(ui, page) {
    if (chat.moving) { movePage(ui, page); return; }
    const {key, state, items, before, error} = chat, busy = state?.turn ? ' The running turn is interrupted.' : '';
    ui.text(page, clean(key), {fg: theme.text, wrapMode: 'word', marginBottom: 1});
    if (!state) ui.text(page, 'Reading…', {fg: theme.dim});
    // It stays at the beginning: without it the focus, and the page with it, would go to the end.
    if (before || chat.paged) ui.button(page, {key: 'chat:earlier', label: before ? 'Show earlier' : 'This is the beginning', marginBottom: 1, onPress: () => { if (before) void readEarlier(); }});
    let turn;
    for (const item of items.values()) {
      if (turn !== undefined && item.turn !== turn) ui.box(page, {height: 1});
      ({turn} = item);
      for (const {text, fg} of linesOf(item, app.nameOf)) ui.text(page, text, {fg, wrapMode: 'word'});
    }
    if (error) ui.callout(page, 'warn', `The history cannot be read: ${error}`);
    const foot = ui.box(page, {flexDirection: 'column', flexShrink: 0, marginTop: 1});
    if (state) {
      const s = stateOf(state), line = ui.box(foot, {flexDirection: 'column', flexShrink: 0});
      ui.text(line, [clean(state.app), s.text, ...rest(state)].join(' · '), {fg: s.color, wrapMode: 'word'});
      ui.text(line, fill(state), {fg: theme.dim, wrapMode: 'word'});
    }
    ui.textarea(foot, {key: 'chat:text', value: chat.text, height: 2, placeholder: state?.turn ? 'Write to the agent: it joins the running turn' : 'Write to the agent', onInput: v => { chat.text = v; }});
    // Whoever writes sees the buttons too: with them the page is at its end, and new messages move it on.
    ui.ring.find(e => e.key === 'chat:text').whole = foot;
    const row = ui.row(foot, {columnGap: 1}), button = (id, label, onPress, kind) => ui.button(row, {key: `chat:${id}`, label, kind, onPress});
    button('send', 'Send', async () => {
      const mine = chat, {text} = mine;
      if (!text.trim()) { ui.focusKey('chat:text'); return; }
      if (!await app.act('Sending…', () => api.own('router.chat.send', {key, text}))) return;
      if (mine.text === text) mine.text = '';
      if (chat === mine) { redraw('chat:text'); await readChat().catch(() => {}); }
    }, 'primary');
    if (state?.turn) button('interrupt', 'Interrupt', () => command('Interrupting…', 'router.sessions.interrupt', {}, 'Interrupted. The events of the turn are not sent again.'));
    button('renew', 'Renew', async () => { if (await shell().ask('Go on in a new session that starts from a summary? A running turn ends first. This takes a turn of the agent.', [{label: 'Cancel', value: false}, {label: 'Renew', value: true}]) === true) await command('Writing the summary…', 'router.sessions.clear', {handoff: true}, 'The session is renewed.'); });
    button('clear', 'Clear', async () => { if (await app.confirm(`Start anew? The history and the subscriptions of the agent are deleted; waiting events stay.${busy}`, 'Clear')) await command('Clearing…', 'router.sessions.clear', {}, 'Cleared: the next event starts a new session.'); });
    if (state && apps().length) button('move', 'Agent and model…', () => {
      const mine = chat;
      mine.moving = {app: apps().find(name => name !== state.app) ?? state.app, model: '', models: {}};
      readModels(mine);
      shell().refresh('move:app');
    });
    button('delete', 'Delete', async () => {
      const mine = chat;
      if (!await app.confirm(`Delete this key with its session, waiting events and subscriptions?${busy}`, 'Delete')) return;
      if (await app.act('Deleting…', () => api.own('router.sessions.delete', {key}))) { if (chat === mine) close(); shell().note('Deleted.'); }
    }, 'danger');
    button('back', '‹ Sessions', close);
  }

  // ---- Subscriptions

  async function readSubscriptions() {
    const found = [];
    let cursor;
    for (let i = 0; i < more; i++) {
      const page = await api.own('router.sessions.subscriptions.list', {limit: 50, ...(cursor ? {cursor} : {})});
      found.push(...page.subscriptions);
      ({cursor} = page);
      if (!cursor) break;
    }
    const next = {found, cursor}, changed = JSON.stringify(next) !== JSON.stringify(subs);
    subs = next;
    if (changed) app.redraw('subscriptions');
  }
  const eventsOf = events => clean(typeof events === 'string' ? events : Array.isArray(events) ? events.join(', ') : Object.entries(events).map(([name, schema]) => schema === true ? name : `${name} ${JSON.stringify(schema)}`).join(', '));
  function subscriptionsPage(ui, page) {
    ui.text(page, 'Agents subscribe their sessions to more events themselves. The subscriptions of the rules are on the page Rules.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
    if (!subs) { ui.text(page, 'Reading…', {fg: theme.dim}); return; }
    if (!subs.found.length) ui.text(page, 'No agent has subscribed to anything.', {fg: theme.dim});
    for (const s of subs.found) {
      const row = ui.box(page, {flexDirection: 'row', columnGap: 2, flexShrink: 0, marginBottom: 1}), text = ui.box(row, {flexDirection: 'column', flexGrow: 1, flexShrink: 1, flexBasis: 0});
      ui.text(text, `${eventsOf(s.events)} from ${[s.node].flat().map(n => app.nameOf(n) || clean(n)).join(', ')}`, {wrapMode: 'word'});
      ui.text(text, `${clean(s.key)} · ${clean(s.app)}`, {fg: theme.dim, wrapMode: 'word'});
      if (s.reason) ui.text(text, clean(s.reason), {fg: theme.faint, wrapMode: 'word'});
      ui.button(row, {key: `sub:${s.id}`, label: 'Delete', kind: 'danger', onPress: async () => {
        if (!await app.confirm('Delete this subscription? The agent is not told.', 'Delete')) return;
        if (await app.act('Deleting…', () => api.own('router.sessions.subscriptions.delete', {key: s.key, id: s.id}))) { await app.act('Reading…', readSubscriptions); shell().note('Deleted.'); }
      }});
    }
    if (subs.cursor) ui.button(page, {key: 'subs:more', label: 'Show more', onPress: () => { more++; void app.act('Reading…', readSubscriptions); }});
  }

  return [
    {id: 'sessions', title: 'Sessions', saves: false, poll: () => chat ? readChat() : fresh ? undefined : readList(), render: (ui, page) => (chat ? chatPage : fresh ? newPage : listPage)(ui, page)},
    {id: 'subscriptions', title: 'Subscriptions', saves: false, poll: readSubscriptions, render: subscriptionsPage},
  ];
}
