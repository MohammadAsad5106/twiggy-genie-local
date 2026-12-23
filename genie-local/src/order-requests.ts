import type {Service} from './commerce.js';

// Handle explicit history requests outside the model. Neither the receipt nor
// its identifiers become part of the model's next turn.
export function orderRequest(s:Service,uid:string,message:string) {
  const text=message.trim().toLowerCase().replace(/[.!?।]+$/u,'').trim()
    .replace(/^(?:(?:can|could|would) (?:you|i) )?(?:please )?/,'').replace(/,? please$/,'');
  const repeat=/^(?:(?:repeat|re-?order|order) (?:my |the )?(?:last|previous) (?:order|meal)(?: again)?|re-?order|same as (?:last time|my last order)|(?:my )?(?:last|pichla) order (?:repeat kar do|phir se)|पिछला ऑर्डर दोहराओ)$/u;
  if(repeat.test(text)) return {preview:s.repeatLast(uid)};

  const list=/^(?:show |list |see |view )?(?:me )?(?:my )?(?:order history|past orders|previous orders|recent orders|orders)$/;
  const last=/^(?:(?:show |see |view |get )?(?:me )?(?:my |the )?(?:last|previous) (?:order|meal)|what (?:did i order last(?: time)?|was my (?:last|previous) order)|mera pichla order dikhao)$/;
  if(list.test(text)||last.test(text)) {
    const orders=s.recentOrders(uid,list.test(text)?5:1);
    const receipts=orders.map(({cart,status})=>{
      const items=cart.items.map((item:{name:string;qty:number})=>item.qty+' × '+item.name).join(', ');
      return '- '+items+' · ₹'+cart.total+' · '+status.replaceAll('_',' ').toLowerCase();
    });
    return {reply:receipts.length?'Your recent orders\n'+receipts.join('\n'):'You have no previous orders.'};
  }

  const status=/^(?:(?:track|check|where is|where's|status of|show me the status of|what is the status of|what's the status of) (?:my |the )?(?:last |current |latest )?order(?: status)?|(?:my )?order status|mera order (?:kahan|kaha) hai|मेरा ऑर्डर कहाँ है)(?: #?([a-f0-9]{48}))?$/u.exec(text);
  const cancel=/^cancel (?:my |the )?(?:last |current |latest )?order(?: #?([a-f0-9]{48}))?$/.exec(text);
  if(!status&&!cancel) return;
  const id=status?.[1]||cancel?.[1]||s.recentOrders(uid)[0]?.order_id;
  if(!id) return {reply:'You have no previous orders.'};
  if(cancel) {
    s.cancel(uid,id);
    return {reply:'Your simulated order has been cancelled.',cancelled:true};
  }
  return {reply:'Order status: '+s.track(uid,id).status.replaceAll('_',' ').toLowerCase()+'.'};
}

