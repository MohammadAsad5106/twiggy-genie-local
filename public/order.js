// Render only the details returned by the successful placement response.
export function orderCard(order){
  const card=document.createElement('div');card.className='order-card';
  const heading=document.createElement('div');heading.className='order-card-heading';
  const title=document.createElement('strong');title.textContent='Order placed';
  const badge=document.createElement('span');badge.className='order-card-badge';badge.textContent='Simulated';heading.append(title,badge);card.append(heading);
  if(order.restaurant_name){const restaurant=document.createElement('p');restaurant.className='order-card-restaurant';restaurant.textContent=order.restaurant_name;card.append(restaurant);}
  if(Array.isArray(order.items)&&order.items.length){const list=document.createElement('ul');list.className='order-card-items';for(const item of order.items){const li=document.createElement('li'),name=document.createElement('span'),price=document.createElement('span');name.textContent=`${item.qty} × ${item.name}`;price.textContent=`₹${item.qty*item.price}`;li.append(name,price);list.append(li);}card.append(list);}
  if(typeof order.total==='number'){const total=document.createElement('div');total.className='order-card-total';const label=document.createElement('strong'),amount=document.createElement('strong');label.textContent='Total';amount.textContent=`₹${order.total}`;total.append(label,amount);card.append(total);}
  if(typeof order.eta_minutes==='number'){const eta=document.createElement('p');eta.className='order-card-eta';eta.textContent=`Estimated delivery: ${order.eta_minutes} min`;card.append(eta);}
  if(order.order_id){const details=document.createElement('details'),summary=document.createElement('summary'),id=document.createElement('p');summary.textContent='Order details';id.textContent=`Order ID: ${order.order_id}`;details.append(summary,id);card.append(details);}
  return card;
}
