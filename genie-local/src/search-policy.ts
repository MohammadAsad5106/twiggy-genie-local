// Only rewrite whole category phrases. "Sweet House" is a real restaurant.
export function searchTerm(text:string) {
  const term=text.trim().replace(/\s+/g,' ');
  const core=term.replace(/^(?:something|some|any)\s+/i,'')
    .replace(/\s+(?:dishes?|dish|foods?|items?|options?|cuisine)$/i,'');
  if (/^(?:desserts?|desser|deserts?|sweets?|sweet treats?|mithai|meetha|mitha|मिठाई|मीठा)$/iu.test(core)) return 'Desserts';
  if (/^(?:south indian|north indian|chinese|street food|healthy|seafood|biryani)$/i.test(core)) return core;
  return term;
}

// Apply flexible budgets to chat only. Direct API filters remain literal.
export function budgetFallback(message:string, args:Record<string,unknown>) {
  const {min_price, max_price, ...rest}=args;
  if (typeof min_price!=='number'||typeof max_price!=='number'||min_price<=0||min_price>max_price) return;
  if (/\b(?:strict(?:ly)?|only|minimum|min|at least|no less than|nothing (?:below|under)|not (?:below|under)|no cheaper|or more|above|se kam nahi)\b|से कम नहीं/i.test(message)) return;
  return {...rest,max_price};
}
