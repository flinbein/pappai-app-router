// The persistent process of the APP. Its state is in $HOME/.pappai-router/NODE_ID: a clone of the APP starts empty.
import { accessSync, constants, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ConfigStore } from '@flinbein/pappai-agent-kit/config';
import { createRuntime, MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { validateRouterConfig } from './config.mjs';
import { manifest } from './manifest.mjs';
import { createRouter } from './router.mjs';
import { Store } from './store.mjs';

// Neither messages nor data of events go to the log.
process.on('unhandledRejection', e => console.error(`unhandled: ${e?.name} ${e?.code ?? ''}`));

// The process gets calls and events before it knows itself; they wait.
const ready = Promise.withResolvers();
ready.promise.catch(() => {});
let router, store;
const names = Object.entries(manifest('', '').features).filter(([, f]) => f.handler === 'main').map(([name]) => name);
const runtime = createRuntime({
  methods: Object.fromEntries(names.map(name => [name, async (input, ctx) => { await ready.promise; return router.methods[name](input, ctx); }])),
  onEvent: event => void ready.promise.then(() => router.onEvent(event), () => {}),
});

try {
  const self = (await runtime.me()).id, home = join(homedir(), '.pappai-router', self);
  let config;
  try {
    mkdirSync(home, {recursive: true, mode: 0o700});
    accessSync(home, constants.W_OK);
    config = new ConfigStore(join(home, 'config.json'), {validate: validateRouterConfig});
    store = new Store(join(home, 'router.sqlite'));
  } catch (e) { throw new MethodError('home_unavailable', `This APP keeps its configuration and queues in $HOME and cannot use ${homedir()}: ${e.message}`); }
  router = createRouter({runtime, self, config, store});
  // A call that is answered means that the router listens.
  await router.listen();
  ready.resolve();
  await router.start();
} catch (e) {
  console.error(`the APP cannot work: ${e.code ?? e.name} ${e.message}`);
  ready.reject(e instanceof MethodError ? e : new MethodError('router_failed', 'The router did not start; its log says why'));
}
await runtime.closed;
router?.stop();
store?.close();
process.exit(0);
