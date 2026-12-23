import test from 'node:test';
import assert from 'node:assert/strict';
import {Service} from '../src/commerce.js';
test('search treats spicy as a filter and respects price, ETA, and profile',()=>{const s=new Service(':memory:');const user=s.register('x@example.com','password123',{city:'Bengaluru',diet:'veg',allergens:[]});const uid=s.user(user.token).id;const rows=s.search(uid,{query:'spicy vegetarian dosa',max_price:400,max_eta_minutes:55});assert.ok(rows.length);for(const row of rows)for(const d of row.matching_dishes){assert.ok(d.name.toLowerCase().includes('dosa'));assert.ok(d.spice_level>=3);assert.ok(d.price<=400);assert.ok(d.eta_minutes<=55);assert.equal(d.veg_type,'veg');}});
test('all restaurant descriptions are omitted from search and menus',()=>{const s=new Service(':memory:');const user=s.register('x@example.com','password123',{city:'Pune',diet:'nonveg',allergens:[]});const uid=s.user(user.token).id;const rows=s.search(uid,{query:'Chaat Point'});assert.ok(rows.some(r=>r.id==='R023'));for(const row of rows)assert.ok(!('description' in row));assert.ok(!('description' in s.menu(uid,'R023').restaurant));const other=s.search(uid,{limit:20});assert.ok(other.length);for(const row of other)assert.ok(!('description' in row));});

import {chat} from '../src/agent.js';
import {budgetFallback} from '../src/search-policy.js';

test('catalogue aliases handle sweets without hijacking restaurant names or specific dishes',()=>{
  const s=new Service(':memory:');
  const uid=s.user(s.register('category@example.com','password123',{city:'Bengaluru',diet:'veg',allergens:[]}).token).id;
  const expected=s.search(uid,{cuisine:'Desserts'});
  assert.ok(expected.length);
  for(const term of ['desser dishes','dessert dishes','sweet dishes','sweets','something sweet','mithai','मीठा']){
    assert.deepEqual(s.search(uid,{query:term}),expected);
    assert.deepEqual(s.search(uid,{cuisine:term}),expected);
  }
  const named=s.search(uid,{query:'Sweet House',city:'Chennai'});
  assert.ok(named.length && named.every(r=>r.name.startsWith('Sweet House')));
  assert.deepEqual(s.search(uid,{query:'brownie dishes'}),s.search(uid,{query:'brownie'}));
  assert.deepEqual(s.search(uid,{cuisine:'Desserts',min_price:300,max_price:400}),[]);
  s.db.close();
});

test('price fallback respects hard minimums and retains other filters',()=>{
  const filters={max_price:400,veg_only:true,max_eta_minutes:40,query:'brownie'};
  const args={min_price:300,...filters};
  assert.deepEqual(budgetFallback('buy me something in the 300 to 400 range',args),filters);
  for(const text of ['strictly between 300 and 400','nothing below ₹300','at least 300','minimum 300','300 se kam nahi']){
    assert.equal(budgetFallback(text,args),undefined);
  }
  assert.equal(budgetFallback('above 300',{min_price:300}),undefined);
});

test('chat recovers from an empty dessert price range in the same model tool turn',async t=>{
  const s=new Service(':memory:');
  const uid=s.user(s.register('range@example.com','password123',{city:'Bengaluru',diet:'veg',allergens:['peanut']}).token).id;
  const old=process.env.NEBIUS_API_KEY;
  process.env.NEBIUS_API_KEY='test';
  t.after(()=>{s.db.close();if(old===undefined)delete process.env.NEBIUS_API_KEY;else process.env.NEBIUS_API_KEY=old;});
  const requests:any[]=[],events:any[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    requests.push(JSON.parse(String(init.body)));
    const first=requests.length===1;
    const delta=first?{tool_calls:[{index:0,id:'s1',function:{name:'search_restaurants',arguments:JSON.stringify({query:'desser dishes',min_price:300,max_price:400})}}]}:{content:'Here are cheaper alternatives.'};
    return new Response('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:first?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  await chat(s,uid,'buy me something sweet in the 300 to 400 range',(type,event)=>{if(type==='tool')events.push(event.args)});
  assert.deepEqual(events,[{cuisine:'Desserts',min_price:300,max_price:400},{cuisine:'Desserts',max_price:400}]);
  const {result,note}=JSON.parse(requests[1].messages.at(-1).content);
  assert.match(note,/cheaper alternatives/);
  const matches=result.flatMap((r:any)=>r.matching_dishes);
  assert.equal(matches[0].price,223);
  assert.equal(Math.max(...matches.map((d:any)=>d.price)),223);
  assert.ok(matches.every((d:any)=>d.veg_type==='veg'&&!d.allergens.includes('peanut')));
  assert.equal(s.cart(uid).items.length,0);
});
