import test from 'node:test';
import assert from 'node:assert/strict';
import {Service} from '../src/commerce.js';
import {Conversation} from '../src/conversation.js';
import {sessionFor, IDLE_MS, clearSession} from '../src/session.js';
import {recordExternalTurn} from '../src/agent.js';

function setup() {
  const s=new Service(':memory:');
  const account=s.register('test@example.com','password123',{city:'Bengaluru',diet:'veg',allergens:[]});
  const uid=s.user(account.token).id;
  const events:{type:string;value:any}[]=[];
  const emit=(type:string,value:any)=>events.push({type,value});
  const c=new Conversation(async()=>{throw Error('Unexpected model call');});
  return {uid,s,c,emit,events};
}

test('15 minute idle timeout slides with activity and drops chat and approval together',t=>{
  const {s,c,uid}=setup();
  s.add(uid,'D0001',1);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  assert.equal(IDLE_MS,900000);
  recordExternalTurn(uid,'old question','old response');
  c.notePreview(uid,s.preview(uid));
  t.mock.timers.tick(899999);
  assert.equal(sessionFor(uid).messages.length,2);
  t.mock.timers.tick(100);
  assert.ok(sessionFor(uid).pending);
  t.mock.timers.tick(900000);
  assert.deepEqual(sessionFor(uid).messages,[]);
  assert.equal(sessionFor(uid).pending,undefined);
  assert.equal(s.cart(uid).items.length,1);
  clearSession(uid);
});

test('switching to a fresh page isolates memory and never clears another account',()=>{
  const {uid}=setup();
  sessionFor(uid,'first');
  recordExternalTurn(uid,'test','reply');
  recordExternalTurn('other','independent','reply');
  assert.equal(sessionFor(uid,'first').messages.length,2);
  assert.deepEqual(sessionFor(uid,'second').messages,[]);
  clearSession(uid);
  assert.equal(sessionFor('other').messages.length,2);
  clearSession('other');
});

test('checkout clears the previous order and vague requests cannot retrieve or rebuild it',async()=>{
  const {s,uid,c,emit,events}=setup();
  recordExternalTurn(uid,'Mysore Masala Dosa','Added.');
  s.add(uid,'D0001',1);
  c.notePreview(uid,s.preview(uid));
  await c.turn(s,uid,'yes',emit);
  assert.deepEqual(sessionFor(uid).messages,[]);
  assert.equal(sessionFor(uid).pending,undefined);
  const original=s.recentOrders.bind(s);
  s.recentOrders=()=>{throw Error('History must not be queried');};
  await c.turn(s,uid,'Order me something.',emit);
  assert.match(events.at(-1)?.value,/What kind/);
  assert.equal(s.cart(uid).items.length,0);
  s.recentOrders=original;
  await c.turn(s,uid,'What did I order last time?',emit);
  assert.match(events.at(-1)?.value,/Mysore Masala Dosa/);
  assert.doesNotMatch(JSON.stringify(sessionFor(uid).messages),/Dosa/);
  await c.turn(s,uid,'repeat my last order',emit);
  assert.equal(s.cart(uid).items[0].dish_id,'D0001');
  assert.equal(s.recentOrders(uid,5).length,1);
  assert.ok(sessionFor(uid).pending);
  await c.turn(s,uid,'yes',emit);
  assert.equal(s.recentOrders(uid,5).length,2);
  assert.deepEqual(sessionFor(uid).messages,[]);
});

test('reorders cannot overwrite a live cart, bypass budgets or skip high-value approval',async()=>{
  const {s,c,uid,emit,events}=setup();
  s.add(uid,'D0001',6);
  const preview=s.preview(uid);
  s.place(uid,preview.preview_id,'approve');
  const order=s.place(uid,preview.preview_id,'approve again');
  recordExternalTurn(uid,'secret dish','added');
  c.noteButtonResult(uid,preview.preview_id,order);
  assert.deepEqual(sessionFor(uid).messages,[]);
  s.add(uid,'D0001',1);
  await c.turn(s,uid,'repeat my last order',emit);
  assert.equal(s.cart(uid).items[0].qty,1);
  s.add(uid,'D0001',0);
  s.setProfile(uid,{...s.profile(uid),budget:500});
  await c.turn(s,uid,'repeat my last order',emit);
  assert.match(events.at(-1)?.value,/budget/);
  assert.equal(s.cart(uid).items.length,1);
  await c.turn(s,uid,'yes',emit);
  assert.equal(s.recentOrders(uid).length,1);
  await c.turn(s,uid,'yes',emit);
  assert.equal(events.at(-2)?.type,'confirmation');
  assert.equal(s.cart(uid).items.length,1);
  await c.turn(s,uid,'yes',emit);
  assert.equal(s.cart(uid).items.length,0);
});

test('authenticated reset revokes approval but keeps cart and profile',{skip:!process.env.TEST_SERVER},async()=>{
  const base=process.env.TEST_SERVER;
  const profile={city:'Bengaluru',diet:'veg',allergens:[]};
  const user=await fetch(base+'/api/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({email:'reset'+Date.now()+'@example.com',password:'session-test',profile})}).then(r=>r.json()) as any;
  const headers={authorization:'Bearer '+user.token,'content-type':'application/json','X-Chat-Id':'test'};
  const post=(path:string,body={})=>fetch(base+'/api/'+path,{method:'POST',headers,body:JSON.stringify(body)});
  assert.equal((await fetch(base+'/api/chat/reset',{method:'POST'})).status,401);
  await post('tools/add_to_cart',{dish_id:'D0001',quantity:1});
  const preview=await (await post('tools/preview_order')).json() as any;
  assert.ok(preview.preview_id);
  assert.equal((await post('chat/reset')).status,200);
  assert.equal((await post('tools/place_order',{preview_id:preview.preview_id,approval:'approve'})).status,400);
  const cart=await fetch(base+'/api/cart',{headers}).then(r=>r.json()) as any;
  assert.equal(cart.items[0].qty,1);
  assert.deepEqual(await fetch(base+'/api/profile',{headers}).then(r=>r.json()),profile);
});

test('model requests after agent checkout contain no previous tools, order IDs or dish names',async t=>{
  const {s,uid,emit}=setup();
  const old=process.env.NEBIUS_API_KEY;
  process.env.NEBIUS_API_KEY='fake';
  t.after(()=>{if(old===undefined)delete process.env.NEBIUS_API_KEY;else process.env.NEBIUS_API_KEY=old;});
  const requests:any[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    requests.push(body);
    const step=requests.length;
    const delta=step===1?{tool_calls:[{index:0,id:'tool'+step,function:{name:'preview_order',arguments:'{}'}}]}:{content:'What cuisine?'};
    return new Response('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:step===1?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  const chat=new Conversation();
  s.add(uid,'D0001',1);
  await chat.turn(s,uid,'place the dosa order',emit);
  assert.equal(s.recentOrders(uid).length,0);
  await chat.turn(s,uid,'yes',emit);
  assert.equal(s.recentOrders(uid).length,1);
  await chat.turn(s,uid,'show my last order',emit);
  await chat.turn(s,uid,'Find me lunch',emit);
  assert.equal(requests.length,3);
  assert.deepEqual(requests[2].messages.slice(1),[{role:'user',content:'Find me lunch'}]);
  assert.ok(!requests[2].tools.some((tool:any)=>['track_order','cancel_order'].includes(tool.function.name)));
});

test('natural status follow-up can retrieve the order placed in this conversation',async t=>{
  const {s,uid,emit,events}=setup();const old=process.env.NEBIUS_API_KEY;process.env.NEBIUS_API_KEY='fake';
  t.after(()=>{if(old===undefined)delete process.env.NEBIUS_API_KEY;else process.env.NEBIUS_API_KEY=old;clearSession(uid);});
  let calls=0;let result:any;
  t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));calls++;
    if(calls===2)result=JSON.parse(body.messages.at(-1).content).result;
    const delta=calls===1?{tool_calls:[{index:0,id:'status',function:{name:'get_current_order',arguments:'{}'}}]}:{content:`Your order is ${result.status.toLowerCase()}.`};
    return new Response('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:calls===1?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  sessionFor(uid,'page');s.add(uid,'D0001',1);const preview=s.preview(uid);const order=s.place(uid,preview.preview_id,'approve');assert.ok('order_id' in order);if(!('order_id' in order))return;
  new Conversation().noteButtonResult(uid,preview.preview_id,order);
  assert.equal(sessionFor(uid,'page').lastOrderId,order.order_id);
  await new Conversation().turn(s,uid,'whats the status',emit);
  assert.equal(result.order_id,order.order_id);assert.equal(result.cart.items[0].dish_id,'D0001');assert.ok(events.some(event=>event.type==='text'&&/order is/i.test(event.value)));
  assert.equal(sessionFor(uid,'new-page').lastOrderId,undefined);
});
