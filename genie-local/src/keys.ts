/** Project credentials are loaded only on the server; never log the values. */
export class KeyPool {
 private entries:{key:string;until:Map<string,number>}[];
 private cursor=0;
 constructor(env:NodeJS.ProcessEnv=process.env) {
  const names=Object.keys(env).filter(n=>/^GEMINI_API_KEY(?:_?\d+)?$/.test(n)).sort((a,b)=>{const num=(name:string)=>Number(name.match(/\d+$/)?.[0]||1);return num(a)-num(b);});
  this.entries=[...new Set(names.map(n=>env[n]?.trim()).filter((value):value is string=>!!value))].map(key=>({key,until:new Map()}));
 }
 get size(){return this.entries.length;}
 next(excluded:Set<string>=new Set(),now=Date.now(),model='default'):string|undefined {for(let i=0;i<this.entries.length;i++){const index=(this.cursor+i)%this.entries.length,entry=this.entries[index];if((entry.until.get(model)||0)<=now&&(entry.until.get('*')||0)<=now&&!excluded.has(entry.key)){this.cursor=(index+1)%this.entries.length;return entry.key;}}return undefined;}
 cool(key:string,ms:number,now=Date.now(),model='default'){const entry=this.entries.find(item=>item.key===key);if(entry)entry.until.set(model,Math.max(entry.until.get(model)||0,now+ms));}
}
let pool:KeyPool|undefined;
export function getKeyPool(){return pool??=new KeyPool();}
export function rateLimitDelay(response:Response,details:any):number {
 const header=response.headers.get('retry-after');
 if(header){const seconds=Number(header);if(Number.isFinite(seconds)&&seconds>=0)return Math.max(1000,seconds*1000);const date=Date.parse(header);if(Number.isFinite(date))return Math.max(1000,date-Date.now());}
 for(const detail of details?.error?.details||[]){const match=String(detail.retryDelay||'').match(/^(\d+(?:\.\d+)?)s$/);if(match)return Math.max(1000,Number(match[1])*1000);}
 const description=JSON.stringify(details?.error||{});
 return /per.day|per_day|daily|billing|spend|payment|credit/i.test(description)?24*60*60*1000:60000;
}
