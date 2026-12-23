import type { Service } from './commerce.js';

// All supported cities are in India; use their local time rather than the server's timezone.
export function timeSuggestions(service: Service, uid: string, now = new Date(), limit=6) {
  const localTime = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
  const hour = Number(localTime.split(':')[0]);
  const period = hour >= 5 && hour < 11 ? 'breakfast' : hour >= 11 && hour < 16 ? 'lunch' : hour >= 16 && hour < 19 ? 'evening snack' : hour >= 19 && hour < 22 ? 'dinner' : 'late night';
  const keywords: Record<string,RegExp> = {
    breakfast:/\b(idli|dosa|poha|upma|uttapam|paratha)\b/i,
    lunch:/\b(thali|rice|biryani|curry|meal|dal)\b/i,
    'evening snack':/\b(chaat|samosa|pakora|roll|sandwich|vada)\b/i,
    dinner:/\b(thali|biryani|curry|rice|roti|paneer)\b/i,
    'late night':/\b(thali|biryani|curry|rice|roti|paneer|roll|sandwich)\b/i,
  };
  const options=service.search(uid,{limit:20}).flatMap(restaurant=>restaurant.matching_dishes.map(dish=>({dish_id:dish.id,name:dish.name,restaurant:restaurant.name,restaurant_id:restaurant.id,price:dish.price,eta_minutes:dish.eta_minutes,rating:restaurant.rating,time_match:keywords[period].test(dish.name)})));
  options.sort((a,b)=>Number(b.time_match)-Number(a.time_match)||b.rating-a.rating||a.price-b.price);
  return {period,local_time:localTime,time_zone:'Asia/Kolkata',suggestions:options.slice(0,limit)};
}

const cityCoordinates:Record<string,[number,number]>={bengaluru:[12.9716,77.5946],mumbai:[19.076,72.8777],delhi:[28.6139,77.209],hyderabad:[17.385,78.4867],pune:[18.5204,73.8567],chennai:[13.0827,80.2707]};
export async function weatherSuggestions(service:Service,uid:string,fetcher:typeof fetch=fetch,now=new Date()){
  const base=timeSuggestions(service,uid,now,100), fallback={...base,suggestions:base.suggestions.slice(0,6)}, city=service.profile(uid).city.trim().toLowerCase(),coordinates=cityCoordinates[city];
  if(!coordinates)return {...fallback,weather:null,weather_unavailable:'Weather is unavailable for this city; these suggestions use the time of day.'};
  try{
    const url=new URL('https://api.open-meteo.com/v1/forecast');url.searchParams.set('latitude',String(coordinates[0]));url.searchParams.set('longitude',String(coordinates[1]));url.searchParams.set('current','temperature_2m,weather_code');
    const response=await fetcher(url,{signal:AbortSignal.timeout(4000)});if(!response.ok)throw Error('Weather unavailable');
    const body=await response.json() as {current?:{temperature_2m?:number;weather_code?:number}};const temperature=body.current?.temperature_2m,code=body.current?.weather_code;
    if(typeof temperature!=='number'||!Number.isFinite(temperature)||typeof code!=='number'||!Number.isFinite(code))throw Error('Invalid weather');
    const condition=(code>=51&&code<=67)||(code>=80&&code<=82)||(code>=95&&code<=99)?'rainy':temperature>=30?'hot':temperature<=22?'cool':'mild';
    const keywords=condition==='rainy'||condition==='cool'?/\b(soup|chai|tea|pakora|samosa|curry)\b/i:condition==='hot'?/\b(lassi|juice|salad|curd|ice cream|kulfi)\b/i:undefined;
    const suggestions=base.suggestions.map(item=>({...item,weather_match:!!keywords?.test(item.name)})).sort((a,b)=>Number(b.weather_match)-Number(a.weather_match)).slice(0,6);
    return {...base,suggestions,weather:{temperature_c:temperature,condition,source:'Open-Meteo',location:'city centre'}};
  }catch{return {...fallback,weather:null,weather_unavailable:'Weather is temporarily unavailable; these suggestions use the time of day.'};}
}
