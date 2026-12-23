import test from 'node:test';
import assert from 'node:assert/strict';
import {Service} from '../src/commerce.js';
import {Conversation} from '../src/conversation.js';
function setup(){const s=new Service(':memory:');const a=s.register('a@example.com','password123',{city:'Bengaluru',diet:'veg',allergens:[]});return {s,uid:s.user(a.token).id,c:new Conversation()};}
const events=()=>{const out:any[]=[];return {out,emit:(type:string,value:any)=>out.push({type,value})};};
test('a customer can approve exactly the pending preview by chat once',async()=>{const {s,uid,c}=setup(),e=events();s.add(uid,'D0001',1);const p=s.preview(uid);c.notePreview(uid,p);await c.turn(s,uid,'yes',e.emit);assert.ok(e.out.some(x=>x.type==='order'));assert.equal(s.cart(uid).items.length,0);assert.throws(()=>s.place(uid,p.preview_id,'approve'),/already used/);});
test('high-value chat approval requires a second distinct message',async()=>{const {s,uid,c}=setup(),e=events();s.add(uid,'D0001',6);const p=s.preview(uid);c.notePreview(uid,p);await c.turn(s,uid,'yes',e.emit);assert.ok(e.out.some(x=>x.type==='confirmation'));assert.equal(s.cart(uid).items.length,1);await c.turn(s,uid,'yes',e.emit);assert.ok(e.out.some(x=>x.type==='order'));});
test('Hinglish and Hindi confirmations still require two separate turns for high-value orders',async()=>{const {s,uid,c}=setup(),e=events();s.add(uid,'D0001',6);c.notePreview(uid,s.preview(uid));await c.turn(s,uid,'haan',e.emit);assert.ok(e.out.some(x=>x.type==='confirmation'));assert.equal(s.cart(uid).items.length,1);await c.turn(s,uid,'हाँ।',e.emit);assert.ok(e.out.some(x=>x.type==='order'));assert.equal(s.cart(uid).items.length,0);});
test('rejection and changed cart prevent placement',async()=>{const {s,uid,c}=setup(),e=events();s.add(uid,'D0001',1);let p=s.preview(uid);c.notePreview(uid,p);await c.turn(s,uid,'no',e.emit);assert.ok(e.out.some(x=>x.type==='review_cancelled'));assert.throws(()=>s.place(uid,p.preview_id,'approve'),/already used/);p=s.preview(uid);c.notePreview(uid,p);s.add(uid,'D0001',2);await c.turn(s,uid,'yes',e.emit);assert.ok(e.out.some(x=>x.type==='error'));assert.equal(s.cart(uid).items[0].qty,2);});
test('a question cannot approve the pending preview',async()=>{const {s,uid}=setup(),e=events();let invoked=false;const c=new Conversation(async(_service,_uid,_message,emit)=>{invoked=true;emit('text','Yes, it is listed as vegetarian.');});s.add(uid,'D0001',1);const p=s.preview(uid);c.notePreview(uid,p);await c.turn(s,uid,'yes, is this vegetarian?',e.emit);assert.equal(invoked,true);assert.equal(s.cart(uid).items.length,1);assert.ok(!e.out.some(x=>x.type==='order'));});

test('a cart edit after a preview creates a fresh preview before asking for approval',async()=>{const {s,uid}=setup(),e=events();s.add(uid,'D0001',1);const original=s.preview(uid);const fakeAgent=async(service:Service,userId:string,_message:string,emit:(type:string,value:any)=>void)=>{emit('tool_result',{name:'preview_order',result:original});const changed=service.add(userId,'D0001',2);emit('tool_result',{name:'add_to_cart',result:changed});};const c=new Conversation(fakeAgent);await c.turn(s,uid,'change it',e.emit);const previews=e.out.filter(x=>x.type==='tool_result'&&x.value.name==='preview_order');const latest=previews.at(-1).value.result;assert.notEqual(latest.preview_id,original.preview_id);assert.equal(latest.items[0].qty,2);assert.ok(e.out.some(x=>x.type==='text'&&x.value.includes('₹686')));await c.turn(s,uid,'yes',e.emit);assert.ok(e.out.some(x=>x.type==='order'));});

test('an explicitly requested dish containing a saved allergen is refused before model use',async()=>{const s=new Service(':memory:');const user=s.register('allergy@example.test','password123',{city:'Chennai',diet:'nonveg',allergens:['egg']});const uid=s.user(user.token).id,e=events();let called=false;const c=new Conversation(async()=>{called=true;});await c.turn(s,uid,'egg fried rice please',e.emit);assert.equal(called,false);assert.match(e.out.find(x=>x.type==='text').value,/allergy to egg/i);assert.equal(s.cart(uid).items.length,0);assert.equal(s.requestedAllergen(uid,'no egg fried rice'),null);});
test('an unfinished model response gets a clear recovery prompt',async()=>{const {s,uid}=setup(),e=events();const c=new Conversation(async(_s,_u,_m,emit)=>{emit('text',"I'm sorry, but");});await c.turn(s,uid,'find food',e.emit);assert.match(e.out.map(x=>x.value).join(''),/couldn’t finish that answer/i);});

test('an interrupted agent turn does not publish or leave an approvable review',async()=>{
 const {s,uid}=setup(),e=events();s.add(uid,'D0001',1);let previewId='';
 const c=new Conversation(async(service,userId,_message,emit)=>{const preview=service.preview(userId);previewId=preview.preview_id;emit('tool_result',{name:'preview_order',result:preview});throw Error('interrupted');});
 await assert.rejects(()=>c.turn(s,uid,'order this',e.emit),/interrupted/);
 assert.ok(!e.out.some(x=>x.type==='tool_result'&&x.value.name==='preview_order'));
 assert.throws(()=>s.place(uid,previewId,'approve'),/already used/);
 assert.equal(s.recentOrders(uid).length,0);
});

test('an over-budget cart prompts for a budget exception before separate checkout confirmations',async()=>{
 const {s,uid}=setup(),e=events();s.setProfile(uid,{city:'Bengaluru',diet:'veg',allergens:[],budget:600});
 const c=new Conversation(async(service,userId,_message,emit)=>{const cart=service.add(userId,'D0001',6);emit('tool_result',{name:'add_to_cart',result:cart});emit('text','Added to your cart.');});
 await c.turn(s,uid,'make it six',e.emit);assert.ok(e.out.some(x=>x.type==='text'&&/exceeds your ₹600 budget/.test(x.value)));assert.equal(s.recentOrders(uid).length,0);
 await c.turn(s,uid,'yes',e.emit);assert.ok(e.out.some(x=>x.type==='confirmation'&&x.value.budgetApproved));assert.equal(s.recentOrders(uid).length,0);
 await c.turn(s,uid,'yes',e.emit);assert.ok(e.out.some(x=>x.type==='confirmation'&&x.value.second));assert.equal(s.recentOrders(uid).length,0);
 await c.turn(s,uid,'yes',e.emit);assert.equal(s.recentOrders(uid).length,1);assert.equal(s.profile(uid).budget,600);
});
