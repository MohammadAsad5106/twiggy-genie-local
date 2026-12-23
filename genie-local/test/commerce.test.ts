import test from 'node:test';
import assert from 'node:assert/strict';
import {Service} from '../src/commerce.js';
const profile={city:'Bengaluru',diet:'veg' as const,allergens:['gluten'],budget:null};
function setup(){const s=new Service(':memory:');const a=s.register('a@example.com','password123',profile),b=s.register('b@example.com','password123',profile);return {s,a:s.user(a.token).id,b:s.user(b.token).id};}
test('dataset, diet, allergens, city, and budgets are enforced',()=>{const {s,a}=setup();assert.equal(s.menu(a,'R001').dishes.length,25);assert.match(s.menu(a,'R001').dishes.find(d=>d.id==='D0002')!.blocked_for_you!,/vegetarian/);assert.throws(()=>s.add(a,'D0002',1),/vegetarian/);assert.throws(()=>s.add(a,'D0003',1),/allergen/);assert.ok(s.search(a,{}).every(r=>r.city==='Bengaluru'&&r.is_open));s.setProfile(a,{...profile,budget:100});s.add(a,'D0001',1);assert.equal(s.preview(a).over_budget,true);});
test('preview requires approval, is owned and single use',()=>{const {s,a,b}=setup();s.add(a,'D0001',1);const p=s.preview(a);assert.throws(()=>s.place(b,p.preview_id,'approve'),/invalid/);assert.throws(()=>s.place(a,p.preview_id,'yes'),/approval/);const result=s.place(a,p.preview_id,'approve');assert.ok('order_id' in result);assert.throws(()=>s.place(a,p.preview_id,'approve'),/already used/);assert.throws(()=>s.track(b,(result as any).order_id),/not found/);assert.equal(s.cancel(a,(result as any).order_id).status,'CANCELLED');});
test('cart changes, rejection and expiry invalidate previews',()=>{const {s,a}=setup();s.add(a,'D0001',1);const p=s.preview(a);s.add(a,'D0001',2);s.add(a,'D0001',1);assert.throws(()=>s.place(a,p.preview_id,'approve'),/already used/);const p2=s.preview(a);s.reject(a,p2.preview_id);assert.throws(()=>s.place(a,p2.preview_id,'approve'),/already used/);const p3=s.preview(a);s.db.prepare('UPDATE previews SET expires=0 WHERE id=?').run(p3.preview_id);assert.throws(()=>s.place(a,p3.preview_id,'approve'),/expired/);});
test('high value orders require two separate approvals',()=>{const {s,a}=setup();s.add(a,'D0001',6);const p=s.preview(a);assert.equal(p.second_confirmation_required,true);assert.throws(()=>s.place(a,p.preview_id,'approve again'),/approval/);assert.equal((s.place(a,p.preview_id,'approve') as any).second_confirmation_required,true);assert.throws(()=>s.place(a,p.preview_id,'approve'),/approval/);assert.ok((s.place(a,p.preview_id,'approve again') as any).order_id);});
test('successful placement returns the validated order details after clearing the cart',()=>{const {s,a}=setup();s.add(a,'D0001',2);const preview=s.preview(a),result=s.place(a,preview.preview_id,'approve');assert.ok('order_id' in result);if(!('order_id' in result))return;assert.deepEqual(result.items,preview.items);assert.equal(result.total,preview.total);assert.equal(result.eta_minutes,preview.eta_minutes);assert.ok(result.restaurant_name);assert.equal(s.cart(a).items.length,0);});

test('each dataset city supports searching and ordering from its own restaurants',()=>{
 const s=new Service(':memory:');const user=s.register('cities@example.test','password123',{city:'Bengaluru',diet:'nonveg',allergens:[]});const uid=s.user(user.token).id;
 for(const city of ['Bengaluru','Mumbai','Delhi','Hyderabad','Pune','Chennai']){
  s.setProfile(uid,{city,diet:'nonveg',allergens:[]});assert.equal(s.modelProfile(uid).city,city);
  const results=s.search(uid,{limit:20});assert.ok(results.length,`no restaurants in ${city}`);assert.ok(results.every(r=>r.city===city));
  const dish=results[0].matching_dishes[0];s.add(uid,dish.id,1);const review=s.preview(uid);assert.equal(review.items[0].dish_id,dish.id);assert.ok('order_id' in s.place(uid,review.preview_id,'approve'));
 }
});

test('changing city prevents adding or previewing dishes from the previous city',()=>{
 const {s,a}=setup();s.add(a,'D0001',1);const previous=s.preview(a);s.setProfile(a,{...profile,city:'Mumbai'});
 assert.throws(()=>s.place(a,previous.preview_id,'approve'),/already used/);
 assert.throws(()=>s.preview(a),/current city/);assert.throws(()=>s.add(a,'D0001',2),/current city/);
 s.add(a,'D0001',0);const dish=s.search(a,{limit:20})[0].matching_dishes[0];assert.equal(s.add(a,dish.id,1).items[0].dish_id,dish.id);
});

test('over-budget approval is scoped to the reviewed cart and requires separate order confirmation',()=>{
 const {s,a}=setup();s.setProfile(a,{...profile,budget:600});s.add(a,'D0001',2);const p=s.preview(a);assert.equal(p.over_budget,true);assert.equal(p.budget,600);
 assert.throws(()=>s.place(a,p.preview_id,'approve again'),/budget approval/);assert.equal((s.place(a,p.preview_id,'approve') as any).budget_approved,true);assert.equal(s.recentOrders(a).length,0);
 assert.ok('order_id' in s.place(a,p.preview_id,'approve'));assert.equal(s.profile(a).budget,600);
 s.add(a,'D0001',2);const next=s.preview(a);assert.equal((s.place(a,next.preview_id,'approve') as any).budget_approved,true);s.add(a,'D0001',3);assert.throws(()=>s.place(a,next.preview_id,'approve'),/already used/);
});

test('over-budget high-value order needs budget consent plus two order confirmations',()=>{
 const {s,a}=setup();s.setProfile(a,{...profile,budget:600});s.add(a,'D0001',6);const p=s.preview(a);
 assert.equal((s.place(a,p.preview_id,'approve') as any).budget_approved,true);assert.equal((s.place(a,p.preview_id,'approve') as any).second_confirmation_required,true);assert.equal(s.recentOrders(a).length,0);assert.ok('order_id' in s.place(a,p.preview_id,'approve again'));
});
