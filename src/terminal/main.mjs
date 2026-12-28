// router.terminal: the terminal of the router as a process of its own for every call. It works through the methods of the
// APP; nodes, folders and models are read with the rights of the APP.
import { openScreen } from '@flinbein/pappai-tui/screen';
import { connectApp } from '@flinbein/pappai-agent-kit/runtime';

const peer = connectApp();
let screen;
try {
  const {id: self} = await peer.request('me');
  const api = {
    self,
    own: (method, input) => peer.call(self, method, input),
    call: peer.call,
    nodes: async () => (await peer.request('discover')).nodes.filter(n => n.type !== 'lease'),
    help: (node, options) => peer.request('help', {node, ...options}),
    folders: async path => (await peer.request('files.list', {path})).entries.filter(e => e.type === 'directory').map(e => e.name).sort((a, b) => a.startsWith('.') - b.startsWith('.') || a.localeCompare(b)),
  };
  // An error of the router must come before the screen, which goes away with everything on it.
  const stored = await api.own('router.config.get');
  screen = await openScreen();
  const { openTerminal } = await import('./app.mjs');
  openTerminal(screen.renderer, {api, stored, onExit: screen.close});
  void peer.closed.then(screen.close);
  await screen.closed;
} catch (e) {
  screen?.close();
  await screen?.closed.catch(() => {});
  process.stderr.write(`Cannot open the terminal of the router: ${e.message}\n`);
  process.exitCode = 1;
}
peer.close();
process.exit();
