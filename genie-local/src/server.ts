import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Service } from './commerce.js';
import { definitions,runTool } from './tools.js';
import {clearSession,sessionFor,rememberOrder} from './session.js';
import { Conversation } from './conversation.js';
import { DEFAULT_MODEL } from './agent.js';
import { llmConfig } from './nebius-config.js';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createSarvam } from './sarvam.js';
import { installVoice } from './voice.js';
import { GroupOrders } from './group.js';
import { groupService } from './group-service.js';
if (existsSync('.env')) process.loadEnvFile('.env');
const app=express(),s=new Service(), conversations=new Conversation(), active=new Set<string>();
const server=createServer(app);
const groups=new GroupOrders(s);
const activeGroups=new Set<string>();
app.use((req,res,next)=>{const host=(req.headers.host||'').split(':')[0]; if(!['localhost','127.0.0.1','[::1]'].includes(host)){res.status(403).send('Local host required');return;} const origin=req.headers.origin; if(origin){try{const u=new URL(origin); if(!['localhost','127.0.0.1','[::1]'].includes(u.hostname)||u.port!==String(process.env.PORT||3000)) {res.status(403).send('Invalid origin');return;}}catch{res.status(403).send('Invalid origin');return;}} next();});
app.use(express.json({limit:'100kb'})); app.use(express.static('public'));
app.get('/api/health',(_req,res)=>{
 const {key,model,base,custom}=llmConfig();
 res.json({ok:true,provider:custom?'openai-compatible':'nebius',model:model||(custom?null:DEFAULT_MODEL),model_configured:!!key&&(!custom||!!(model&&base))});
});
const wrap=(fn:(req:express.Request,res:express.Response)=>unknown)=>async(req:express.Request,res:express.Response)=>{try{await fn(req,res);}catch(e){if(!res.headersSent)res.status(400).json({error:e instanceof Error?e.message:String(e)});}};
app.post('/api/register',wrap((req,res)=>{res.json(s.register(String(req.body.email||''),String(req.body.password||''),req.body.profile));}));
app.post('/api/login',wrap((req,res)=>{const result=s.login(String(req.body.email||''),String(req.body.password||''));clearSession(s.user(result.token).id);res.json(result);}));
function auth(req:express.Request,res:express.Response,next:express.NextFunction){try{const match=/^Bearer (.+)$/.exec(req.headers.authorization||''); if(!match) throw Error(); res.locals.user=s.user(match[1]); next();}catch{res.status(401).json({error:'Authentication required'});}}
app.use('/api',auth);
app.post('/api/group/create',wrap((_req,res)=>{const uid=res.locals.user.id;if(groups.membership(uid))throw Error('Leave your current group before creating a group.');if(active.has(uid)||activeGroups.has(uid))throw Error('Wait for Genie to finish.');res.json(groups.create(uid));}));
app.post('/api/group/revoke',wrap((_req,res)=>{const uid=res.locals.user.id;if(active.has(uid)||activeGroups.has(uid))throw Error('Wait for Genie to finish.');res.json(groups.revoke(uid));}));
app.post('/api/group/join',wrap((req,res)=>{const uid=res.locals.user.id,old=groups.activeOwner(uid),owner=groups.owner(req.body.token);if(active.has(uid)||(old&&activeGroups.has(old))||activeGroups.has(owner))throw Error('Wait for Genie to finish.');const result=groups.join(req.body.token,uid,req.body.switch_host===true);if(result.role==='participant')clearSession(uid);res.json(result);}));
app.post('/api/group/leave',wrap((_req,res)=>{const uid=res.locals.user.id,owner=groups.activeOwner(uid);if(active.has(uid)||(owner&&activeGroups.has(owner)))throw Error('Wait for Genie to finish.');groups.leave(uid);clearSession(uid);res.json({ok:true});}));
app.post('/api/group/view',wrap((req,res)=>res.json(groups.view(req.body.token))));
app.post('/api/group/search',wrap((req,res)=>res.json(groups.search(req.body.token,res.locals.user.id,String(req.body.query||'').slice(0,100)))));
app.post('/api/group/add',wrap((req,res)=>{const owner=groups.owner(req.body.token);if(active.has(owner)||activeGroups.has(owner)){res.status(409).json({error:'Someone is using Genie for this group. Please try again shortly.'});return;}const cart=groups.add(req.body.token,res.locals.user.id,req.body.dish_id,req.body.quantity);clearSession(owner);res.json({cart});}));
installVoice(app,server,process.env.SARVAM_API_KEY?.trim()?createSarvam(process.env.SARVAM_API_KEY.trim()):null,token=>s.user(token).id,(host,origin)=>{try{const url=new URL(origin||'');return ['localhost','127.0.0.1','[::1]'].includes(url.hostname)&&url.port===String(process.env.PORT||3000)&&host===url.host;}catch{return false;}});
app.post('/api/chat/reset',(req,res)=>{
  const uid=res.locals.user.id;
  if(active.has(uid)){res.status(409).json({error:'Wait for Genie to finish before starting a new chat.'});return;}
  const pending=sessionFor(uid).pending;
  if(pending) s.db.prepare('UPDATE previews SET used=1 WHERE user_id=? AND id=?').run(uid,pending.preview.preview_id);
  clearSession(uid);
  res.json({ok:true});
});
app.use(['/api/chat','/api/tools','/api/reject-preview'],(req,res,next)=>{
  const uid=res.locals.user.id;
  const owner=groups.activeOwner(uid);
  if(active.has(uid)||(owner&&activeGroups.has(owner))){res.status(409).json({error:'A response is already in progress for this order'});return;}
  sessionFor(uid,req.get('X-Chat-Id') || '');
  next();
});
app.get('/api/profile',wrap((_req,res)=>res.json(res.locals.user.profile)));
app.put('/api/profile',wrap((req,res)=>{const uid=res.locals.user.id,owner=groups.activeOwner(uid);if(owner&&activeGroups.has(owner))throw Error('Wait for Genie to finish.');const result=s.setProfile(uid,req.body);conversations.clear(uid);res.json(result);}));
app.get('/api/cart',wrap((_req,res)=>{const uid=res.locals.user.id,member=groups.membership(uid),owner=groups.activeOwner(uid);res.json({...groupService(s,groups,uid).cart(uid),shared_role:member?'participant':owner?'host':null,group_code:member?.code||(owner?groups.groupCode(owner):null)});}));
app.post('/api/reject-preview',wrap((req,res)=>{const uid=res.locals.user.id;const result=groupService(s,groups,uid).reject(uid,String(req.body.preview_id||''));clearSession(uid);res.json(result);}));
app.post('/api/tools/:name',wrap(async(req,res)=>{const uid=res.locals.user.id,name=String(req.params.name);const result:any=await runTool(groupService(s,groups,uid),uid,name,req.body);if(name==='preview_order')conversations.notePreview(uid,result);if(name==='add_to_cart')conversations.clear(uid);if(name==='cancel_order')clearSession(uid);if(name==='place_order'){conversations.noteButtonResult(uid,String(req.body.preview_id),result);if(result.order_id)groups.revoke(uid);}res.json(result);}));
app.post('/api/chat',auth,async(req,res)=>{const uid=res.locals.user.id; if(active.has(uid)){res.status(409).json({error:'A response is already in progress'});return;} if(typeof req.body.message!=='string'||!req.body.message.trim()||req.body.message.length>4000){res.status(400).json({error:'Invalid message'});return;} const groupOwner=groups.activeOwner(uid);if(groupOwner&&activeGroups.has(groupOwner)){res.status(409).json({error:'A response is already in progress for this order'});return;} active.add(uid);if(groupOwner)activeGroups.add(groupOwner); res.setHeader('Content-Type','text/event-stream'); res.setHeader('Cache-Control','no-cache'); const emit=(type:string,value:any)=>{if(type==='order')groups.revoke(uid);return res.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);}; const abort=new AbortController();res.on('close',()=>{if(!res.writableFinished)abort.abort();});try{await conversations.turn(groupService(s,groups,uid),uid,req.body.message,emit,abort.signal);}catch(e){if(!abort.signal.aborted)emit('error',e instanceof Error?e.message:String(e));}finally{if(!abort.signal.aborted){emit('done',{});res.end();}active.delete(uid);if(groupOwner)activeGroups.delete(groupOwner);}});
app.post('/mcp',auth,async(req,res)=>{const server=new McpServer({name:'twiggy-genie',version:'1.0.0'}); const uid=res.locals.user.id; for(const [name,d] of Object.entries(definitions)){server.registerTool(name,{description:d.description,inputSchema:d.schema},async(args:any)=>{try{const owner=groups.activeOwner(uid);if(owner&&activeGroups.has(owner))throw Error('A response is already in progress for this order');const result=await runTool(groupService(s,groups,uid),uid,name,args);if(name==='cancel_order')clearSession(uid);if(name==='place_order' && result && typeof result==='object' && 'order_id' in result){rememberOrder(uid,String(result.order_id));groups.revoke(uid);}return {content:[{type:'text' as const,text:JSON.stringify(result)}]};}catch(e){return {isError:true,content:[{type:'text' as const,text:e instanceof Error?e.message:String(e)}]};}});} const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined}); res.on('close',()=>{void transport.close();void server.close();}); try{await server.connect(transport);await transport.handleRequest(req,res,req.body);}catch{if(!res.headersSent)res.status(500).json({error:'MCP error'});}});
app.all('/mcp',auth,(_req,res)=>res.status(405).end());
server.listen(Number(process.env.PORT||3000),'127.0.0.1',()=>console.log(`Twiggy Genie: http://127.0.0.1:${process.env.PORT||3000}`));
