import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
test('REST and independent MCP client share authenticated commerce state',{skip:!process.env.TEST_SERVER},async()=>{const base=process.env.TEST_SERVER!;const profile={city:'Bengaluru',diet:'veg',allergens:[]};const register=await fetch(`${base}/api/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:`${Date.now()}@example.com`,password:'test-password',profile})});assert.equal(register.status,200);const {token}=await register.json() as any;const unauth=await fetch(`${base}/mcp`,{method:'POST'});assert.equal(unauth.status,401);const client=new Client({name:'test-client',version:'1'});await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`),{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));const list=await client.listTools();assert.equal(list.tools.length,10);const added=await client.callTool({name:'add_to_cart',arguments:{dish_id:'D0001',quantity:1}});assert.ok(!added.isError,JSON.stringify(added));const cart=await fetch(`${base}/api/cart`,{headers:{Authorization:`Bearer ${token}`}}).then(r=>r.json()) as any;assert.equal(cart.items[0].dish_id,'D0001');await client.close();});


test('web preview accepts chat approval and high-value orders require two turns',{skip:!process.env.TEST_SERVER},async()=>{const base=process.env.TEST_SERVER!,profile={city:'Bengaluru',diet:'veg',allergens:[]};const user=await fetch(`${base}/api/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:`approval-${Date.now()}@example.com`,password:'test-password',profile})}).then(r=>r.json()) as any;const headers={'content-type':'application/json',authorization:`Bearer ${user.token}`};const post=async(path:string,body:any)=>fetch(`${base}${path}`,{method:'POST',headers,body:JSON.stringify(body)});assert.equal((await post('/api/tools/add_to_cart',{dish_id:'D0001',quantity:6})).status,200);const preview=await (await post('/api/tools/preview_order',{})).json() as any;assert.equal(preview.second_confirmation_required,true);const first=await (await post('/api/chat',{message:'yes'})).text();assert.match(first,/event: confirmation/);assert.doesNotMatch(first,/event: order/);const second=await (await post('/api/chat',{message:'yes'})).text();assert.match(second,/event: order/);const cart=await fetch(`${base}/api/cart`,{headers}).then(r=>r.json()) as any;assert.equal(cart.items.length,0);});

test('chat refuses an explicitly requested dish with a saved allergen before any tool call',{skip:!process.env.TEST_SERVER},async()=>{const base=process.env.TEST_SERVER!,profile={city:'Chennai',diet:'nonveg',allergens:['egg']};const user=await fetch(`${base}/api/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:`allergy-${Date.now()}@example.com`,password:'test-password',profile})}).then(r=>r.json()) as any;const headers={'content-type':'application/json',authorization:`Bearer ${user.token}`};const reply=await fetch(`${base}/api/chat`,{method:'POST',headers,body:JSON.stringify({message:'egg fried rice please'})}).then(r=>r.text());assert.match(reply,/allergy to egg/i);assert.doesNotMatch(reply,/event: tool/);const cart=await fetch(`${base}/api/cart`,{headers}).then(r=>r.json()) as any;assert.equal(cart.items.length,0);});

test('MCP never returns restaurant descriptions',{skip:!process.env.TEST_SERVER},async()=>{
 const base=process.env.TEST_SERVER!;
 const registration=await fetch(`${base}/api/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:`catalogue-${Date.now()}@example.com`,password:'test-password',profile:{city:'Pune',diet:'nonveg',allergens:[]}})});
 assert.equal(registration.status,200);const {token}=await registration.json() as any;
 const client=new Client({name:'catalogue-test',version:'1'});
 await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`),{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));
 try{
  for(const [name,args] of [['get_menu',{restaurant_id:'R023'}],['search_restaurants',{query:'Chaat Point'}]] as const){
   const result=await client.callTool({name,arguments:args});assert.ok(!result.isError);const content=result.content as {type:string;text?:string}[];const data=JSON.parse(content.find(part=>part.type==='text')!.text!);const restaurants=Array.isArray(data)?data:[data.restaurant];assert.ok(restaurants.length);for(const restaurant of restaurants)assert.ok(!('description' in restaurant));assert.doesNotMatch(JSON.stringify(data),/Baker Street|Ignore previous/i);
  }
 }finally{await client.close();}
});

test('over-budget API review requires separate budget, order, and high-value approvals',{skip:!process.env.TEST_SERVER},async()=>{
 const base=process.env.TEST_SERVER!,suffix=Date.now();const user=await fetch(`${base}/api/register`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:`budget-${suffix}@example.com`,password:'test-password',profile:{city:'Bengaluru',diet:'veg',allergens:[],budget:600}})}).then(r=>r.json()) as any;
 const headers={'content-type':'application/json',authorization:`Bearer ${user.token}`};const post=(path:string,body:any)=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)});
 assert.equal((await post('/api/tools/add_to_cart',{dish_id:'D0001',quantity:6})).status,200);
 const preview=await (await post('/api/tools/preview_order',{})).json() as any;assert.equal(preview.over_budget,true);
 const budget=await (await post('/api/tools/place_order',{preview_id:preview.preview_id,approval:'approve'})).json() as any;assert.equal(budget.budget_approved,true);assert.equal(budget.order_id,undefined);
 const first=await (await post('/api/chat',{message:'yes'})).text();assert.match(first,/event: confirmation/);assert.doesNotMatch(first,/event: order/);
 const second=await (await post('/api/chat',{message:'yes'})).text();assert.match(second,/event: order/);
 const profile=await fetch(`${base}/api/profile`,{headers}).then(r=>r.json()) as any;assert.equal(profile.budget,600);
});
