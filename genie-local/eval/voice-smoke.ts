// Opt-in live provider check. Input is raw 16 kHz mono signed 16-bit little-endian PCM.
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createSarvam } from '../src/sarvam.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const key=process.env.SARVAM_API_KEY, path=process.argv[2];
if (!key || !path) throw Error('Set SARVAM_API_KEY and provide a raw 16 kHz mono PCM file path.');
const audio=await readFile(path);
if (!audio.length || audio.length%2 || audio.length>960000) throw Error('PCM must contain at most 30 seconds of 16-bit mono audio.');
const provider=createSarvam(key), controller=new AbortController(), timeout=setTimeout(()=>controller.abort(),60000);
try {
  const started=performance.now(), socket=await provider.connect(controller.signal);
  const done=new Promise<void>((resolve,reject)=>{
    socket.on('message',event=>{if(event.event==='transcript.final')console.log(`Final transcript received after ${Math.round(performance.now()-started)} ms (${event.text.length} characters).`);else if(event.event==='session.end')resolve();else if(event.event==='error'&&event.is_fatal)reject(Error(`Sarvam realtime error: ${event.code}`));});
    socket.on('error',()=>reject(Error('Realtime connection failed')));
    socket.on('close',()=>reject(Error('Realtime connection closed')));
  });
  await socket.waitForOpen();
  for(let offset=0;offset<audio.length;offset+=3200){socket.sendRealtimeAudioInput({event:'audio_input',audio:audio.subarray(offset,offset+3200).toString('base64')});await delay(100,undefined,{signal:controller.signal});}
  socket.sendRealtimeEnd({event:'end'});await done;socket.close();
  const speechStart=performance.now(), response=await provider.speak('दो पनीर रोल, two paneer rolls.',controller.signal);
  if(!response)throw Error('No synthesis audio returned');
  const chunks:Uint8Array[]=[];for await(const chunk of response)chunks.push(chunk);
  const bytes=Buffer.concat(chunks);const mp3=bytes.subarray(0,3).toString()==='ID3'||(bytes[0]===0xff&&(bytes[1]&0xe0)===0xe0);
  if(!mp3)throw Error('Synthesis response did not begin with an MP3 signature');
  console.log(`MP3 verified: ${bytes.length} bytes in ${Math.round(performance.now()-speechStart)} ms.`);
} finally {clearTimeout(timeout);controller.abort();}
