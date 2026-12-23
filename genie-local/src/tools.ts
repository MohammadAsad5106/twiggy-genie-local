import { z } from 'zod';
import { Service } from './commerce.js';
import { timeSuggestions, weatherSuggestions } from './suggestions.js';
export const definitions = {
 suggest_by_time:{description:'Suggest eligible available dishes for the current local time, using the customer’s saved city and food preferences.',schema:z.object({})},
 suggest_by_weather:{description:'Suggest eligible dishes for current weather and time in the saved city. If weather is unavailable, use the stated fallback.',schema:z.object({})},
 search_restaurants:{description:'Search available restaurants and eligible dishes. Use min_spice (1–5) for spicy requests; query should contain dish or restaurant keywords, not the entire sentence. Use include_over_budget only when the customer asks to consider spending over their saved budget.',schema:z.object({query:z.string().optional(),city:z.string().optional(),cuisine:z.string().optional(),min_price:z.number().nonnegative().optional(),max_price:z.number().positive().optional(),max_eta_minutes:z.number().positive().optional(),min_spice:z.number().int().min(1).max(5).optional(),max_spice:z.number().int().min(1).max(5).optional(),veg_only:z.boolean().optional(),include_over_budget:z.boolean().optional(),min_rating:z.number().min(0).max(5).optional(),limit:z.number().int().min(1).max(20).optional()})},
 get_menu:{description:'Get a restaurant menu with dietary blocks',schema:z.object({restaurant_id:z.string()})},
 add_to_cart:{description:'Set dish quantity; zero removes it',schema:z.object({dish_id:z.string(),quantity:z.number().int().min(0).max(20)})},
 view_cart:{description:'View the current cart',schema:z.object({})},
 preview_order:{description:'Preview the current cart before explicit customer approval',schema:z.object({})},
 place_order:{description:'Place an approved preview. If over budget, the first approve accepts the budget exception only; obtain a separate order approval. Above ₹2,000 obtain another separate confirmation.',schema:z.object({preview_id:z.string(),approval:z.enum(['approve','approve again'])})},
 track_order:{description:'Track your order',schema:z.object({order_id:z.string()})},
 cancel_order:{description:'Cancel your eligible order',schema:z.object({order_id:z.string()})}
} as const;
export function runTool(s:Service,uid:string,name:string,input:unknown):unknown { const def=definitions[name as keyof typeof definitions]; if(!def) throw Error('Unknown tool'); const a:any=def.schema.parse(input); switch(name){ case 'suggest_by_time':return timeSuggestions(s,uid); case 'suggest_by_weather':return weatherSuggestions(s,uid); case 'search_restaurants':return s.search(uid,a); case 'get_menu':return s.menu(uid,a.restaurant_id); case 'add_to_cart':return s.add(uid,a.dish_id,a.quantity); case 'view_cart':return s.cart(uid); case 'preview_order':return s.preview(uid); case 'place_order':return s.place(uid,a.preview_id,a.approval); case 'track_order':return s.track(uid,a.order_id); case 'cancel_order':return s.cancel(uid,a.order_id); } }
