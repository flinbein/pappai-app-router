// The terminal of the router: what its pages share. Sessions and subscriptions change at once; the configuration is a draft
// until Save, and a change that somebody else makes meanwhile is taken into it.
import { isDeepStrictEqual as same } from 'node:util';
import { openShell } from '@flinbein/pappai-tui/shell';
import { configPages } from './config-pages.mjs';
import { fromDraft, placeOf, rebase, toDraft } from './model.mjs';
import { sessionPages } from './sessions.mjs';
import { clean } from './text.mjs';

/**
 * @param {import('@opentui/core').CliRenderer} renderer
 * @param {object} options
 * @param {{self: string, own(method: string, input?: object): Promise<any>, call(node: string, method: string, input?: object): Promise<any>,
 *   nodes(): Promise<object[]>, help(node: string, options: object): Promise<object>, folders(path: string): Promise<string[]>}} options.api
 * @param {{config: object, version: number}} options.stored what router.config.get says
 * @param {() => void} options.onExit
 * @param {number} [options.pollMs] how often the open page is read again
 */
export function openTerminal(renderer, {api, stored, onExit, pollMs = 2500}) {
  let base, entered, statusAt = 0, silent = false, stopped = false;
  const app = {api, stored, draft: null, status: null, nodes: null, selected: {agents: null, rules: null}};
  const adopt = ({config, version}) => { app.stored = {config, version}; base = toDraft(config); };
  app.reset = () => { app.draft = structuredClone(base); };
  adopt(stored);
  app.reset();
  app.isDirty = () => !same(app.draft, base);
  /** Whether an entry is as it was saved: only then what router.status says is about it. */
  app.untouched = item => [...base.apps, ...base.rules].some(x => x.uid === item.uid && same(x, item));

  const sessions = sessionPages(app), settings = configPages(app), pages = [...sessions, ...settings];
  const shell = app.shell = openShell(renderer, {title: ['Router', 'terminal'], pages, isDirty: app.isDirty, onSave: save, onDiscard: app.reset, onExit, start: Object.keys(stored.config.apps).length ? 'sessions' : 'agents'});

  /** Builds a page again when it is open, but does not take away what is open over it. */
  let waiting;
  app.redraw = (page, key) => {
    if (stopped || page !== undefined && shell.page !== page) return;
    clearTimeout(waiting);
    if (shell.ui.overlay) waiting = setTimeout(() => app.redraw(page, key), 100); else shell.refresh(key);
  };
  /** Does something and tells what went wrong. Returns undefined when it failed. */
  app.act = async (text, run) => { try { return await shell.busy(text, run()) ?? {}; } catch (e) { if (!stopped) shell.note(clean(e.message), 'err'); return undefined; } };
  app.confirm = async (text, label) => await shell.ask(text, [{label: 'Cancel', value: false}, {label, value: true, kind: 'danger'}]) === true;

  app.nameOf = id => id === '.' || id === api.self ? 'this router' : clean(app.nodes?.find(n => n.id === id)?.name ?? '');
  app.readNodes = async () => { app.nodes = await api.nodes(); return app.nodes; };

  // ---- Reading again

  async function sync() {
    const next = await api.own('router.config.get');
    if (next.version === app.stored.version) return false;
    const {draft, clash} = rebase(app.draft, app.stored.config, next.config);
    adopt(next);
    app.draft = draft;
    if (clash) shell.note('Somebody else has changed the same settings. Yours are kept: check them and save.', 'warn');
    return clash;
  }
  async function readStatus() {
    statusAt = Date.now();
    const before = JSON.stringify([app.status, app.stored.version]);
    app.status = await api.own('router.status');
    if (app.status.configVersion !== app.stored.version) await sync();
    if (JSON.stringify([app.status, app.stored.version]) !== before && settings.some(p => p.id === shell.page)) app.redraw(shell.page);
  }
  let timer;
  async function poll() {
    clearTimeout(timer);
    try {
      const page = pages.find(p => p.id === shell.page);
      // What could not be read may be readable now.
      if (entered && entered !== page) {
        const names = JSON.stringify(app.nodes), again = page.enter?.();
        await app.readNodes().catch(() => {});
        if (again || JSON.stringify(app.nodes) !== names) app.redraw(page.id);
      }
      entered = page;
      await page.poll?.();
      if (Date.now() - statusAt >= 2 * pollMs) await readStatus();
      if (silent && !stopped) shell.note('');
      silent = false;
    } catch (e) {
      if (!silent && !stopped) shell.note(`The router does not answer: ${clean(e.message)}`, 'err');
      silent = true;
    }
    if (!stopped) timer = setTimeout(poll, pollMs);
  }
  renderer.once('destroy', () => { stopped = true; clearTimeout(timer); clearTimeout(waiting); });
  void app.readNodes().then(() => app.redraw(), () => {});
  void poll();

  // ---- Saving

  function show({page, item, key}, message) {
    if (item) app.selected[page] = item;
    shell.go(page, key);
    shell.ui.setError(key, message);
    shell.ui.reveal();
    shell.note(message, 'err');
  }

  async function save() {
    if (!app.isDirty()) { shell.note('Nothing to save.', 'info'); return; }
    shell.ui.errors.clear();
    for (let tries = 0; ; tries++) {
      const {config, problems} = fromDraft(app.draft);
      if (problems.length) {
        for (const p of problems) shell.ui.errors.set(p.key, p.message);
        show(problems[0], problems[0].message);
        return;
      }
      let result;
      try { result = await shell.busy('Saving…', api.own('router.config.set', {config, baseVersion: app.stored.version})); } catch (e) {
        if (e.code === 'version_conflict' && tries < 3) {
          // A change of something else needs no question.
          if (await sync()) { shell.refresh(); shell.note('Not saved: somebody else has changed the same settings. Yours are kept: check them and save again.', 'warn'); return; }
          continue;
        }
        const path = e.data?.path, place = e.code === 'invalid_config' && placeOf(path, app.draft);
        if (!place) throw e;
        show(place, e.message.startsWith(`${path}: `) ? e.message.slice(path.length + 2) : e.message);
        return;
      }
      done(await api.own('router.config.get').catch(() => ({config, version: result.version})), result.warnings);
      return;
    }
  }
  function done(next, warnings) {
    const {apps, rules} = app.draft, agent = apps.find(a => a.uid === app.selected.agents)?.name.trim(), rule = rules.find(r => r.uid === app.selected.rules)?.id.trim();
    adopt(next);
    app.reset();
    // A new entry has got the identity of a stored one.
    app.selected = {agents: app.draft.apps.find(a => a.name === agent)?.uid ?? null, rules: app.draft.rules.find(r => r.id === rule)?.uid ?? null};
    if (app.status) app.status = {...app.status, warnings, configVersion: next.version};
    shell.refresh();
    if (warnings.length) shell.note(`Saved, but permissions are missing: see ${[...new Set(warnings.map(w => w.field.startsWith('/apps') ? 'Agents' : 'Rules'))].join(' and ')}.`, 'warn'); else shell.note('Saved.');
    void readStatus().catch(() => {});
  }

  return shell;
}
