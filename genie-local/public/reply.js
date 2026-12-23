// Parse a deliberately small Markdown subset without interpreting HTML.
export function replyBlocks(text) {
  const lines=text.replace(/\r\n?/g,'\n').split('\n'), blocks=[];
  for(const line of lines){
    const item=line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.+)/);
    if(item){let last=blocks.at(-1);if(!last || last.type!=='list'){last={type:'list',items:[]};blocks.push(last);}last.items.push(item[1]);}
    else if(line.trim()) blocks.push({type:'paragraph',text:line.trim()});
  }
  return blocks;
}
function appendInline(parent,text){
  const parts=text.split(/(\*\*[^*\n]+\*\*)/g);
  for(const part of parts){if(part.startsWith('**')&&part.endsWith('**')&&part.length>4){const strong=document.createElement('strong');strong.textContent=part.slice(2,-2);parent.append(strong);}else parent.append(document.createTextNode(part));}
}
export function renderReply(element,text){
  const fragment=document.createDocumentFragment();
  for(const block of replyBlocks(text)){
    if(block.type==='list'){const list=document.createElement('ul');list.className='reply-list';for(const item of block.items){const li=document.createElement('li');appendInline(li,item);list.append(li);}fragment.append(list);}
    else {const p=document.createElement('p');appendInline(p,block.text);fragment.append(p);}
  }
  element.replaceChildren(fragment);
}
export function speechText(text){
  const hindi=/[\u0900-\u097f]/u.test(text);
  const clean=value=>value.replace(/\*\*/g,'').replace(/`/g,'').replace(/₹\s*([\d,.]+)/g,(_,n)=>hindi?`${n} रुपये`:`${n} rupees`).replace(/⭐\s*([\d.]+)/g,(_,n)=>hindi?`रेटिंग ${n}`:`rated ${n} out of 5`).replace(/[~≈]\s*(?=\d)/g,hindi?'लगभग ':'about ').replace(/\s*[·|]\s*/g,', ').replace(/\s*[—–]\s*/g,', ').replace(/[()]/g,'').trim();
  const ordinal=hindi?['पहला विकल्प','दूसरा विकल्प','तीसरा विकल्प']:['First option','Second option','Third option'];
  return replyBlocks(text).map(block=>block.type==='list'?block.items.map((item,index)=>{
    // Keep the item, restaurant and price; the screen retains ratings and ETAs.
    const concise=item.replace(/\s*[·|]\s*⭐\s*[\d.]+/g,'').replace(/\s*[·|]\s*[~≈]?\s*\d+\s*(?:मिनट|mins?|minutes?)(?=\s|$|[·|])/giu,'');
    const label=ordinal[index] || (hindi?`विकल्प ${index+1}`:`Option ${index+1}`);
    return `${label}, ${clean(concise).replace(/[,;:\s]+$/,'')}${hindi?'।':'.'}`;
  }).join(' '):clean(block.text)).join(' ');
}
