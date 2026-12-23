import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChat } from '../src/chat.js';
import { createTimerStore } from '../src/timers.js';

// Fake OpenRouter: replays scripted assistant messages and records each request body.
function fakeModel(replies) {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ message: replies.shift() }] }));
  };
  return { fetch, requests };
}
const call = (name, args) => ({
  role: 'assistant', content: null,
  tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});
const ask = (content) => [{ role: 'user', content }];

test('start_timer runs on the shared store and the model sees the result', async (t) => {
  t.mock.method(console, 'log', () => {});
  const store = createTimerStore();
  const { fetch, requests } = fakeModel([
    call('start_timer', { name: 'Pasta', durationSeconds: 600 }),
    { role: 'assistant', content: 'Started Pasta for 10 minutes.' },
  ]);
  const reply = await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('pasta 10 min'), store });
  assert.equal(reply, 'Started Pasta for 10 minutes.');
  assert.deepEqual(store.list().map(({ name, status }) => ({ name, status })), [{ name: 'Pasta', status: 'running' }]);
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).name, 'Pasta');
});

test('invalid input comes back to the model as an error and changes nothing', async (t) => {
  t.mock.method(console, 'log', () => {});
  const store = createTimerStore();
  const { fetch, requests } = fakeModel([
    call('start_timer', { name: 'Tea', durationSeconds: -5 }),
    { role: 'assistant', content: 'That duration is invalid.' },
  ]);
  await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('tea for -5 s'), store });
  assert.deepEqual(store.list(), []);
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).error.code, 'INVALID_INPUT');
});
