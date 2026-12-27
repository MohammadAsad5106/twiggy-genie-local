import {speechText} from './reply.js';
/** @type {(selector: string) => HTMLElement} */
const $=selector=>/** @type {HTMLElement} */ (document.querySelector(selector));
/**
 * Callbacks the chat script installs on the voice controller.
 * @typedef {object} VoiceHooks
 * @property {() => void} [interrupt]
 * @property {(text: string) => void} [transcript]
 */

/**
 * Voice controller returned by createVoice().
 * @typedef {object} VoiceController
 * @property {() => void} discard
 * @property {() => void} stopPlayback
 * @property {(text: string) => void} push
 * @property {() => void} finishReply
 * @property {() => boolean} isActive
 * @property {(hooks: VoiceHooks) => void} setHooks
 * @property {(text: string) => void} speak
 */

/**
 * @param {string} text
 * @returns {string[]}
 */
export function splitText(text){const parts=text.match(/[\s\S]+?(?:[!?।]+(?=\s|$)|\.(?!\d)(?=\s|$)|$)/gu)||[text];const out=[];for(const part of parts){let rest=part.trim();while(rest.length>1000){let end=rest.lastIndexOf(' ',1000);if(end<1)end=1000;out.push(rest.slice(0,end));rest=rest.slice(end).trim();}if(rest)out.push(rest);}return out;}
/**
 * @param {Uint8Array} input
 * @param {number|null} [previous]
 * @returns {{samples: Float32Array, carry: number|null}}
 */
export function decodeSpeechChunk(input, previous=null) {
 let bytes=input;
 if(bytes.length>=12&&String.fromCharCode(...bytes.slice(0,4))==='RIFF'){
  let offset=12;while(offset+8<=bytes.length){const name=String.fromCharCode(...bytes.slice(offset,offset+4));const view=new DataView(bytes.buffer,bytes.byteOffset+offset+4,4);const length=view.getUint32(0,true);offset+=8;if(name==='data')break;offset+=length+(length%2);}bytes=bytes.slice(offset);previous=null;
 }
 if(previous!==null){const merged=new Uint8Array(bytes.length+1);merged[0]=previous;merged.set(bytes,1);bytes=merged;}
 const carry=bytes.length%2?bytes[bytes.length-1]:null;if(carry!==null)bytes=bytes.slice(0,-1);
 const samples=new Float32Array(bytes.length/2),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);for(let i=0;i<samples.length;i++)samples[i]=view.getInt16(i*2,true)/32768;
 return {samples,carry};
}
/**
 * @param {() => string} getToken
 * @returns {VoiceController}
 */
export function createVoice(getToken){
 const status=$('#voice-status'),partial=$('#voice-partial');
 let active=false,gen=0;
 /** @type {WebSocket|null} */ let ws=null;
 /** @type {MediaStream|null} */ let mic=null;
 /** @type {AudioContext|null} */ let ctx=null;
 /** @type {ScriptProcessorNode|null} */ let processor=null;
 /** @type {WebSocket|null} */ let tts=null;
 let ttsReady=false;
 /** @type {string[]} */ let pending=[];
 let textBuffer='';
 /** @type {Set<AudioBufferSourceNode>} */ let sources=new Set();
 let nextAudio=0;
 /** @type {number|null} */ let carry=null;
 let replyId=0;
 /** @type {VoiceHooks} */ let hooks={};
 /** @type {Record<string, number>} */ let timing={};
 let latestUtterance=-1,lastFinal=-1;
 /** @type {(text: string) => void} */
 const say=text=>{status.textContent=text;};
 /** @param {boolean} on */
 function controls(on){$('#voice-start').hidden=on;$('#voice-stop').hidden=!on;$('#voice-discard').hidden=true;status.classList.toggle('recording',on);}
 function stopPlayback(){replyId++;pending=[];textBuffer='';if(tts){tts.close();tts=null;}ttsReady=false;for(const source of sources){try{source.stop();}catch{}}sources.clear();nextAudio=0;carry=null;$('#voice-silence').hidden=true;}
 function discard(){gen++;active=false;hooks.interrupt?.();stopPlayback();if(ws){ws.close();ws=null;}if(processor){processor.disconnect();processor.onaudioprocess=null;processor=null;}if(mic){mic.getTracks().forEach(t=>t.stop());mic=null;}if(ctx){void ctx.close();ctx=null;}partial.textContent='';controls(false);say('');}
 function report(){if(timing.end&&timing.audio)console.info('Voice latency (ms)',{transcript:timing.transcript-timing.end,first_token:timing.token?timing.token-timing.end:null,first_audio:timing.audio-timing.end});}
 function connectTts(){if(!active||tts)return;const id=replyId, socket=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}/api/voice/tts`);tts=socket;socket.onopen=()=>socket.send(JSON.stringify({token:getToken()}));socket.onmessage=e=>{if(id!==replyId)return;let m;try{m=JSON.parse(e.data);}catch{return;}if(m.event==='ready'){ttsReady=true;for(const text of pending)socket.send(JSON.stringify({event:'text',text}));pending=[];}else if(m.event==='audio'){if(!timing.audio){timing.audio=performance.now();report();}const bytes=Uint8Array.from(atob(m.audio),c=>c.charCodeAt(0));const decoded=decodeSpeechChunk(bytes,carry);carry=decoded.carry;if(decoded.samples.length&&ctx){const buffer=ctx.createBuffer(1,decoded.samples.length,24000);buffer.getChannelData(0).set(decoded.samples);const source=ctx.createBufferSource();source.buffer=buffer;source.connect(ctx.destination);source.onended=()=>{sources.delete(source);if(!sources.size)$('#voice-silence').hidden=true;};sources.add(source);nextAudio=Math.max(ctx.currentTime+0.03,nextAudio);source.start(nextAudio);nextAudio+=buffer.duration;$('#voice-silence').hidden=false;}}else if(m.event==='error')say(m.message||'Speech unavailable.');};socket.onerror=()=>{if(id===replyId)say('Speech connection failed.');};socket.onclose=()=>{if(tts===socket){tts=null;ttsReady=false;}};}
 /** @param {string} text */
 function enqueue(text){for(const part of splitText(speechText(text))){if(!part)continue;connectTts();if(ttsReady&&tts?.readyState===WebSocket.OPEN)tts.send(JSON.stringify({event:'text',text:part}));else pending.push(part);}}
 /** @param {string} text */
 function push(text){if(!active)return;if(!timing.token)timing.token=performance.now();textBuffer+=text;let match;while((match=/[!?।](?=\s|$)|\.(?!\d)(?=\s|$)|\n/.exec(textBuffer))){const end=match.index+1;enqueue(textBuffer.slice(0,end));textBuffer=textBuffer.slice(end);}if(textBuffer.length>700){let end=textBuffer.lastIndexOf(' ',700);if(end<1)end=700;enqueue(textBuffer.slice(0,end));textBuffer=textBuffer.slice(end);}}
 function finishReply(){if(textBuffer.trim())enqueue(textBuffer);textBuffer='';}
 async function start(){discard();latestUtterance=-1;lastFinal=-1;active=true;const id=++gen;controls(true);say('Connecting…');try{if(!navigator.mediaDevices?.getUserMedia)throw Error('Microphone is unavailable.');mic=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true},video:false});if(id!==gen){mic.getTracks().forEach(t=>t.stop());return;}const audioWindow=/** @type {Window & typeof globalThis & {webkitAudioContext?: typeof AudioContext}} */ (window);const Audio=audioWindow.AudioContext||audioWindow.webkitAudioContext;if(!Audio)throw Error('Speech output is unavailable.');ctx=new Audio();await ctx.resume();if(ctx.sampleRate<16000)throw Error('Microphone sample rate is unsupported.');const socket=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}/api/voice/realtime`);ws=socket;const context=ctx,stream=mic;socket.onopen=()=>socket.send(JSON.stringify({token:getToken()}));socket.onmessage=e=>{if(id!==gen)return;let m;try{m=JSON.parse(e.data);}catch{return;}if(m.event==='ready'){const source=context.createMediaStreamSource(stream);processor=context.createScriptProcessor(4096,1,1);let data=new Float32Array(0),pos=0;const ratio=context.sampleRate/16000;processor.onaudioprocess=e=>{if(id!==gen||socket.readyState!==WebSocket.OPEN)return;const input=e.inputBuffer.getChannelData(0),joined=new Float32Array(data.length+input.length);joined.set(data);joined.set(input,data.length);data=joined;const samples=[];while(pos+1<data.length){const i=Math.floor(pos),f=pos-i,v=Math.max(-1,Math.min(1,data[i]*(1-f)+data[i+1]*f));samples.push(v<0?v*32768:v*32767);pos+=ratio;}const used=Math.floor(pos);data=data.slice(used);pos-=used;for(let i=0;i<samples.length;i+=1600){if(socket.bufferedAmount>65536){say('Connection too slow.');discard();return;}const pcm=new DataView(new ArrayBuffer(Math.min(1600,samples.length-i)*2));for(let j=0;j<pcm.byteLength/2;j++)pcm.setInt16(j*2,samples[i+j],true);socket.send(pcm.buffer);}};source.connect(processor);processor.connect(context.destination);say('Listening…');}else if(m.event==='vad.speech_start'){if(Number.isInteger(m.utterance_idx))latestUtterance=Math.max(latestUtterance,m.utterance_idx);stopPlayback();hooks.interrupt?.();say('Listening…');}else if(m.event==='vad.speech_end'){timing={end:performance.now()};say('Processing…');}else if(m.event==='transcript.partial'){partial.textContent=m.text||'';}else if(m.event==='transcript.final'){if(Number.isInteger(m.utterance_idx)){if(m.utterance_idx<latestUtterance||m.utterance_idx<=lastFinal)return;lastFinal=m.utterance_idx;}const text=(m.text||'').trim();partial.textContent='';if(text){timing.transcript=performance.now();hooks.transcript?.(text);}else say('Listening…');}else if(m.event==='warning'){say(m.message||'Voice recognition had a temporary error.');}else if(m.event==='error'){const error=m.message;discard();say(error||'Voice recognition failed.');}};socket.onerror=()=>{if(id===gen){discard();say('Voice connection failed.');}};socket.onclose=()=>{if(id===gen){discard();say('Voice connection closed. Start the call again.');}};}catch(error){if(id===gen){discard();say(error instanceof Error?error.message:'Microphone unavailable.');}}}
 $('#voice-start').onclick=start;$('#voice-stop').onclick=discard;$('#voice-discard').onclick=discard;$('#voice-silence').onclick=stopPlayback;$('#voice-cancel-send').onclick=()=>{};$('#voice-play').onclick=()=>{};$('#voice-enabled').onchange=()=>{};
 return {discard,stopPlayback,push,finishReply,isActive:()=>active,setHooks(value){hooks=value;},speak(text){if(active)enqueue(text);}};
}
