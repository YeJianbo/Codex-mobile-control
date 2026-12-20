import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import { registerGeminiWebAdvisor } from '../dist/routes/geminiWebAdvisor.js';

test('Gemini advisor submits text once, collects in the background and scopes results', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cmc-gemini-web-test-'));
  const app = Fastify();
  const ready = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const completion = Promise.withResolvers();
  const fixture = `fixture-${randomUUID()}`;
  let submissions = 0;
  globalThis[fixture] = {
    submit(options) {
      submissions++;
      assert.equal(options.prompt, 'Review this');
      assert.equal(options.newChat, true);
      assert.equal(options.port, 39422);
      assert.equal('attachFiles' in options, false);
      ready.resolve();
      return { ok: true, taskId: 'upstream-1' };
    },
    poll(options) {
      assert.equal(options.taskId, 'upstream-1');
      return answer.promise;
    },
  };
  try {
    await writeFile(path.join(directory, 'gemini-web.mjs'), `const fixture=globalThis[${JSON.stringify(fixture)}];
export const submitGeminiTask=fixture.submit;
export const pollGeminiTask=fixture.poll;
export const getStatus=()=>({cdpReachable:true,loggedIn:true,activeTab:{url:'private'}});`);
    registerGeminiWebAdvisor(app, {
      directory,
      assertLocal: request => { assert.equal(request.headers['x-test-local'], 'true'); },
      assertParent: async parent => { assert.equal(parent, 'parent-a'); },
      notify: (parent, job) => completion.resolve({ parent, job }),
    });
    const request = (method, url, payload) => app.inject({ method, url, headers: { 'x-test-local': 'true' }, payload });
    const prefix = '/api/cross-harness/gemini-web';
    const status = await request('GET', `${prefix}/status`);
    assert.equal(status.json().ready, true);
    assert.equal('activeTab' in status.json(), false);

    const payload = { parentId: 'parent-a', prompt: 'Review this', clientRequestId: randomUUID() };
    assert.equal((await request('POST', `${prefix}/tasks`, { ...payload, attach_files: ['file'] })).statusCode, 400);
    const started = await request('POST', `${prefix}/tasks`, payload);
    assert.equal(started.statusCode, 202);
    const { taskId } = started.json();
    await ready.promise;
    assert.equal((await request('POST', `${prefix}/tasks`, payload)).json().taskId, taskId);
    assert.equal(submissions, 1);
    assert.equal((await request('POST', `${prefix}/tasks`, { ...payload, prompt: 'Different' })).statusCode, 409);
    assert.equal((await request('GET', `${prefix}/tasks/${taskId}?parentId=parent-b`)).statusCode, 404);
    answer.resolve({ status: 'done', reply: 'Review result', model: 'Gemini' });
    const finished = await completion.promise;
    assert.equal(finished.parent, 'parent-a');
    const result = (await request('GET', `${prefix}/tasks/${taskId}?parentId=parent-a`)).json();
    assert.equal(result.state, 'completed');
    assert.equal(result.result, 'Review result');
    assert.equal(result.notification, 'queued');
  } finally {
    await app.close();
    delete globalThis[fixture];
    await rm(directory, { recursive: true, force: true });
  }
});
