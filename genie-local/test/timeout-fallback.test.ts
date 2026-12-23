import test from 'node:test';
import assert from 'node:assert/strict';
import {Service} from '../src/commerce.js';
import {chat} from '../src/gemini-agent.js';
test('uses the fallback when the primary times out before any tool runs',async()=>{const original=globalThis.fetch;process.env.GEMINI_API_KEY='timeout-test-key';process.env.GEMINI_MODEL='gemini-helium';process.env.GEMINI_FALLBACK_MODEL='gemini-4-hydrogen';let urls:string[]=[];globalThis.fetch=async(url,init)=>{assert.equal(JSON.parse(String(init?.body)).generationConfig.thinkingConfig.thinkingLevel,String(url).includes('gemini-helium')?'minimal':'low');urls.push(String(url));if(String(url).includes('gemini-helium'))throw new DOMException('timeout','TimeoutError');return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}\n\n',{status:200});};try{const s=new Service(':memory:');const u=s.register('timeout@example.test','password123',{city:'Bengaluru',diet:'veg',allergens:[]});const events:any[]=[];await chat(s,s.user(u.token).id,'hi',(type,value)=>events.push({type,value}));assert.equal(urls.length,2);assert.ok(urls[1].includes('gemini-4-hydrogen'));assert.ok(events.some(e=>e.type==='text'&&e.value==='Hello'));}finally{globalThis.fetch=original;}});


