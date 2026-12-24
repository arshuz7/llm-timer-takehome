import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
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

test('the first request already carries the current timers, so the model needs no list_timers trip', async (t) => {
  t.mock.method(console, 'log', () => {});
  const store = createTimerStore();
  store.start({ name: 'Tea', durationSeconds: 180 });
  const { fetch, requests } = fakeModel([{ role: 'assistant', content: 'Tea is running.' }]);
  await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('what timers do I have?'), store });
  const [snapshotCall, snapshotResult] = requests[0].messages.slice(-2);
  assert.equal(snapshotCall.tool_calls[0].function.name, 'list_timers');
  assert.equal(snapshotResult.tool_call_id, snapshotCall.tool_calls[0].id);
  assert.deepEqual(JSON.parse(snapshotResult.content).map(({ name }) => name), ['Tea']);
});

test('several tool calls in one model response all run, in order, in a single trip', async (t) => {
  t.mock.method(console, 'log', () => {});
  const store = createTimerStore();
  const tea = store.start({ name: 'Tea', durationSeconds: 180 });
  const { fetch, requests } = fakeModel([
    { role: 'assistant', content: null, tool_calls: [
      { id: 'a', type: 'function', function: { name: 'start_timer', arguments: '{"name":"Rice","durationSeconds":900}' } },
      { id: 'b', type: 'function', function: { name: 'cancel_timer', arguments: JSON.stringify({ id: tea.id }) } },
    ] },
    { role: 'assistant', content: 'Started Rice and cancelled Tea.' },
  ]);
  await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('start rice 15 min and cancel tea'), store });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages.slice(-2).map((m) => m.tool_call_id), ['a', 'b']);
  assert.deepEqual(store.list().map(({ name }) => name), ['Rice']);
});

test('an unknown tool or broken JSON arguments come back to the model as errors and change nothing', async (t) => {
  t.mock.method(console, 'log', () => {});
  const store = createTimerStore();
  store.start({ name: 'Tea', durationSeconds: 180 });
  const { fetch, requests } = fakeModel([
    { role: 'assistant', content: null, tool_calls: [
      { id: 'a', type: 'function', function: { name: 'delete_everything', arguments: '{}' } },
      { id: 'b', type: 'function', function: { name: 'start_timer', arguments: '{"name": "Rice", durationSec' } },
      { id: 'c', type: 'function', function: { name: 'constructor', arguments: '{}' } },
    ] },
    { role: 'assistant', content: 'Something went wrong; nothing changed.' },
  ]);
  await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('wipe it all and start rice'), store });
  const results = requests[1].messages.slice(-3).map((m) => JSON.parse(m.content).error.code);
  assert.deepEqual(results, ['UNKNOWN_TOOL', 'INVALID_JSON', 'UNKNOWN_TOOL']);
  assert.deepEqual(store.list().map(({ name }) => name), ['Tea']);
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
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const fetch = async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); };
  const reply = await createChat({ apiKey: 'k', model: 'm', fetch })({ messages: ask('hi'), store: createTimerStore() });
  assert.equal(reply, 'The model is unavailable right now (timed out). Nothing was changed.');
});

async function auditLines(t, run) {
  const dir = await mkdtemp(join(tmpdir(), 'timer-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auditFile = pathToFileURL(join(dir, 'logs', 'audit.jsonl'));
  await run(auditFile);
  return (await readFile(auditFile, 'utf8')).trim().split('\n');
}
const withUsage = (message, usage) => new Response(JSON.stringify({ choices: [{ message }], usage }));

test('each request appends one audit record with tools, tokens, cost and timing, and no key', async (t) => {
  t.mock.method(console, 'log', () => {});
  const responses = [
    withUsage(call('list_timers', {}), { prompt_tokens: 100, completion_tokens: 10, cost: 0.001,
      completion_tokens_details: { reasoning_tokens: 4 } }),
    withUsage({ role: 'assistant', content: 'You have no timers.' }, { prompt_tokens: 120, completion_tokens: 5, cost: 0.002 }),
  ];
  const lines = await auditLines(t, (auditFile) =>
    createChat({ apiKey: 'secret-key', model: 'm', fetch: async () => responses.shift(), auditFile })(
      { messages: ask('what timers do I have?'), store: createTimerStore() }));
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('secret-key'));
  const record = JSON.parse(lines[0]);
  assert.equal(record.status, 'ok');
  assert.equal(record.prompt, 'what timers do I have?');
  assert.equal(record.reply, 'You have no timers.');
  assert.equal(typeof record.promptVersion, 'number');
  assert.deepEqual(record.tools.map(({ name, args, result, auto }) => ({ name, args, result, auto })), [
    { name: 'list_timers', args: {}, result: [], auto: true },
    { name: 'list_timers', args: {}, result: [], auto: undefined },
  ]);
  assert.equal(record.calls.length, 2);
  assert.deepEqual({ ...record.totals, cost: Number(record.totals.cost.toFixed(6)) },
    { tokensIn: 220, tokensOut: 15, reasoningTokens: 4, cost: 0.003 });
  assert.equal(typeof record.latencyMs, 'number');
});

test('a failed request is audited with status error and the cause', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const fetch = async () => new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), { status: 429 });
  const [line] = await auditLines(t, (auditFile) =>
    createChat({ apiKey: 'k', model: 'm', fetch, auditFile })({ messages: ask('hi'), store: createTimerStore() }));
  const record = JSON.parse(line);
  assert.equal(record.status, 'error');
  assert.match(record.error, /429/);
  assert.equal(record.calls[0].status, 'error');
  assert.equal(record.totals.cost, null);
});
