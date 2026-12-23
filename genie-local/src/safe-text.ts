/** Narrow wording guard. Dataset labels cannot prove a dish is allergen-free. */
export function qualifyAllergenClaims(text:string):string {
 return text
  .replace(/\b(?:allergen|allergy)[\s-]*free\b/gi,'allergen labels are not a safety guarantee')
  .replace(/\bno\s+allergens?\b(?!\s+(?:are\s+)?listed\b)/gi,'no allergens listed in the dataset')
  .replace(/\b(gluten|dairy|soy|egg|peanut|tree[ -]?nut|shellfish)[\s-]*free\b/gi,(_match,name)=>`no ${name} listed in the dataset`)
  .replace(/\bfree\s+(?:from|of)\s+(gluten|dairy|soy|egg|peanut|tree[ -]?nut|shellfish)\b/gi,(_match,name)=>`no ${name} listed in the dataset`)
  .replace(/\b(?:contains?|contain)\s+no\s+(gluten|dairy|soy|egg|peanut|tree[ -]?nut|shellfish)\b/gi,(_match,name)=>`has no ${name} listed in the dataset`)
  .replace(/\bno\s+(gluten|dairy|soy|egg|peanut|tree[ -]?nut|shellfish)\b(?!\s+(?:(?:is|are)\s+)?listed\b)/gi,(_match,name)=>`no ${name} listed in the dataset`)
  .replace(/\bsearch\s+without\s+(?:the\s+)?(?:vegetarian|vegan|jain|dietary|allergy|allergen)\s+(?:filter|restriction|constraint)\b/gi,'explore another suitable dish')
  .replace(/\bsearch\s+with\s+fewer\s+constraints\b/gi,'try another dish or adjust a price or delivery-time limit');
}
/** Buffer a short tail so claims split across stream chunks are still qualified. */
export class AllergenTextStream {
 private pending='';
 constructor(private emit:(text:string)=>void){}
 push(text:string){this.pending+=text;if(this.pending.length<=128)return;this.pending=qualifyAllergenClaims(this.pending);const limit=this.pending.length-80;const cut=this.pending.lastIndexOf(' ',limit);if(cut<0)return;const safe=this.pending.slice(0,cut);this.pending=this.pending.slice(cut);if(safe)this.emit(safe);}
 flush(){if(this.pending)this.emit(qualifyAllergenClaims(this.pending));this.pending='';}
}
