import {existsSync,readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
/** Never log or return this value to clients. */
export function nebiusKey(envFile='.env'):string|undefined {
 const fromEnvironment=process.env.NEBIUS_API_KEY?.trim();if(fromEnvironment)return fromEnvironment;
 try{if(existsSync(envFile))return parseEnv(readFileSync(envFile,'utf8')).NEBIUS_API_KEY?.trim()||undefined;}catch{}
 return undefined;
}

/** Keep the key and endpoint together. Never send a key to a fallback provider. */
export function llmConfig() {
 const key=process.env.LLM_API_KEY?.trim();
 const model=process.env.LLM_MODEL?.trim();
 const base=process.env.LLM_BASE_URL?.trim();
 if(key||model||base) return {key,model,base,custom:true};
 return {key:nebiusKey(),model:process.env.NEBIUS_MODEL,base:process.env.NEBIUS_BASE_URL,custom:false};
}
