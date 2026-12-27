const STAGES = [
  { key: 'PLACED', label: 'Placed' },
  { key: 'ACCEPTED', label: 'Accepted' },
  { key: 'PREPARING', label: 'Preparing' },
  { key: 'OUT_FOR_DELIVERY', label: 'On the way' },
  { key: 'DELIVERED', label: 'Delivered' },
];

/**
 * Order card payload from a placement response or an SSE order_status event.
 * @typedef {object} OrderCardData
 * @property {string} [order_id]
 * @property {string} [status]
 * @property {string} [message]
 * @property {string} [group_code]
 * @property {string} [restaurant_name]
 * @property {boolean} [shared]
 * @property {boolean} [is_group_order]
 * @property {Array<{qty: number, name: string, price: number}>} [items]
 * @property {number} [total]
 * @property {number} [eta_minutes]
 */

/**
 * Status update pushed into an existing card.
 * @typedef {object} OrderCardEvent
 * @property {string} [status]
 * @property {string} [message]
 */

/**
 * @param {Element} card
 * @param {string} [status]
 * @param {string} [message]
 */
function applyTrackerState(card, status, message) {
  const statusEl = card.querySelector('.order-card-status');
  const tracker = card.querySelector('.order-tracker');
  const badge = card.querySelector('.order-card-badge');
  if (statusEl && message) statusEl.textContent = message;
  if (!tracker) return;

  const cancelled = status === 'CANCELLED';
  tracker.classList.toggle('is-cancelled', cancelled);
  const currentIndex = STAGES.findIndex(stage => stage.key === status);
  const steps = tracker.querySelectorAll('.order-step');
  steps.forEach((step, index) => {
    step.classList.toggle('done', !cancelled && currentIndex > index);
    step.classList.toggle('active', !cancelled && currentIndex === index);
  });

  if (badge) {
    if (cancelled) {
      badge.textContent = 'Cancelled';
      badge.className = 'order-card-badge is-cancelled';
    } else if (status === 'DELIVERED') {
      badge.textContent = 'Delivered';
      badge.className = 'order-card-badge is-delivered';
    } else {
      badge.textContent = 'Live';
      badge.className = 'order-card-badge';
    }
  }
}

// Render only the details returned by the successful placement response.
/**
 * @param {OrderCardData} order
 * @returns {HTMLElement}
 */
export function orderCard(order){
  const card=document.createElement('div');card.className='order-card';
  if(order.order_id)card.dataset.orderId=order.order_id;
  const heading=document.createElement('div');heading.className='order-card-heading';
  const title=document.createElement('strong');
  const isShared=Boolean(order.shared||order.is_group_order);
  title.textContent=isShared?(order.group_code?`Group order ${order.group_code}`:'Shared order placed'):'Order placed';
  const badge=document.createElement('span');badge.className='order-card-badge';badge.textContent='Live';heading.append(title,badge);card.append(heading);
  if(order.restaurant_name){const restaurant=document.createElement('p');restaurant.className='order-card-restaurant';restaurant.textContent=order.restaurant_name;card.append(restaurant);}
  const tracker=document.createElement('ol');tracker.className='order-tracker';tracker.setAttribute('aria-label','Order progress');
  for(const stage of STAGES){const step=document.createElement('li');step.className='order-step';step.textContent=stage.label;tracker.append(step);}
  card.append(tracker);
  const statusLine=document.createElement('p');statusLine.className='order-card-status';statusLine.setAttribute('role','status');card.append(statusLine);
  const initialMessage=order.message||(isShared
    ?(order.restaurant_name?`Shared order placed at ${order.restaurant_name}.`:'Shared order placed.')
    :(order.restaurant_name?`Order placed at ${order.restaurant_name}.`:'Order placed.'));
  applyTrackerState(card,order.status||'PLACED',initialMessage);
  if(Array.isArray(order.items)&&order.items.length){const list=document.createElement('ul');list.className='order-card-items';for(const item of order.items){const li=document.createElement('li'),name=document.createElement('span'),price=document.createElement('span');name.textContent=`${item.qty} × ${item.name}`;price.textContent=`₹${item.qty*item.price}`;li.append(name,price);list.append(li);}card.append(list);}
  if(typeof order.total==='number'){const total=document.createElement('div');total.className='order-card-total';const label=document.createElement('strong'),amount=document.createElement('strong');label.textContent='Total';amount.textContent=`₹${order.total}`;total.append(label,amount);card.append(total);}
  if(typeof order.eta_minutes==='number'){const eta=document.createElement('p');eta.className='order-card-eta';eta.textContent=`Estimated delivery: ${order.eta_minutes} min`;card.append(eta);}
  if(order.order_id){const details=document.createElement('details'),summary=document.createElement('summary'),id=document.createElement('p');summary.textContent='Order details';id.textContent=`Order ID: ${order.order_id}`;details.append(summary,id);card.append(details);}
  return card;
}

/**
 * @param {Element} card
 * @param {OrderCardEvent} event
 */
export function updateOrderCard(card, event) {
  applyTrackerState(card, event.status, event.message);
}
