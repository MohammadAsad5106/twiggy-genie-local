export const IDLE_MS = 15 * 60 * 1000;

type Preview = {
  preview_id:string;
  items:{qty:number; name:string; price:number}[];
  total:number;
  eta_minutes:number;
  expires:number;
  second_confirmation_required:boolean;
  budget?:number|null;
  over_budget?:boolean;
};

type Session = {
  page:string;
  messages:any[];
  pending?:{preview:Preview; second:boolean; budgetApproved?:boolean};
  lastOrderId?:string;
  expires:number;
  timer?:NodeJS.Timeout;
};

// A user has one active ordering conversation. A new browser page gets a new
// identity so an empty chat cannot silently continue a previous page.
const sessions = new Map<string, Session>();

export function clearSession(uid:string) {
  const session = sessions.get(uid);
  clearTimeout(session?.timer);
  sessions.delete(uid);
}

// Drop prior chat and pending approval, but retain a reference to the order
// placed in this page until the session expires or a new chat starts.
export function rememberOrder(uid:string,orderId:string) {
  const page=sessionFor(uid).page;
  clearSession(uid);
  sessionFor(uid,page).lastOrderId=orderId;
}

export function sessionFor(uid:string, page?:string):Session {
  let session = sessions.get(uid);
  const now = Date.now();
  if (!session || session.expires <= now || (page !== undefined && session.page !== page)) {
    clearSession(uid);
    session = {page:page ?? session?.page ?? '', messages:[], expires:0};
    sessions.set(uid,session);
  }
  clearTimeout(session.timer);
  session.expires = now + IDLE_MS;
  session.timer = setTimeout(() => clearSession(uid),IDLE_MS).unref();
  return session;
}

