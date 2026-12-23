import type {Service} from './commerce.js';
import type {GroupOrders} from './group.js';
import {clearSession} from './session.js';

// The participant remains the actor for preferences and history; only the shared cart is delegated.
export function groupService(service:Service,groups:GroupOrders,user:string):Service {
  const member=groups.membership(user);if(!member)return service;
  const owner=member.owner;
  const ensure=()=>{if(groups.membership(user)?.owner!==owner)throw Error('The shared order has ended.');};
  const city=()=>{ensure();const host=service.profile(owner),guest=service.profile(user);if(host.city.trim().toLowerCase()!==guest.city.trim().toLowerCase())throw Error('Your city must match the host’s city.');return host.city;};
  return new Proxy(service,{
    get(target,key){
      if(key==='groupMode')return 'participant';
      if(key==='cart')return ()=>{ensure();return target.cart(owner);};
      if(key==='add')return (_uid:string,dishId:string,qty:number)=>{ensure();const result=groups.set(owner,user,dishId,qty);clearSession(owner);return result;};
      if(key==='preview'||key==='place'||key==='reject'||key==='repeatLast')return ()=>{throw Error('Only the host can review or place the shared order.');};
      if(key==='search')return (_uid:string,query:any={})=>{const sharedCity=city(),cart=target.cart(owner),host=target.profile(owner);if(query.city&&query.city.toLowerCase()!==sharedCity.toLowerCase())throw Error('Search must use the shared order city.');return target.search(user,{...query,city:sharedCity}).filter(r=>!cart.restaurant_id||r.id===cart.restaurant_id).map(r=>{const hostMenu=target.menu(owner,r.id).dishes;return {...r,matching_dishes:r.matching_dishes.filter(d=>!hostMenu.find(x=>x.id===d.id)?.blocked_for_you)};}).filter(r=>r.matching_dishes.length);};
      if(key==='menu')return (_uid:string,rid:string)=>{const sharedCity=city(),cart=target.cart(owner),guestMenu=target.menu(user,rid),hostMenu=target.menu(owner,rid);if(guestMenu.restaurant.city.toLowerCase()!==sharedCity.toLowerCase()||(cart.restaurant_id&&cart.restaurant_id!==rid))throw Error('Restaurant is unavailable for this shared order.');return {...guestMenu,dishes:guestMenu.dishes.map(d=>({...d,blocked_for_you:d.blocked_for_you||hostMenu.dishes.find(x=>x.id===d.id)?.blocked_for_you||null}))};};
      const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
    }
  });
}
