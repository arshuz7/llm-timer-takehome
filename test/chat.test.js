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

test('list then pause acts on the live store', async (t) => {
  t.mock.method(console, 'log', () => {});
  const store = createTimerStore();
  store.start({ name: 'Long', durationSeconds: 600 });
  const short = store.start({ name: 'Short', durationSeconds: 60 });
  const { fetch, requests } = fakeModel([
    call('list_timers', {}),
    call('pause_timer', { id: short.id }),
    { role: 'assistant', content: 'Paused Short.' },
  ]);
  await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('pause the shorter one'), store });
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).length, 2);
  assert.deepEqual(store.list().map(({ name, status }) => [name, status]), [['Long', 'running'], ['Short', 'paused']]);
});

test('cancelling an unknown timer returns TIMER_NOT_FOUND and keeps the others', async (t) => {
  t.mock.method(console, 'log', () => {});
  const store = createTimerStore();
  store.start({ name: 'Tea', durationSeconds: 60 });
  const { fetch, requests } = fakeModel([
    call('cancel_timer', { id: 'made-up-id' }),
    { role: 'assistant', content: 'There is no coffee timer.' },
  ]);
  await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('cancel the coffee timer'), store });
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).error.code, 'TIMER_NOT_FOUND');
  assert.equal(store.list().length, 1);
});

test('hitting the round limit reports what was already done', async (t) => {
  t.mock.method(console, 'log', () => {});
  const store = createTimerStore();
  let n = 0; // a model that never stops calling tools
  const fetch = async () => new Response(JSON.stringify({
    choices: [{ message: call('start_timer', { name: `T${n++}`, durationSeconds: 60 }) }],
  }));
  const reply = await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('start lots'), store });
  assert.equal(store.list().length, 20);
  assert.match(reply, /^I stopped after 20 steps without finishing\. Done so far: started T0, started T1, .*started T19\.$/);
});

test('a model failure mid-request reports the changes made before it', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const store = createTimerStore();
  const tea = store.start({ name: 'Tea', durationSeconds: 60 });
  const responses = [
    new Response(JSON.stringify({ choices: [{ message: call('cancel_timer', { id: tea.id }) }] })),
    new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), { status: 429 }),
  ];
  const reply = await createChat({ apiKey: 'k', model: 'm', fetch: async () => responses.shift() })({ messages: ask('cancel all'), store });
  assert.equal(reply, 'The model is unavailable right now (rate limited). Done so far: cancelled Tea.');
  assert.deepEqual(store.list(), []);
});

test('a model failure before any tool runs says nothing changed', async (t) => {
  t.mock.method(console, 'error', () => {});
  const fetch = async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); };
  const reply = await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('hi'), store: createTimerStore() });
  assert.equal(reply, 'The model is unavailable right now (timed out). Nothing was changed.');
});
