import {sessionFor,clearSession,rememberOrder} from './session.js';
import {orderRequest} from './order-requests.js';
import { Service } from './commerce.js';
import { chat, recordExternalTurn } from './agent.js';
type Preview={preview_id:string;items:any[];total:number;eta_minutes:number;expires:number;second_confirmation_required:boolean;budget?:number|null;over_budget?:boolean};
type Emit=(type:string,value:any)=>void;
const YES=/^\s*(?:yes|yep|yeah|confirm|place (?:it|the order)|go ahead|approve|yes please|confirm again|haan|han|haan ji|हाँ|हां|जी हाँ|जी हां)[.!।\s]*$/i;
const NO=/^\s*(?:no|nope|cancel|cancel (?:it|the order|the review)|do not (?:place|order)|don'?t (?:place|order)|nahi|nahin|नहीं|नही)[.!।\s]*$/i;
export class Conversation {
 constructor(private runAgent=chat){}
 notePreview(uid:string,preview:Preview){sessionFor(uid).pending={preview,second:false};}
 clear(uid:string){delete sessionFor(uid).pending;}
 noteButtonResult(uid:string,previewId:string,result:any){if(result.order_id){rememberOrder(uid,result.order_id);return;}const current=sessionFor(uid).pending;if(!current||current.preview.preview_id!==previewId)return;if(result.budget_approved)sessionFor(uid).pending={...current,budgetApproved:true};else if(result.second_confirmation_required)sessionFor(uid).pending={...current,second:true};else this.clear(uid);}
 async turn(s:Service,uid:string,message:string,emit:Emit,signal?:AbortSignal){
  const current=sessionFor(uid).pending;
  if(current&&YES.test(message)){
   try {const result=s.place(uid,current.preview.preview_id,current.second?'approve again':'approve');
    if('budget_approved' in result&&result.budget_approved){sessionFor(uid).pending={...current,budgetApproved:true};const reply=`Okay, this cart can exceed your ₹${current.preview.budget} budget. Please review and confirm the order separately.`;emit('confirmation',{preview:current.preview,budgetApproved:true});emit('text',reply);recordExternalTurn(uid,message,reply);}
    else if('second_confirmation_required' in result&&result.second_confirmation_required){sessionFor(uid).pending={...current,second:true};const reply=`This order totals ₹${current.preview.total}. Please confirm a second time to place it.`;emit('confirmation',{preview:current.preview,second:true});emit('text',reply);recordExternalTurn(uid,message,reply);}
    else {rememberOrder(uid,String((result as {order_id:string}).order_id));emit('order',result);emit('text','Your simulated order has been placed.');}
   }catch(e){this.clear(uid);const reply=`Order not placed: ${e instanceof Error?e.message:String(e)}. Please review the cart again.`;emit('error',reply);recordExternalTurn(uid,message,reply);}return;
  }
  if(current&&NO.test(message)){clearSession(uid);try{s.reject(uid,current.preview.preview_id);}catch{}const reply='Okay, the preview was cancelled. No order was placed.';emit('review_cancelled',{});emit('text',reply);return;}
  // A different message ends the yes/no exchange. The service still verifies any button approval.
  if(current)this.clear(uid);
  try {
    const request=orderRequest(s,uid,message);
    if(request?.preview){
      const preview=request.preview;
      this.notePreview(uid,preview);
      emit('tool_result',{name:'preview_order',result:preview});
      const items=preview.items.map(i=>i.qty+' × '+i.name).join(', ');
      emit('text','I rebuilt your last order for review: '+items+'. Total ₹'+preview.total+(preview.over_budget?`. This exceeds your ₹${preview.budget} budget. Say “yes” to allow this total; you will still need to confirm the order.`:'. Say “yes” to place it.')+
        (preview.second_confirmation_required?' A second confirmation will be required.':''));
      return;
    }
    if(request?.reply){
      if(request.cancelled)clearSession(uid);
      emit('text',request.reply);
      return;
    }
  } catch(error) {
    emit('error',error instanceof Error?error.message:'Could not retrieve that order.');
    return;
  }
  if(/^(?:please )?(?:order (?:me )?something|order something for me|kuch order kar do)[.!?।\s]*$/i.test(message.trim())){
    const reply='What kind of food would you like, and how much should I spend?';
    emit('text',reply);
    recordExternalTurn(uid,message,reply);
    return;
  }
  const conflict=s.requestedAllergen(uid,message);
  if(conflict){const reply=`Your profile lists an allergy to ${conflict.allergen}, which is listed for ${conflict.dish} in the dataset. I can’t add that dish. Would you like a different option? Dataset labels do not guarantee allergen safety.`;emit('text',reply);recordExternalTurn(uid,message,reply);return;}
  let sawPreview=!!current,changedAfterPreview=false,assistantText='';
  let candidate:Preview|undefined;
  try {
   await this.runAgent(s,uid,message,(type,value)=>{
    // Do not publish or enable a review until the agent turn completes successfully.
    if(type==='tool_result'&&value.name==='preview_order'&&value.result?.preview_id){candidate=value.result;sawPreview=true;changedAfterPreview=false;return;}
    if(type==='tool_result'&&value.name==='add_to_cart'&&!value.result?.error){this.clear(uid);candidate=undefined;if(sawPreview)changedAfterPreview=true;}
    if(type==='text')assistantText+=value;
    emit(type,value);
   },signal);
   signal?.throwIfAborted();
  } catch(error) {
   if(candidate)try{s.reject(uid,candidate.preview_id);}catch{}
   throw error;
  }
  const cart=s.cart(uid),budget=s.profile(uid).budget;
  const overBudget=budget!=null&&cart.total>budget;
  if(!candidate&&overBudget&&(s as Service & {groupMode?:string}).groupMode!=='participant')changedAfterPreview=true;
  if(changedAfterPreview){try{candidate=s.preview(uid);emit('tool',{name:'preview_order',args:{},automatic:true});}catch{emit('error','The cart changed and a new preview could not be created. Please review your cart.');}}
  if(candidate){this.notePreview(uid,candidate);emit('tool_result',{name:'preview_order',result:candidate});}
  const pending=sessionFor(uid).pending;
  if(pending){const p=pending.preview;const summary=p.items.map(i=>`${i.qty} × ${i.name} (₹${i.qty*i.price})`).join(', ');emit('text',`\n\nOrder preview: ${summary}. Total ₹${p.total}; estimated ${p.eta_minutes} minutes. ${p.over_budget&&!pending.budgetApproved?`This exceeds your ₹${p.budget} budget. Say “yes” to allow this total; you will still need to confirm the order.`:`Say “yes” or “haan” to order, or say no to cancel.${p.second_confirmation_required?' A second confirmation will be required.':''}`}`);}
  else if(/(?:[,;:]|\b(?:but|and|however|so))\s*$/i.test(assistantText))emit('text',' I couldn’t finish that answer. Please try rephrasing your request.');
 }
}
