import test from 'node:test';
import assert from 'node:assert/strict';
import {chat} from '../src/agent.js';
import {Service} from '../src/commerce.js';

test('custom chat credentials require a matching endpoint and model', async t=>{
  const s=new Service(':memory:');
  const {token}=s.register('config@example.test','test-pass',{city:'Bengaluru',diet:'veg',allergens:[]});
  const uid=s.user(token).id;
  process.env.LLM_API_KEY='mock-key';
  process.env.LLM_MODEL='custom-model';
  delete process.env.LLM_BASE_URL;
  const mock=t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.equal(url,'https://example.test/v1/chat/completions');
    assert.equal(new Headers(init.headers).get('Authorization'),'Bearer mock-key');
    const body=JSON.parse(String(init.body));
    assert.equal(body.model,'custom-model');
    assert.equal(body.stream,true);
    assert.ok(body.tools.length);
    assert.ok(!('reasoning_effort' in body));
    return new Response('data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await assert.rejects(chat(s,uid,'Hi',()=>{}),/LLM_BASE_URL/);
  assert.equal(mock.mock.callCount(),0);
  process.env.LLM_BASE_URL='https://example.test/v1';
  await chat(s,uid,'Hi',()=>{});
  assert.equal(mock.mock.callCount(),1);
  s.db.close();
});
