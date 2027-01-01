// The pages Agents, Rules and Settings: the draft of the configuration. The keys of the fields are those that model.mjs
// names in its problems.
import { theme } from '@flinbein/pappai-tui/ui';
import { newAccess, readConditions, toApp, toRule, writeConditions } from './model.mjs';
import { clean } from './text.mjs';
import { fieldTree, fieldValues, folderTree, ICONS, nameTree, nodeTree } from './trees.mjs';

const EXEC = [{name: 'No programs', value: ''}, {name: 'Programs with the network of the router', value: 'network'}, {name: 'Programs without network', value: 'offline'}];
const OPEN = [{name: 'Closed', value: ''}, {name: 'Read and write', value: 'open'}, {name: 'Read only', value: 'open-r'}];
const TRACK = {
  absent: ['An unknown original', [{name: 'Add the event', value: 'enqueue'}, {name: 'Ignore it', value: 'ignore'}]],
  pending: ['The original still waits', [{name: 'Add the event', value: 'enqueue'}, {name: 'Put it in its place', value: 'replace'}, {name: 'Remove the original', value: 'remove'}, {name: 'Ignore it', value: 'ignore'}]],
  processing: ['The original is in the running turn', [{name: 'Join the turn', value: 'steer'}, {name: 'Wait for the next turn', value: 'enqueue'}, {name: 'Ignore it', value: 'ignore'}]],
};
const ROTATE = [['maxTokens', 'Tokens in the context', '200000'], ['maxSize', 'Size of the session', '50MB'], ['maxAge', 'Age', '7d'], ['renewFrom', 'The agent may renew from, %', 'never']];
// The rights to call a node and to hear it do not show its name.
const SEE = '{"node": true, "discover": true}';
const pretty = value => JSON.stringify(value, null, 2);

const TRANSFER = [{name: 'Everything that is possible', value: 'full'}, {name: 'The history at most', value: 'history', description: 'Messages and actions, without the thoughts of the model'}, {name: 'Only a summary', value: 'handoff'}];

export function configPages(app) {
  const {api} = app, shell = () => app.shell, known = new Map(), models = new Map();
  const keys = new Map();
  let uid = 0, byHand = {origin: '..', key: ''};
  const refresh = key => shell().refresh(key);

  // ---- What there is to choose from

  /** Reads something once and draws the page again when it is there: {value?, error?}. */
  function learn(cache, id, read) {
    let entry = cache.get(id);
    if (!entry) {
      entry = {};
      cache.set(id, entry);
      const {page} = shell();
      void read().then(value => { entry.value = value; }, e => { entry.error = clean(e.message); }).then(() => app.redraw(page));
    }
    return entry;
  }
  /** The events and methods of a node: {name: {type, description, schema}}; the system ones are left out. */
  const featuresOf = node => !node || !shell() ? {} : learn(known, node, async () => Object.fromEntries(Object.entries(await api.help(node === '.' ? api.self : node, {features: ['**'], schema: true})).filter(([name]) => !name.startsWith('$.'))));
  const modelsOf = node => !node ? {} : learn(models, node, async () => (await api.call(node, 'agent.models')).models);
  const nodesWith = (title, allow) => async () => {
    const nodes = await app.act('Reading the tree…', app.readNodes);
    if (nodes && !nodes.some(n => n.type === 'app' && n.id !== api.self)) { shell().note(`The router sees no other APPs, so type the ID. To choose from the tree it needs ${SEE}.`, 'warn'); return null; }
    return nodes ? {title, roots: nodeTree(nodes), allow, icons: ICONS} : null;
  };
  const folders = value => () => app.act('Reading the folders…', () => folderTree(api.folders, value()));
  const describeNode = id => app.nameOf(id) ? {text: app.nameOf(id)} : app.nodes ? {text: `For its name the router needs ${SEE}`} : null;

  // ---- Parts of the pages

  const remove = (ui, row, key, first, onPress) => {
    const box = ui.box(row, {flexDirection: 'column', flexShrink: 0});
    if (first) ui.text(box, ' ');
    ui.button(box, {key, label: '✕', kind: 'danger', onPress});
  };
  /** What router.status misses for an entry; after a change it may be about something else. */
  const warnings = (item, field) => !app.untouched(item) ? [] : (app.status?.warnings ?? []).filter(w => w.field === field || w.field.startsWith(`${field}/`));
  const warn = (ui, parent, list) => { for (const w of list) ui.callout(parent, 'warn', clean(w.hint ?? w.code)); };
  const json = (ui, parent, key, value, onInput) => ui.textarea(parent, {key, label: 'JSON', value, height: 6, onInput});

  /** Names of events or methods with conditions. part: a held `names` of the model; schemaOf: what a feature says of its data. */
  function names(ui, parent, {part, prefix, node, type, schemaOf, add, hint}) {
    const {f} = part, features = Object.fromEntries(Object.entries(featuresOf(node).value ?? {}).filter(([, x]) => x.type === type)), any = Object.keys(features).length > 0;
    if (f.json !== null) { json(ui, parent, `${prefix}:json`, f.json, v => { f.json = v; }); return; }
    f.list.forEach((entry, i) => {
      const id = `${prefix}:${i}`, schema = schemaOf(features[entry.name] ?? {}), row = ui.row(parent, {flexWrap: 'nowrap', columnGap: 1});
      ui.lookup(row, {key: `${id}:name`, label: i ? undefined : type === 'event' ? 'Event' : 'Method', value: entry.name, hint, placeholder: type === 'event' ? 'telegram.message.created' : 'telegram.message.send', onInput: v => { entry.name = v; },
        describe: v => v.includes('*') ? {text: 'A pattern: all names that match'} : any && !features[v] ? {text: `This APP has no such ${type}`, kind: 'warn'} : features[v]?.description ? {text: clean(features[v].description)} : null,
        ...(any ? {browse: () => ({title: `Choose ${type === 'event' ? 'an event' : 'a method'}`, roots: nameTree(features)})} : {})});
      remove(ui, row, `${id}:remove`, !i, () => { f.list.splice(i, 1); refresh(`${prefix}:add`); });
      const under = ui.box(parent, {flexDirection: 'column', flexShrink: 0, paddingLeft: 3});
      if (entry.json !== null) json(ui, under, `${id}:json`, entry.json, v => { entry.json = v; });
      entry.conditions.forEach((c, j) => {
        const line = ui.row(under, {flexWrap: 'nowrap', columnGap: 1}), fields = schema ? fieldTree(schema) : [], values = schema && c.path ? fieldValues(schema, c.path) : [];
        ui.lookup(line, {key: `${id}:${j}:path`, label: j ? undefined : 'Only when the field', value: c.path, placeholder: 'chatId', onInput: v => { c.path = v; }, ...(fields.length ? {browse: () => ({title: 'Choose a field', roots: fields, allow: n => !n.children})} : {})});
        ui.input(line, {key: `${id}:${j}:values`, label: j ? undefined : 'is', value: c.values, placeholder: 'one, or, another', ...(values.length ? {hint: `One of: ${clean(values.join(', '))}`} : {}), onInput: v => { c.values = v; }});
        remove(ui, line, `${id}:${j}:remove`, !j, () => { entry.conditions.splice(j, 1); refresh(`${id}:condition`); });
      });
      const buttons = ui.row(under, {columnGap: 1, marginBottom: 1});
      if (entry.json === null) ui.button(buttons, {key: `${id}:condition`, label: '+ Condition', onPress: () => { entry.conditions.push({path: '', values: ''}); refresh(`${id}:${entry.conditions.length - 1}:path`); }});
      ui.button(buttons, {key: `${id}:form`, label: entry.json === null ? 'As JSON' : 'As fields', onPress: () => {
        if (entry.json === null) {
          let wrong;
          const written = writeConditions(entry.conditions, (key, message) => { wrong ??= [key, message]; });
          if (wrong) { ui.setError(`${id}:${wrong[0]}`, wrong[1]); ui.focusKey(`${id}:${wrong[0]}`); return; }
          Object.assign(entry, {json: pretty(written), conditions: []});
        } else {
          let found = null;
          try { found = readConditions(JSON.parse(entry.json)); } catch { /* told below */ }
          if (!found || found.loose) { shell().note(found ? 'This schema also lets data through that has no such field; conditions cannot say that.' : 'This schema says more than which values a field may have.', 'warn'); return; }
          Object.assign(entry, {json: null, conditions: found.conditions});
        }
        refresh(`${id}:form`);
      }});
    });
    ui.button(parent, {key: `${prefix}:add`, label: add, marginBottom: 1, onPress: () => { f.list.push({name: '', json: null, conditions: []}); refresh(`${prefix}:${f.list.length - 1}:name`); }});
  }

  function rotation(ui, parent, part, prefix, inherited) {
    const row = ui.row(parent);
    for (const [k, label, usual] of ROTATE) ui.input(row, {key: `${prefix}:rotate:${k}`, label, value: part.f[k], placeholder: inherited?.[k] || usual, minWidth: 26, onInput: v => { part.f[k] = v; }});
  }

  /** The settings of a new session. defaults: what holds where a field is empty; null on the page of the defaults themselves. */
  function chatForm(ui, parent, part, prefix, defaults) {
    const {f} = part, row = ui.row(parent), apps = app.draft.apps.map(a => a.name.trim()).filter(Boolean), usual = v => v ? `As in Settings (${clean(v)})` : 'As in Settings';
    const other = (value, options) => value && !options.some(o => o.value === value) ? [{name: clean(value), value}] : [];
    const choices = apps.map(name => ({name, value: name}));
    ui.dropdown(row, {key: `${prefix}:app`, label: 'Agent', value: f.app, options: [{name: defaults ? usual(defaults.app) : 'None: every rule names one', value: ''}, ...choices, ...other(f.app, choices)], onChange: v => { f.app = v; refresh(`${prefix}:app`); }});
    const node = app.draft.apps.find(a => a.name.trim() === (f.app || defaults?.app))?.node, list = modelsOf(node).value ?? [], empty = defaults ? usual(defaults.model) : 'Default';
    if (list.length) {
      const options = list.map(m => ({name: clean(m.name ?? m.id), value: m.id, description: clean(m.description ?? '')})), model = list.find(m => m.id === (f.model || defaults?.model)) ?? list.find(m => m.isDefault), efforts = (model?.efforts ?? []).map(e => ({name: clean(e), value: e}));
      ui.dropdown(row, {key: `${prefix}:model`, label: 'Model', value: f.model, options: [{name: empty, value: ''}, ...options, ...other(f.model, options)], onChange: v => { f.model = v; refresh(`${prefix}:model`); }});
      ui.dropdown(row, {key: `${prefix}:effort`, label: 'Effort', value: f.effort, options: [{name: defaults ? usual(defaults.effort) : 'Default', value: ''}, ...efforts, ...other(f.effort, efforts)], onChange: v => { f.effort = v; }});
    } else {
      ui.input(row, {key: `${prefix}:model`, label: 'Model', value: f.model, placeholder: empty, onInput: v => { f.model = v; }});
      ui.input(row, {key: `${prefix}:effort`, label: 'Effort', value: f.effort, placeholder: defaults ? usual(defaults.effort) : 'Default', onInput: v => { f.effort = v; }});
    }
    ui.lookup(parent, {key: `${prefix}:cwd`, label: 'Folder', value: f.cwd, placeholder: defaults ? usual(defaults.cwd) : '/workspace/project', hint: 'Where the agent works. The entry of the agent must open it.', onInput: v => { f.cwd = v; }, browse: folders(() => f.cwd)});
    ui.textarea(parent, {key: `${prefix}:instructions`, label: 'Instructions', value: f.instructions, hint: defaults ? 'Added to those in Settings' : 'What every agent should keep to', onInput: v => { f.instructions = v; }});
    const project = ui.row(parent), flags = value => [{name: defaults ? usual(value) : 'Yes, by default', value: ''}, {name: 'Yes', value: 'yes'}, {name: 'No', value: 'no'}];
    ui.dropdown(project, {key: `${prefix}:projectInstructions`, label: 'Read AGENTS.md of the folder', value: f.projectInstructions, minWidth: 28, options: flags(defaults?.projectInstructions), onChange: v => { f.projectInstructions = v; }});
    ui.dropdown(project, {key: `${prefix}:projectSkills`, label: 'Use the skills of the folder', value: f.projectSkills, minWidth: 28, options: flags(defaults?.projectSkills), onChange: v => { f.projectSkills = v; }});
    ui.textarea(parent, {key: `${prefix}:skills`, label: 'More folders with skills', value: f.skills, height: 2, hint: 'Whole paths, one per line', onInput: v => { f.skills = v; }});
  }

  // ---- A list of entries and one of them

  const chosen = (page, list) => list.find(x => x.uid === app.selected[page]);
  const choose = (page, item, key = '') => { app.selected[page] = item?.uid ?? null; refresh(key); };
  function backAndRemove(ui, parent, page, list, item, label, message) {
    const row = ui.row(parent, {marginBottom: 1, columnGap: 1});
    ui.button(row, {key: `${page}:back`, label, onPress: () => choose(page, null, item.uid)});
    ui.button(row, {key: `${page}:remove`, label: 'Remove', kind: 'danger', onPress: () => { list.splice(list.indexOf(item), 1); choose(page, null); shell().note(message, 'warn'); }});
  }

  // ---- Agents

  function agentsPage(ui, page) {
    const {apps} = app.draft, item = chosen('agents', apps);
    if (item) { agent(ui, page, item); return; }
    ui.text(page, 'The APPs of agents that the router works with. Each entry says what its agents may do; they never get more than the router has.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
    for (const a of apps) {
      const state = app.untouched(a) ? app.status?.apps[a.name] : null, lacks = warnings(a, `/apps/${a.name}`).length || state && (state.account !== 'ok' || state.state !== 'ok');
      ui.card(page, {key: a.uid, title: clean(a.name) || '(no name)', badge: !app.untouched(a) ? {text: 'not saved', color: theme.warn} : !state ? undefined : lacks ? {text: 'needs attention', color: theme.warn} : {text: 'ready', color: theme.ok}, onPress: () => choose('agents', a),
        lines: [app.nameOf(a.node) || a.node || '(no APP)', [`${a.rpc.length} APP${a.rpc.length === 1 ? '' : 's'} to use`, a.files.f.json !== null || Object.keys(a.files.f.open).length ? 'files' : 'no files', a.exec ? 'programs' : 'no programs'].join(' · ')]});
    }
    ui.button(page, {key: 'app:add', label: '+ Add an agent', kind: apps.length ? 'normal' : 'primary', onPress: () => {
      const added = {...toApp(null, {}, `new:${++uid}`), name: apps.length ? '' : 'codex'};
      apps.push(added);
      choose('agents', added, `${added.uid}:name`);
    }});
  }
  const ACCOUNTS = {ok: 'signed in', login_required: 'not signed in', expired: 'the sign-in has expired', no_answer: 'does not answer'};
  function agent(ui, page, a) {
    const id = a.uid, state = app.untouched(a) ? app.status?.apps[a.name] : null;
    backAndRemove(ui, page, 'agents', app.draft.apps, a, '‹ Agents', 'Removed. Once it is saved, its sessions wait until an entry with this name returns.');
    // The sessions belong to the name.
    if (a.stored === null) ui.input(page, {key: `${id}:name`, label: 'Name', value: a.name, placeholder: 'codex', hint: 'Rules use it. It cannot be changed later.', onInput: v => { a.name = v; }}); else ui.text(page, clean(a.name), {fg: theme.text, marginBottom: 1});
    ui.lookup(page, {key: `${id}:node`, label: 'APP of the agent', value: a.node, placeholder: 'The ID of the APP', describe: describeNode, browse: nodesWith('Choose the APP of an agent', n => n.type === 'app' && n.id !== api.self), onInput: v => { a.node = v; }});
    if (state) ui.callout(page, state.account === 'ok' && state.state === 'ok' ? 'ok' : 'warn', [`Account: ${ACCOUNTS[state.account] ?? clean(state.account).replace(/_/g, ' ')}`, ...(state.state !== 'ok' ? [`the lease of the router is ${state.state}`] : [])].join(' · '));
    warn(ui, page, warnings(a, `/apps/${a.name}`).filter(w => !w.field.includes('/lease/rpc/')));

    const use = ui.section(page, 'APPs that the agent may use', 'The methods that it may call and the events that it may subscribe its session to. The router needs the same permissions itself.');
    a.rpc.forEach((part, i) => {
      const {f} = part, key = `${id}:rpc:${i}`, box = ui.box(use, {border: ['left'], borderColor: theme.border, paddingLeft: 1, flexDirection: 'column', flexShrink: 0, marginBottom: 1});
      const drop = () => { a.rpc.splice(i, 1); refresh(`${id}:rpc:add`); };
      if (f.json !== null) { json(ui, box, `${key}:json`, f.json, v => { f.json = v; }); ui.button(box, {key: `${key}:remove`, label: 'Remove', kind: 'danger', onPress: drop}); return; }
      const row = ui.row(box, {flexWrap: 'nowrap', columnGap: 1});
      ui.lookup(row, {key: `${key}:node`, label: 'APP', value: f.node, placeholder: 'The ID of the APP', describe: describeNode, browse: nodesWith('Choose an APP', n => n.type === 'app'), onInput: v => { f.node = v; }});
      remove(ui, row, `${key}:remove`, true, drop);
      warn(ui, box, warnings(a, `/apps/${a.name}/lease/rpc/${i}`));
      names(ui, box, {part: {f: f.methods}, prefix: `${key}:methods`, node: f.node, type: 'method', schemaOf: x => x.schema?.input, add: '+ Method'});
      names(ui, box, {part: {f: f.events}, prefix: `${key}:events`, node: f.node, type: 'event', schemaOf: x => x.schema?.data, add: '+ Event'});
    });
    ui.button(use, {key: `${id}:rpc:add`, label: '+ Add an APP', onPress: () => { a.rpc.push(newAccess()); refresh(`${id}:rpc:${a.rpc.length - 1}:node`); }});

    files(ui, page, a);
    const moves = ui.section(page, 'Sessions that move to it', 'A session of another agent goes on here, with what that agent has read. This may be another provider.');
    ui.dropdown(moves, {key: `${id}:transfer`, label: 'What comes along', value: a.transfer, options: TRANSFER, onChange: v => { a.transfer = v; }});
    const limits = ui.section(page, 'Renewal of its sessions', 'What is empty is taken from Settings.');
    rotation(ui, limits, a.rotate, id, app.draft.rotate.f);
  }
  const keyId = (origin, key) => JSON.stringify([origin, key]);
  function files(ui, page, a) {
    const s = ui.section(page, 'Files and programs', 'The folders of the router that its agents see.'), {f} = a.files, id = a.uid;
    const state = learn(keys, 'keys', () => api.call(api.self, '$.files.state')), {value} = state;
    if (f.json !== null) json(ui, s, `${id}:files:json`, f.json, v => { f.json = v; });
    else {
      // The parent of the lease is the router, so its own keys come from "..".
      const offered = value ? [...value.own.map(k => ({origin: '..', key: k.name, root: k.root, mode: k.mode})), ...value.received.filter(k => k.opened).map(k => ({origin: k.origin, key: k.key, root: k.root, mode: k.opened}))] : [];
      const all = new Map(offered.map(k => [keyId(k.origin, k.key), k]));
      for (const other of Object.keys(f.open)) if (!all.has(other)) { const [origin, key] = JSON.parse(other); all.set(other, {origin, key}); }
      const row = ui.row(s);
      for (const [k, {origin, key, root, mode}] of all) ui.dropdown(row, {key: `${id}:files:${k}`, label: clean(`${key}${root ? `  ${root}` : origin === '..' ? '' : `  of ${app.nameOf(origin) || origin}`}`), value: f.open[k] ?? '', minWidth: 28, options: mode === 'R' && f.open[k] !== 'open' ? OPEN.filter(o => o.value !== 'open') : OPEN,
        ...(value && !root ? {hint: 'The router has no such key'} : {}), onChange: v => { if (v) f.open[k] = v; else delete f.open[k]; }});
      if (state.error || value && !all.size) {
        if (state.error) ui.text(s, 'Write the names of file keys. To choose from them, the router needs {"node": ".", "methods": "$.files.state"}.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
        else ui.text(s, 'The router has no file keys: open some for it, or make its own.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
      }
      if (state.error) {
        const add = ui.row(s, {flexWrap: 'nowrap', columnGap: 1});
        ui.input(add, {key: `${id}:files:origin`, label: 'Made by', value: byHand.origin, placeholder: '..', onInput: v => { byHand.origin = v.trim(); }});
        ui.input(add, {key: `${id}:files:key`, label: 'File key', value: byHand.key, placeholder: 'project', onInput: v => { byHand.key = v.trim(); }});
        const box = ui.box(add, {flexDirection: 'column', flexShrink: 0});
        ui.text(box, ' ');
        ui.button(box, {key: `${id}:files:add`, label: 'Open', onPress: () => {
          if (!byHand.key || !byHand.origin) { ui.focusKey(`${id}:files:key`); return; }
          const k = keyId(byHand.origin, byHand.key);
          f.open[k] ??= 'open'; byHand = {origin: '..', key: ''};
          refresh(`${id}:files:${k}`);
        }});
      }
    }
    ui.dropdown(s, {key: `${id}:exec`, label: 'Programs', value: a.exec, options: EXEC, hint: 'A shell with the folders above. Codex needs it to work with files.', onChange: v => { a.exec = v; }});
  }

  // ---- Rules

  const eventNames = ({f}) => f.json !== null ? 'JSON' : f.list.map(e => e.name || '…').join(', ');
  function rulesPage(ui, page) {
    const {rules} = app.draft, item = chosen('rules', rules);
    if (item) { rule(ui, page, item); return; }
    ui.text(page, 'A rule leads events into sessions: events with the same key go to the same session. Whoever can cause such an event drives an agent, so name the chats and people in the conditions.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
    warn(ui, page, (app.status?.warnings ?? []).filter(w => w.field === '/rules'));
    const index = r => app.stored.config.rules.findIndex(x => x.id === r.id);
    for (const r of rules) {
      const lacks = warnings(r, `/rules/${index(r)}`).length;
      ui.card(page, {key: r.uid, title: clean(r.id) || '(no name)', ...(!app.untouched(r) ? {badge: {text: 'not saved', color: theme.warn}} : lacks ? {badge: {text: 'needs attention', color: theme.warn}} : {}), onPress: () => choose('rules', r),
        lines: [clean(`${eventNames(r.events)} from ${r.node.f.split('\n').map(n => app.nameOf(n) || n || '…').join(', ')}`), clean(`key ${r.key || '…'}`)]});
    }
    ui.button(page, {key: 'rule:add', label: '+ New rule', onPress: () => {
      const added = toRule({}, `new:${++uid}`);
      added.events.f.list.push({name: '', json: null, conditions: []});
      rules.push(added);
      choose('rules', added, `${added.uid}:id`);
    }});
  }
  function rule(ui, page, r) {
    const id = r.uid, several = r.node.f.includes('\n');
    backAndRemove(ui, page, 'rules', app.draft.rules, r, '‹ Rules', 'Removed. Save to stop its events.');
    warn(ui, page, warnings(r, `/rules/${app.stored.config.rules.findIndex(x => x.id === r.id)}`));
    ui.input(page, {key: `${id}:id`, label: 'Name', value: r.id, placeholder: 'message', onInput: v => { r.id = v; }});
    if (several) ui.textarea(page, {key: `${id}:node`, label: 'Events come from', value: r.node.f, height: 2, hint: 'IDs of nodes, one per line', onInput: v => { r.node.f = v; }});
    else ui.lookup(page, {key: `${id}:node`, label: 'Events come from', value: r.node.f, placeholder: 'The ID of the APP', describe: describeNode, browse: nodesWith('Where do the events come from?', n => n.type === 'app'), onInput: v => { r.node.f = v; }});
    names(ui, page, {part: r.events, prefix: `${id}:events`, node: several ? '' : r.node.f, type: 'event', schemaOf: x => x.schema?.data, add: '+ Event'});
    ui.input(page, {key: `${id}:key`, label: 'Key of the session', value: r.key, placeholder: 'tg:{{data.chatId}}', hint: 'data.…, from and name of the event; {{data.topicId|0}} for a field that may be missing', onInput: v => { r.key = v; }});
    ui.textarea(page, {key: `${id}:reason`, label: 'What the agent should do', value: r.reason, height: 3, placeholder: 'A Telegram message. Reply with …', onInput: v => { r.reason = v; }});
    const {f} = r.track, busy = ui.section(page, 'When the session is at work', 'An event may be about an earlier one, such as an edit of a message. Without a template that is the last event of the session.');
    ui.input(busy, {key: `${id}:track:key`, label: 'What makes two events one matter', value: f.key, placeholder: '{{data.message.messageId}}', onInput: v => { f.key = v; }});
    const row = ui.row(busy);
    for (const [k, [label, options]] of Object.entries(TRACK)) ui.dropdown(row, {key: `${id}:track:${k}`, label, value: f[k], options, minWidth: 30, onChange: v => { f[k] = v; }});
    ui.input(busy, {key: `${id}:batch`, label: 'Only together with', value: r.batch, placeholder: '{{data.message.sender.id}}', hint: 'Waiting events travel in one message; with a template only those with the same value', onInput: v => { r.batch = v; }});
    chatForm(ui, ui.section(page, 'A new session', 'Only for a session that this rule starts.'), r.chat, `${id}:chat`, app.draft.chat.f);
  }

  // ---- Settings

  function settingsPage(ui, page) {
    chatForm(ui, ui.section(page, 'New sessions', 'A session that exists keeps what it began with.'), app.draft.chat, 'defaults', null);
    rotation(ui, ui.section(page, 'Renewal', 'A session above one of these limits is replaced after its turn: it writes a summary, and a new session goes on from it. A context is never let grow over 80% of the window of the model.'), app.draft.rotate, 'defaults');
  }

  const lacks = top => () => (app.status?.warnings ?? []).some(w => w.field.startsWith(top)) ? 'warn' : null;
  /** What was refused or empty is read again when a page is opened: a permission may have come. */
  const again = () => { let any = false; for (const cache of [known, models, keys]) for (const [id, entry] of cache) if (entry.error || entry.value && !Object.keys(entry.value).length) any = cache.delete(id); return any; };
  return [
    {id: 'agents', title: 'Agents', badge: lacks('/apps'), render: agentsPage, enter: again},
    {id: 'rules', title: 'Rules', badge: lacks('/rules'), render: rulesPage, enter: again},
    {id: 'settings', title: 'Settings', render: settingsPage, enter: again},
  ];
}
