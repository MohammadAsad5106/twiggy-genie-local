import type { Express } from 'express';
import type { Server } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WebSocket, WebSocketServer } from 'ws';
import type { Sarvam } from './sarvam.js';

export const SPEECH_LIMIT = 1000;
// Bound individual frames while allowing the same connection to carry multiple turns.
const MAX_AUDIO_FRAME = 8192;

export function installVoice(app: Express, server: Server, provider: Sarvam | null, userForToken: (token: string) => string, allowedOrigin: (host: string, origin?: string) => boolean) {
  const recording = new Set<string>(), speaking = new Set<string>();
  app.post('/api/voice/speak', async (req, res) => {
    const text = req.body?.text;
    if (typeof text !== 'string' || !text.trim() || text.length > SPEECH_LIMIT) { res.status(400).json({error:'Speech text must be between 1 and 1000 characters'}); return; }
    if (!provider) { res.status(503).json({error:'Voice is unavailable: Sarvam is not configured'}); return; }
    const uid = res.locals.user.id as string;
    if (speaking.has(uid)) { res.status(429).json({error:'Speech playback is already in progress'}); return; }
    speaking.add(uid);
    const controller = new AbortController(); let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 30000);
    const onClose = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close', onClose);
    try {
      const stream = await provider.speak(text, controller.signal);
      if (!stream) throw new Error('Empty speech stream');
      res.setHeader('Content-Type', 'audio/mpeg'); res.setHeader('Cache-Control', 'no-store');
      await pipeline(Readable.fromWeb(stream as import('node:stream/web').ReadableStream), res, {signal:controller.signal});
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        const status = (error as {statusCode?: number})?.statusCode;
        res.status(timedOut ? 504 : status === 429 ? 429 : 502).json({error:timedOut ? 'Speech request timed out' : status === 429 ? 'Speech provider rate limit reached' : 'Speech is temporarily unavailable'});
      } else if (!res.destroyed) res.destroy();
    } finally { clearTimeout(timer); res.off('close', onClose); speaking.delete(uid); }
  });

  const wss = new WebSocketServer({ noServer:true, maxPayload: 8192 });
  server.on('upgrade', (req, socket, head) => {
    if (!['/api/voice/realtime','/api/voice/tts'].includes(req.url || '') || !allowedOrigin(req.headers.host || '', req.headers.origin)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    if (req.url === '/api/voice/tts') {
      let uid='', ready=false, closed=false;
      let keepAlive:ReturnType<typeof setInterval>|undefined;
      let upstream:Awaited<ReturnType<Sarvam['connectSpeech']>>|undefined;
      const send=(value:object)=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(value));};
      const finish=()=>{if(closed)return;closed=true;clearTimeout(authTimer);clearInterval(keepAlive);upstream?.close();if(uid)speaking.delete(uid);};
      const fail=(message:string)=>{send({event:'error',message});ws.close();finish();};
      const authTimer=setTimeout(()=>fail('Authentication required'),5000);
      ws.on('close',finish);ws.on('error',finish);
      ws.on('message',async(data,binary)=>{
        if(binary){fail('Invalid speech message');return;}
        let msg:any;try{msg=JSON.parse(data.toString());}catch{fail('Invalid speech message');return;}
        if(!uid){try{uid=typeof msg.token==='string'?userForToken(msg.token):'';}catch{uid='';}if(!uid){fail('Authentication required');return;}clearTimeout(authTimer);
          if(!provider){fail('Voice is unavailable: Sarvam is not configured');return;}
          if(speaking.has(uid)){uid='';fail('Speech playback is already in progress');return;}speaking.add(uid);
          try{const socket=await provider.connectSpeech();if(closed){socket.close();return;}upstream=socket;
            socket.on('message',message=>{if(message.type==='audio')send({event:'audio',audio:message.data.audio});else if(message.type==='event')send({event:'flushed'});else if(message.type==='error')fail('Speech synthesis is unavailable');});
            socket.on('error',()=>fail('Speech synthesis is unavailable'));socket.on('close',()=>{if(!closed)fail('Speech connection closed');});keepAlive=setInterval(()=>{try{socket.ping();}catch{fail('Speech connection closed');}},30000);keepAlive.unref();ready=true;send({event:'ready'});
          }catch{if(!closed)fail('Speech synthesis is unavailable');}return;
        }
        if(!ready||!upstream){fail('Speech session is not ready');return;}
        if(msg.event==='text'&&typeof msg.text==='string'&&msg.text.trim()&&msg.text.length<=SPEECH_LIMIT){upstream.convert(msg.text);upstream.flush();}
        else if(msg.event==='ping')upstream.ping();
        else fail('Invalid speech message');
      });return;
    }
    let uid = '', ended = false, ready = false, closed = false, opened = false, begun = false;
    let beginTimer:ReturnType<typeof setTimeout>|undefined;
    let upstream: Awaited<ReturnType<Sarvam['connect']>> | undefined;
    const controller = new AbortController();
    const send = (event: object) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event)); };
    const finish = () => { if (closed) return; closed = true; clearTimeout(authTimer); clearTimeout(beginTimer); controller.abort(); upstream?.close(); if (uid) recording.delete(uid); };
    const fail = (message: string) => { send({event:'error', message}); ws.close(); finish(); };
    const authTimer = setTimeout(() => fail('Authentication required'), 5000);
    ws.on('close', () => { clearTimeout(authTimer); finish(); });
    ws.on('error', () => finish());
    ws.on('message', async (data, binary) => {
      if (!uid) {
        if (binary) { fail('Authentication required'); return; }
        let token: unknown; try { token = JSON.parse(data.toString()).token; } catch { fail('Authentication required'); return; }
        try { uid = typeof token === 'string' ? userForToken(token) : ''; } catch { uid = ''; }
        if (!uid) { fail('Authentication required'); return; }
        clearTimeout(authTimer);
        if (!provider) { fail('Voice is unavailable: Sarvam is not configured'); return; }
        if (recording.has(uid)) { uid = ''; fail('A recording is already in progress'); return; }
        recording.add(uid);
        try {
          const socket = await provider.connect(controller.signal);
          if (closed) { socket.close(); return; }
          upstream = socket;
          const markReady=()=>{if(!closed&&!ready&&opened&&begun){ready=true;clearTimeout(beginTimer);send({event:'ready'});}};
          beginTimer=setTimeout(()=>fail('Voice recognition session did not start'),10000);
          socket.on('message', message => {
            if (message.event === 'session.begin') {begun=true;markReady();}
            else if (message.event === 'transcript.partial' || message.event === 'transcript.final') send({event:message.event, text:message.text, utterance_idx:message.utterance_idx});
            else if (message.event === 'vad.speech_start' || message.event === 'vad.speech_end') send({event:message.event,utterance_idx:message.utterance_idx});
            else if (message.event === 'session.end') { send({event:'done'}); ws.close(); finish(); }
            else if (message.event === 'error') { if (message.is_fatal) fail(message.status_code === 429 ? 'Voice provider rate limit reached' : 'Voice recognition is unavailable'); else send({event:'warning', message:'Voice recognition encountered a temporary error'}); }
          });
          socket.on('error', () => fail('Voice recognition is unavailable'));
          socket.on('close', () => { if (!closed) fail('Voice recognition connection closed'); });
          await socket.waitForOpen();
          opened=true;markReady();
        } catch { if (!closed) fail('Voice recognition is unavailable'); }
        return;
      }
      if (!ready || ended || !upstream) { fail('Voice session is not ready'); return; }
      if (binary) {
        const chunk = Buffer.from(data as Buffer);
        if (!chunk.length || chunk.length % 2 || chunk.length > MAX_AUDIO_FRAME) { fail('Recording contains invalid audio'); return; }
        try { upstream.sendRealtimeAudioInput({event:'audio_input', audio:chunk.toString('base64')}); } catch { fail('Voice recognition is unavailable'); }
      } else {
        let event: string; try { event = JSON.parse(data.toString()).event; } catch { fail('Invalid voice message'); return; }
        if (event !== 'end') { fail('Invalid voice message'); return; }
        ended = true;
        try { upstream.sendRealtimeEnd({event:'end'}); } catch { fail('Voice recognition is unavailable'); }
      }
    });
  });
}
