import {existsSync,readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
/** Never log or return this value to clients. */
export function nebiusKey(envFile='.env'):string|undefined {
 const fromEnvironment=process.env.NEBIUS_API_KEY?.trim();if(fromEnvironment)return fromEnvironment;
 try{if(existsSync(envFile))return parseEnv(readFileSync(envFile,'utf8')).NEBIUS_API_KEY?.trim()||undefined;}catch{}
 return undefined;
}
