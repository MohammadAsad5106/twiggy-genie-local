import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { installVoice } from '../src/voice.js';
import type { Sarvam } from '../src/sarvam.js';
// Browser module is plain JavaScript.
// @ts-expect-error no TypeScript declaration is needed for this browser module
import { splitText, decodeSpeechChunk, createVoice } from '../public/voice.js';

async function setup(configured=true,autoBegin=true) {
  const app=express(),server=createServer(app), events: Record<string,(value?: any)=>void>={}, speechEvents:Record<string,(value?:any)=>void>={}, calls={connect:0,audio:[] as string[],end:0,speak:0,closed:0,speechText:[] as string[],flush:0,speechClosed:0};
  const upstream={on:(event:string,cb:(value?:any)=>void)=>{events[event]=cb;},waitForOpen:async()=>{if(autoBegin)events.message({event:'session.begin'});},sendRealtimeAudioInput:(value:{audio:string})=>calls.audio.push(value.audio),sendRealtimeEnd:()=>{calls.end++;},close:()=>{calls.closed++;}};
  const speech={on:(event:string,cb:(value?:any)=>void)=>{speechEvents[event]=cb;},convert:(text:string)=>calls.speechText.push(text),flush:()=>calls.flush++,ping:()=>{},close:()=>calls.speechClosed++};
  const provider={connect:async()=>{calls.connect++;return upstream;},connectSpeech:async()=>speech,speak:async()=>{calls.speak++;return new ReadableStream({start(controller){controller.enqueue(new Uint8Array([0x49,0x44,0x33]));controller.close();}});}} as unknown as Sarvam;
  app.use(express.json());app.use('/api',(req,res,next)=>{if(req.headers.authorization!=='Bearer valid'){res.status(401).end();return;}res.locals.user={id:'user'};next();});
  installVoice(app,server,configured?provider:null,token=>{if(token!=='valid')throw Error('invalid');return 'user';},(_host,origin)=>origin==='http://localhost');
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address || typeof address==='string')throw Error('missing address');const base=`http://127.0.0.1:${address.port}`;
  async function connect(token='valid',origin='http://localhost') {const ws=new WebSocket(base.replace('http','ws')+'/api/voice/realtime',{origin});await once(ws,'open');ws.send(JSON.stringify({token}));return ws;}
  async function close(){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  return {base,calls,events,speechEvents,connect,close};
}
async function message(ws:WebSocket){const [data]=await once(ws,'message');return JSON.parse(data.toString());}

test('realtime voice authenticates, forwards PCM and returns partial and final results',async()=>{
  const app=await setup();try{
    const bad=await app.connect('wrong');assert.match((await message(bad)).message,/Authentication/);assert.equal(app.calls.connect,0);
    const ws=await app.connect();assert.equal((await message(ws)).event,'ready');
    let vad=message(ws);app.events.message({event:'vad.speech_end'});assert.equal((await vad).event,'vad.speech_end');
    const warning=message(ws);app.events.message({event:'error',is_fatal:false});assert.equal((await warning).event,'warning');
    ws.send(Buffer.from([1,2,3,4]));await new Promise(resolve=>setTimeout(resolve,10));assert.deepEqual(app.calls.audio,[Buffer.from([1,2,3,4]).toString('base64')]);
    let next=message(ws);app.events.message({event:'transcript.partial',utterance_idx:0,text:'two paneer'});assert.equal((await next).text,'two paneer');
    next=message(ws);app.events.message({event:'transcript.final',utterance_idx:0,text:'two paneer rolls'});assert.equal((await next).text,'two paneer rolls');
    ws.send(JSON.stringify({event:'end'}));await new Promise(resolve=>setTimeout(resolve,10));assert.equal(app.calls.end,1);
    next=message(ws);app.events.message({event:'session.end'});assert.equal((await next).event,'done');
  }finally{await app.close();}
});

test('recognition is not ready until Sarvam confirms session.begin',async()=>{
 const app=await setup(true,false);try{const ws=await app.connect();let received=false;const ready=message(ws).then(value=>{received=true;return value;});await new Promise(resolve=>setTimeout(resolve,20));assert.equal(received,false);app.events.message({event:'session.begin'});assert.equal((await ready).event,'ready');ws.close();}finally{await app.close();}
});

test('streaming speech authenticates, forwards sentences and audio, and closes on interruption',async()=>{
 const app=await setup();try{
  const ws=new WebSocket(app.base.replace('http','ws')+'/api/voice/tts',{origin:'http://localhost'});await once(ws,'open');ws.send(JSON.stringify({token:'valid'}));assert.equal((await message(ws)).event,'ready');
  ws.send(JSON.stringify({event:'text',text:'Hello there.'}));await new Promise(resolve=>setTimeout(resolve,20));assert.deepEqual(app.calls.speechText,['Hello there.']);assert.equal(app.calls.flush,1);
  const next=message(ws);app.speechEvents.message({type:'audio',data:{audio:'AQID',content_type:'audio/wav'}});assert.equal((await next).audio,'AQID');
  const closed=once(ws,'close');ws.close();await closed;await new Promise(resolve=>setTimeout(resolve,10));assert.equal(app.calls.speechClosed,1);
 }finally{await app.close();}
});

test('voice synthesis requires auth, validates text, and streams provider audio',async()=>{
  const app=await setup();try{
    const post=(body:unknown,auth=true)=>fetch(app.base+'/api/voice/speak',{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer valid'}:{})},body:JSON.stringify(body)});
    assert.equal((await post({text:'hello'},false)).status,401);assert.equal((await post({text:' '})).status,400);assert.equal((await post({text:'x'.repeat(1001)})).status,400);assert.equal(app.calls.speak,0);
    const response=await post({text:'hello'});assert.equal(response.status,200);assert.match(response.headers.get('content-type')||'',/audio\/mpeg/);assert.equal(response.headers.get('cache-control'),'no-store');assert.deepEqual([...new Uint8Array(await response.arrayBuffer())],[0x49,0x44,0x33]);assert.equal(app.calls.speak,1);
  }finally{await app.close();}
});

test('realtime connection accepts multiple turns and more than 30 seconds of audio',async()=>{
  const app=await setup();try{
    const ws=await app.connect();assert.equal((await message(ws)).event,'ready');
    for(let i=0;i<121;i++)ws.send(Buffer.alloc(8000));
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(app.calls.audio.length,121);
    const next=message(ws);app.events.message({event:'transcript.final',utterance_idx:1,text:'another turn'});
    assert.equal((await next).text,'another turn');ws.close();
  }finally{await app.close();}
});

test('missing Sarvam credentials leave voice unavailable without connecting',async()=>{
  const app=await setup(false);try{
    const response=await fetch(app.base+'/api/voice/speak',{method:'POST',headers:{authorization:'Bearer valid','content-type':'application/json'},body:JSON.stringify({text:'hello'})});assert.equal(response.status,503);
    const ws=await app.connect();assert.match((await message(ws)).message,/not configured/);assert.equal(app.calls.connect,0);
  }finally{await app.close();}
});

test('a user cannot start a second recording and disconnect releases the provider',async()=>{
  const app=await setup();try{
    const first=await app.connect();assert.equal((await message(first)).event,'ready');
    const second=await app.connect();assert.match((await message(second)).message,/already in progress/);assert.equal(app.calls.connect,1);
    const closed=once(first,'close');first.close();await closed;await new Promise(resolve=>setTimeout(resolve,10));assert.equal(app.calls.closed,1);
    const third=await app.connect();assert.equal((await message(third)).event,'ready');
    const error=message(third);third.send(Buffer.from([1,2,3]));assert.match((await error).message,/invalid audio/);assert.equal(app.calls.audio.length,0);
  }finally{await app.close();}
});

test('speech chunks retain decimal prices and stay within the provider limit',()=>{
  const text=`The total is ₹249.50. ${'Paneer roll. '.repeat(150)}Thank you!`;
  const chunks=splitText(text) as string[];
  assert.ok(chunks.every(chunk=>chunk.length<=1000));
  assert.equal(chunks.join(' '),text.replace(/\s+/g,' ').trim());
});

test('streaming WAV header and fragmented PCM are decoded in order',()=>{
  const header=new Uint8Array(44);header.set(Buffer.from('RIFF'),0);header.set(Buffer.from('WAVEfmt '),8);new DataView(header.buffer).setUint32(16,16,true);header.set(Buffer.from('data'),36);
  const first=decodeSpeechChunk(header);assert.equal(first.samples.length,0);
  const second=decodeSpeechChunk(new Uint8Array([0,64,255]),first.carry);assert.deepEqual([...second.samples],[0.5]);assert.equal(second.carry,255);
  const third=decodeSpeechChunk(new Uint8Array([127]),second.carry);assert.equal(third.samples.length,1);assert.equal(third.samples[0],32767/32768);assert.equal(third.carry,null);
});

test('browser call stays connected across turns and interrupts queued playback',async()=>{
 const saved=new Map<string,PropertyDescriptor|undefined>();for(const key of ['document','navigator','window','location','WebSocket'])saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
 const elements=new Map<string,any>();const element=(key:string)=>{if(!elements.has(key))elements.set(key,{hidden:false,textContent:'',classList:{toggle(){}},addEventListener(){}});return elements.get(key);};
 const sockets:any[]=[],played:any[]=[];let stopped=0,tracksStopped=0;
 class FakeSocket {static OPEN=1;readyState=1;onopen:any;onmessage:any;onclose:any;onerror:any;sent:any[]=[];constructor(public url:string){sockets.push(this);}send(data:any){this.sent.push(data);}close(){this.readyState=3;}message(value:any){this.onmessage?.({data:JSON.stringify(value)});}}
 class FakeAudio {sampleRate=48000;currentTime=0;destination={};async resume(){}async close(){}createMediaStreamSource(){return {connect(){}};}createScriptProcessor(){return {connect(){},disconnect(){},onaudioprocess:null};}createBuffer(_channels:number,n:number,rate:number){const samples=new Float32Array(n);return {duration:n/rate,getChannelData:()=>samples};}createBufferSource(){const source={buffer:null,connect(){},start(){played.push(source);},stop(){stopped++;},onended:null};return source;}}
 Object.defineProperty(globalThis,'document',{configurable:true,value:{querySelector:element}});Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){tracksStopped++;}}]})}}});Object.defineProperty(globalThis,'window',{configurable:true,value:{AudioContext:FakeAudio}});Object.defineProperty(globalThis,'location',{configurable:true,value:{protocol:'http:',host:'localhost'}});Object.defineProperty(globalThis,'WebSocket',{configurable:true,value:FakeSocket});
 try{
  const voice=createVoice(()=> 'valid');const transcripts:string[]=[];let interrupts=0;voice.setHooks({interrupt(){interrupts++;},transcript(text:string){transcripts.push(text);}});
  await element('#voice-start').onclick();const stt=sockets[0];stt.onopen();stt.message({event:'ready'});stt.message({event:'vad.speech_end'});stt.message({event:'transcript.final',text:'Find dosa',utterance_idx:0});assert.deepEqual(transcripts,['Find dosa']);assert.equal(voice.isActive(),true);
  voice.push('Here is a dosa. ');const tts=sockets[1];tts.onopen();tts.message({event:'ready'});assert.ok(tts.sent.some((x:string)=>x.includes('Here is a dosa.')));tts.message({event:'audio',audio:Buffer.from([0,64]).toString('base64')});assert.equal(played.length,1);
  stt.message({event:'vad.speech_start',utterance_idx:1});assert.equal(stopped,1);assert.equal(tts.readyState,3);assert.ok(interrupts>=1);stt.message({event:'transcript.final',text:'Make it two',utterance_idx:1});stt.message({event:'transcript.final',text:'Make it two',utterance_idx:1});stt.message({event:'vad.speech_start',utterance_idx:3});stt.message({event:'transcript.final',text:'stale',utterance_idx:2});assert.deepEqual(transcripts,['Find dosa','Make it two']);assert.equal(sockets.filter(s=>s.url.endsWith('/realtime')).length,1);
  voice.discard();assert.equal(tracksStopped,1);
 }finally{for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete (globalThis as any)[key];}}
});
