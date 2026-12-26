// A stand-in for the Telegram APP: test.emit publishes what a person would cause, a sent message is published too.
import { createRuntime } from '@flinbein/pappai-agent-kit/runtime';

let n = 1000;
const runtime = createRuntime({methods: {
  'telegram.message.send': async ({chatId, text}) => { await runtime.publish('telegram.message.created', {chatId, message: {messageId: ++n, outgoing: true, text}}); return {messageId: n}; },
  'test.emit': async ({event, data}) => { await runtime.publish(event, data); return {}; },
}});
await runtime.closed;
process.exit(0);
