import test from 'node:test';
import assert from 'node:assert/strict';
import {Service} from '../src/commerce.js';
import {GroupOrders} from '../src/group.js';
import {groupService} from '../src/group-service.js';
import {Conversation} from '../src/conversation.js';
function setup(){const s=new Service(':memory:'),p={city:'Bengaluru',diet:'veg' as const,allergens:[]};const host=s.register('host@example.test','test-password',p),guest=s.register('guest@example.test','test-password',p);return {s,groups:new GroupOrders(s),host:s.user(host.token).id,guest:s.user(guest.token).id};}
test('group link lets a guest add to the host cart and invalidates the host preview',()=>{const {s,groups,host,guest}=setup();s.add(host,'D0001',1);const preview=s.preview(host),{token}=groups.create(host);assert.ok(groups.search(token,guest,'dosa').some(r=>r.dishes.some(d=>d.id==='D0001')));assert.equal(groups.add(token,guest,'D0001',1).items[0].qty,2);assert.equal(s.cart(guest).items.length,0);assert.throws(()=>s.place(host,preview.preview_id,'approve'),/already used/);groups.revoke(host);assert.throws(()=>groups.view(token),/Invalid or expired/);});
test('group additions enforce guest and host preferences, city and quantity',()=>{const {s,groups,host,guest}=setup(),{token}=groups.create(host);assert.throws(()=>groups.add(token,guest,'D0002',1),/unavailable/);assert.throws(()=>groups.add(token,guest,'D0001',0),/quantity/);s.setProfile(guest,{city:'Mumbai',diet:'veg',allergens:[]});assert.throws(()=>groups.add(token,guest,'D0001',1),/city/);});
test('expired links and replacement links cannot mutate the cart',()=>{const {s,groups,host,guest}=setup(),old=groups.create(host),fresh=groups.create(host);assert.throws(()=>groups.add(old.token,guest,'D0001',1),/Invalid or expired/);s.db.prepare('UPDATE group_orders SET expires=0').run();assert.throws(()=>groups.add(fresh.token,guest,'D0001',1),/Invalid or expired/);assert.equal(s.cart(host).items.length,0);});
test('an existing host is not silently joined and may explicitly switch groups',()=>{const {s,groups,host,guest}=setup();s.add(guest,'D0001',1);const first=groups.create(host),second=groups.create(guest);const decision=groups.join(first.token,guest);assert.equal(decision.role,'switch_required');assert.equal(groups.membership(guest),null);assert.ok(groups.view(second.token));const joined=groups.join(first.token,guest,true);assert.equal(joined.role,'participant');assert.equal(joined.code,groups.groupCode(host));assert.equal(groups.membership(guest)?.owner,host);assert.throws(()=>groups.view(second.token),/Invalid or expired/);assert.equal(s.cart(guest).items[0].qty,1);});
test('opening your own invite identifies you as host',()=>{const {groups,host}=setup();const {token}=groups.create(host);assert.equal(groups.join(token,host).role,'host');assert.equal(groups.membership(host),null);});
test('participant Genie uses the shared cart, respects preferences, and cannot check out',async()=>{const {s,groups,host,guest}=setup(),{token}=groups.create(host);groups.join(token,guest);const shared=groupService(s,groups,guest);let invoked=false;const agent=new Conversation(async(service,uid,_message,emit)=>{invoked=true;const result=service.add(uid,'D0001',2);emit('tool_result',{name:'add_to_cart',result});emit('text','Added.');});await agent.turn(shared,guest,'add two dosas',()=>{});assert.equal(invoked,true);assert.equal(s.cart(host).items[0].qty,2);assert.deepEqual(shared.cart(guest),s.cart(host));assert.equal(s.cart(guest).items.length,0);assert.throws(()=>shared.preview(guest),/Only the host/);assert.throws(()=>shared.place(guest,'fake','approve'),/Only the host/);groups.leave(guest);assert.equal(groupService(s,groups,guest).cart(guest).items.length,0);});
test('participant agent tool calls update the shared cart',async()=>{const {s,groups,host,guest}=setup(),{token}=groups.create(host);groups.join(token,guest);const oldFetch=globalThis.fetch,oldKey=process.env.NEBIUS_API_KEY;process.env.NEBIUS_API_KEY='test-key';let requests=0;globalThis.fetch=async(_url,init)=>{const body=JSON.parse(String(init?.body));assert.match(body.messages[0].content,/participant in a shared cart/);requests++;const chunk=requests===1?{choices:[{index:0,delta:{tool_calls:[{index:0,id:'add',function:{name:'add_to_cart',arguments:JSON.stringify({dish_id:'D0001',quantity:1})}}]},finish_reason:'tool_calls'}]}:{choices:[{index:0,delta:{content:'Added.'},finish_reason:'stop'}]};return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{status:200});};try{await new Conversation().turn(groupService(s,groups,guest),guest,'add a dosa',()=>{});assert.equal(s.cart(host).items[0].qty,1);assert.equal(s.cart(guest).items.length,0);}finally{globalThis.fetch=oldFetch;if(oldKey===undefined)delete process.env.NEBIUS_API_KEY;else process.env.NEBIUS_API_KEY=oldKey;}});
test('shared link requires sign-in and expires after host checkout',{skip:!process.env.TEST_SERVER},async()=>{
 const base=process.env.TEST_SERVER!,suffix=Date.now(),profile={city:'Bengaluru',diet:'veg',allergens:[]};
 async function register(name:string){const res=await fetch(`${base}/api/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:`${name}-${suffix}@example.test`,password:'test-password',profile})});return (await res.json() as any).token as string;}
 const host=await register('host'),guest=await register('guest');
 const post=(path:string,token:string|undefined,body:unknown)=>fetch(`${base}${path}`,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body)});
 const created=await (await post('/api/group/create',host,{})).json() as any;
 assert.equal((await post('/api/group/view',undefined,{token:created.token})).status,401);
 assert.equal((await post('/api/group/join',guest,{token:created.token})).status,200);
 assert.equal((await post('/api/tools/add_to_cart',guest,{dish_id:'D0001',quantity:1})).status,200);
 const getCart=async(token:string)=>await fetch(`${base}/api/cart`,{headers:{authorization:`Bearer ${token}`}}).then(r=>r.json()) as any;
 const hostCart=await getCart(host),guestCart=await getCart(guest);assert.equal(hostCart.items[0].qty,1);assert.equal(guestCart.items[0].qty,1);assert.equal(guestCart.shared_role,'participant');assert.equal(hostCart.group_code,guestCart.group_code);assert.match(hostCart.group_code,/^[A-F0-9]{8}$/);
 assert.equal((await post('/api/tools/add_to_cart',host,{dish_id:'D0001',quantity:2})).status,200);assert.equal((await getCart(guest)).items[0].qty,2);
 assert.equal((await post('/api/tools/preview_order',guest,{})).status,400);
 const preview=await (await post('/api/tools/preview_order',host,{})).json() as any;
 const order=await (await post('/api/tools/place_order',host,{preview_id:preview.preview_id,approval:'approve'})).json() as any;assert.ok(order.order_id);
 assert.equal((await post('/api/group/view',guest,{token:created.token})).status,400);
 assert.equal((await getCart(guest)).shared_role,null);
});
test('two existing hosts explicitly switch to one shared cart',{skip:!process.env.TEST_SERVER},async()=>{
 const base=process.env.TEST_SERVER!,suffix=Date.now(),profile={city:'Bengaluru',diet:'veg',allergens:[]};
 async function register(name:string){return (await (await fetch(`${base}/api/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:`${name}-${suffix}@example.test`,password:'test-password',profile})})).json() as any).token as string;}
 const host=await register('switch-host'),guest=await register('switch-guest');
 const post=(path:string,token:string,body:unknown)=>fetch(`${base}${path}`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:JSON.stringify(body)});
 const a=await (await post('/api/group/create',host,{})).json() as any,b=await (await post('/api/group/create',guest,{})).json() as any;
 const decision=await (await post('/api/group/join',guest,{token:a.token})).json() as any;assert.equal(decision.role,'switch_required');assert.equal((await post('/api/group/view',guest,{token:b.token})).status,200);
 assert.equal((await (await post('/api/group/join',guest,{token:a.token,switch_host:true})).json() as any).role,'participant');
 assert.equal((await post('/api/group/view',guest,{token:b.token})).status,400);
 const cart=async(token:string)=>await fetch(`${base}/api/cart`,{headers:{authorization:`Bearer ${token}`}}).then(r=>r.json()) as any;
 await post('/api/tools/add_to_cart',host,{dish_id:'D0001',quantity:1});assert.equal((await cart(guest)).items[0].qty,1);
 await post('/api/tools/add_to_cart',guest,{dish_id:'D0001',quantity:2});const aCart=await cart(host),bCart=await cart(guest);assert.equal(aCart.items[0].qty,2);assert.equal(bCart.items[0].qty,2);assert.equal(aCart.group_code,bCart.group_code);
});
