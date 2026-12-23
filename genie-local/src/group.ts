import { createHash, randomBytes } from 'node:crypto';
import type { Service } from './commerce.js';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
export class GroupOrders {
  constructor(private service:Service){service.db.exec('CREATE TABLE IF NOT EXISTS group_orders (token_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS group_members (user_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL)');}
  create(owner:string){
    const token=randomBytes(32).toString('hex'),expires=Date.now()+24*60*60*1000;
    this.service.db.prepare('DELETE FROM group_orders WHERE owner_id=? OR expires<=?').run(owner,Date.now());
    this.service.db.prepare('INSERT INTO group_orders VALUES(?,?,?)').run(hash(token),owner,expires);
    return {token,expires};
  }
  revoke(owner:string){this.service.db.prepare('DELETE FROM group_orders WHERE owner_id=?').run(owner);return {ok:true};}
  membership(user:string){const row=this.service.db.prepare('SELECT g.owner_id,g.token_hash FROM group_members m JOIN group_orders g ON g.token_hash=m.token_hash WHERE m.user_id=? AND g.expires>?').get(user,Date.now());return row?{owner:String(row.owner_id),role:'participant' as const,code:String(row.token_hash).slice(0,8).toUpperCase()}:null;}
  groupCode(owner:string){const row=this.service.db.prepare('SELECT token_hash FROM group_orders WHERE owner_id=? AND expires>?').get(owner,Date.now());return row?String(row.token_hash).slice(0,8).toUpperCase():null;}
  activeOwner(user:string){const member=this.membership(user);if(member)return member.owner;const host=this.service.db.prepare('SELECT owner_id FROM group_orders WHERE owner_id=? AND expires>?').get(user,Date.now());return host?user:null;}
  join(token:unknown,user:string,switchHost=false){
    const owner=this.owner(token),code=this.groupCode(owner);
    if(owner===user)return {role:'host' as const,code};
    const host=this.service.profile(owner),member=this.service.profile(user);
    if(host.city.trim().toLowerCase()!==member.city.trim().toLowerCase())throw Error('Your city must match the host’s city.');
    const hosting=this.groupCode(user)!==null;
    if(hosting&&!switchHost)return {role:'switch_required' as const,code};
    this.service.db.exec('BEGIN IMMEDIATE');
    try{if(hosting)this.service.db.prepare('DELETE FROM group_orders WHERE owner_id=?').run(user);this.service.db.prepare('INSERT INTO group_members VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET token_hash=excluded.token_hash').run(user,hash(String(token)));this.service.db.exec('COMMIT');}catch(error){this.service.db.exec('ROLLBACK');throw error;}
    return {role:'participant' as const,code};
  }
  leave(user:string){this.service.db.prepare('DELETE FROM group_members WHERE user_id=?').run(user);return {ok:true};}
  owner(token:unknown){
    if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw Error('Invalid or expired group link');
    const row=this.service.db.prepare('SELECT owner_id FROM group_orders WHERE token_hash=? AND expires>?').get(hash(token),Date.now());
    if(!row)throw Error('Invalid or expired group link');return String(row.owner_id);
  }
  view(token:unknown){const owner=this.owner(token);return {cart:this.service.cart(owner),code:this.groupCode(owner)};}
  search(token:unknown,guest:string,query:string){
    const owner=this.owner(token),host=this.service.profile(owner),member=this.service.profile(guest),cart=this.service.cart(owner);
    if(host.city.trim().toLowerCase()!==member.city.trim().toLowerCase())throw Error('Your city must match the host’s city. Update your food preferences to join.');
    const restaurants=this.service.search(guest,{query,city:host.city,limit:20});
    return restaurants.filter(r=>!cart.restaurant_id||r.id===cart.restaurant_id).map(r=>{
      const allowed=this.service.menu(owner,r.id).dishes;
      return {id:r.id,name:r.name,dishes:r.matching_dishes.filter(d=>!allowed.find(a=>a.id===d.id)?.blocked_for_you).map(d=>({id:d.id,name:d.name,price:d.price}))};
    }).filter(r=>r.dishes.length);
  }
  add(token:unknown,guest:string,dishId:unknown,quantity:unknown){
    const owner=this.owner(token),existing=typeof dishId==='string'?(this.service.cart(owner).items.find(item=>item.dish_id===dishId)?.qty||0):0;
    if(!Number.isInteger(quantity)||Number(quantity)<1||Number(quantity)>20)throw Error('Choose a valid dish and quantity.');
    return this.set(owner,guest,dishId,existing+Number(quantity));
  }
  set(owner:string,guest:string,dishId:unknown,quantity:unknown){
    const host=this.service.profile(owner),member=this.service.profile(guest);
    if(host.city.trim().toLowerCase()!==member.city.trim().toLowerCase())throw Error('Your city must match the host’s city.');
    if(typeof dishId!=='string'||!Number.isInteger(quantity)||Number(quantity)<0||Number(quantity)>20)throw Error('Choose a valid dish and quantity.');
    if(Number(quantity)===0)return this.service.add(owner,dishId,0);
    const restaurant=this.service.search(guest,{city:host.city,limit:20}).find(r=>r.matching_dishes.some(d=>d.id===dishId));
    // Search returns only a subset of each menu. Resolve the dish across all eligible menus instead.
    let dishRestaurant=restaurant?.id;
    if(!dishRestaurant){for(const r of this.service.search(guest,{city:host.city,limit:20})){if(this.service.menu(guest,r.id).dishes.some(d=>d.id===dishId&&!d.blocked_for_you)){dishRestaurant=r.id;break;}}}
    if(!dishRestaurant)throw Error('Dish is unavailable for your preferences or city.');
    const dish=this.service.menu(guest,dishRestaurant).dishes.find(d=>d.id===dishId);
    if(!dish || dish.blocked_for_you || (member.budget!=null&&dish.price*Number(quantity)>member.budget))throw Error('Dish is unavailable for your preferences or budget.');
    return this.service.add(owner,dishId,Number(quantity));
  }
}
