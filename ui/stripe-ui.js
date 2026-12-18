// effortless-stripe: the payment UI. Plain custom elements, no build, no framework.
//
//   <script type="module" src="/api/stripe/ui/stripe-ui.js"></script>
//
//   <stripe-pay row="r1"></stripe-pay>              pay what that row of payTable owes now (the server reads the amount)
//   <stripe-pay price="gold-monthly"></stripe-pay>  buy a catalog price; quantity="2" for more than one
//       label="Pay the fee"   the button's words      hosted   go to Stripe's page instead of the form in a panel
//       no-hint               without the line under the button naming the test card (test mode only)
//       amount="15"           the price, so a one-click purchase says what it will charge (stripe-catalog sets it)
//   <stripe-catalog></stripe-catalog>              what is for sale (the rulebook's products and prices), each with its button
//   <stripe-return></stripe-return>                on the success page: says "paid" at once (the server asks Stripe)
//   <stripe-portal></stripe-portal>                a subscriber's Stripe page: change card, cancel, invoices
//   <stripe-card></stripe-card>                    the signed-in person's saved card: see it, change it, forget it
//   <stripe-owner></stripe-owner>                  the owner page (served at /api/stripe/setup)
//
// A stage published before it has its keys ("Not set up yet" on its Secrets card) has payments off: every element
// then says "Payments are not set up yet." in grey (<stripe-portal> shows nothing), with no error and no live button.
// A payment fires `stripe-paid` on document with { row, price, amount, paymentId }, so the app can reload its rows.
// The card is typed into Stripe's own frame (Stripe.js, from js.stripe.com) and never touches the app.
// Colours: --stripe-accent, --stripe-bg, --stripe-fg, --stripe-muted, --stripe-line on any ancestor.
const API = '/api/stripe';
const call = async (method, path, body) => {
  const r = await fetch(`${API}${path}`, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  let data = {}; try { data = await r.json(); } catch { /* empty */ }
  if (!r.ok) throw Object.assign(new Error(data.message || data.error || `${r.status}`), { status: r.status, code: data.code || data.error, data });
  return data;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (amount, currency) => {
  if (amount == null || amount === '') return '';
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: String(currency || 'usd').toUpperCase() }).format(Number(amount)); }
  catch { return `${Number(amount).toFixed(2)} ${String(currency || '').toUpperCase()}`; }
};
const when = (t) => {
  if (!t) return '';
  const d = typeof t === 'number' ? new Date(t * 1000) : new Date(t);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const every = (n, interval, count) => (interval ? `${money(n.amount, n.currency)} / ${count > 1 ? `${count} ${interval}s` : interval}` : money(n.amount, n.currency));

// One status for the page, read again after a payment or a card is forgotten.
let statusP = null;
// Payments off on this stage (published without its keys): the status says waiting, and so does any route's 503.
const NOT_SET_UP = 'Payments are not set up yet.';
const notSetUp = (e) => e?.code === 'payments_not_set_up';
const status = (fresh = false) => {
  if (!statusP || fresh) statusP = call('GET', '/status').catch((e) => (notSetUp(e) ? { waiting: true, configured: false } : { error: e.message }));
  return statusP;
};
const paid = (detail) => { status(true); document.dispatchEvent(new CustomEvent('stripe-paid', { detail })); };

const BASE_CSS = `
:host { --a: var(--stripe-accent, #635bff); --bg: var(--stripe-bg, #fff); --fg: var(--stripe-fg, #1d1d1f); --mu: var(--stripe-muted, #6b6b70); --ln: var(--stripe-line, #e3e3e6);
  font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); }
@media (prefers-color-scheme: dark) { :host { --bg: var(--stripe-bg, #17171a); --fg: var(--stripe-fg, #f2f2f4); --mu: var(--stripe-muted, #a0a0a8); --ln: var(--stripe-line, #2e2e33); } }
* { box-sizing: border-box; }
button { font: inherit; border-radius: 8px; border: 1px solid var(--ln); background: var(--bg); color: var(--fg); padding: 8px 14px; cursor: pointer; }
button.primary { background: var(--a); border-color: var(--a); color: #fff; font-weight: 600; }
button.link { border: 0; background: none; padding: 0; color: var(--mu); text-decoration: underline; }
button:disabled { opacity: .55; cursor: default; }
input, select { font: inherit; padding: 7px 10px; border: 1px solid var(--ln); border-radius: 8px; background: var(--bg); color: var(--fg); }
a { color: var(--a); }
.muted { color: var(--mu); } .err { color: #c0392b; } .ok { color: #1e8e3e; } .warn { color: #b26a00; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
`;

// ------------------------------------------------------------------------------- the payment form in a panel
// Stripe's frame lives in the page's own DOM (not a shadow root), in a panel over the page. Closing it before paying
// is cancelling: nothing changed.
let stripeJsP = null;
const loadStripeJs = (src) => {
  if (window.Stripe) return Promise.resolve(window.Stripe);
  stripeJsP ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true;
    s.onload = () => (window.Stripe ? resolve(window.Stripe) : reject(new Error('Stripe.js did not load.')));
    s.onerror = () => { stripeJsP = null; reject(new Error('Stripe.js could not be loaded. Is the page offline?')); };
    document.head.appendChild(s);
  });
  return stripeJsP;
};

function checkoutPanel({ title, publishableKey, clientSecret, stripeJs }) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-modal', 'true'); wrap.setAttribute('aria-label', title);
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:4vh 12px';
    wrap.innerHTML = `<div style="background:#fff;color:#1d1d1f;border-radius:12px;width:100%;max-width:560px;padding:14px 14px 18px;font:15px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><strong>${esc(title)}</strong>
      <button type="button" data-close style="font:inherit;border:0;background:none;color:#6b6b70;text-decoration:underline;cursor:pointer">Close</button></div>
      <p data-msg style="color:#6b6b70;margin:8px 0">Loading the secure payment form…</p><div data-mount></div></div>`;
    document.body.appendChild(wrap);
    let checkout = null; let done = false;
    const finish = (result) => {
      if (done) return; done = true;
      try { checkout?.destroy(); } catch { /* gone */ }
      window.removeEventListener('keydown', onKey); wrap.remove(); resolve(result);
    };
    const onKey = (e) => { if (e.key === 'Escape') finish({ closed: true }); };
    window.addEventListener('keydown', onKey);
    wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.hasAttribute?.('data-close')) finish({ closed: true }); });
    (async () => {
      try {
        const Stripe = await loadStripeJs(stripeJs);
        const stripe = Stripe(publishableKey);
        checkout = await stripe.createEmbeddedCheckoutPage({ fetchClientSecret: async () => clientSecret, onComplete: () => finish({ complete: true }) });
        if (done) { checkout.destroy(); return; }
        wrap.querySelector('[data-msg]').remove();
        checkout.mount(wrap.querySelector('[data-mount]'));
      } catch (e) {
        const m = wrap.querySelector('[data-msg]');
        if (m) { m.style.color = '#c0392b'; m.textContent = e?.message || 'The payment form could not load.'; }
      }
    })();
  });
}

// -------------------------------------------------------------------------------------------- <stripe-pay>
class StripePay extends HTMLElement {
  static get observedAttributes() { return ['row', 'price', 'quantity', 'label']; }
  constructor() { super(); this.attachShadow({ mode: 'open' }); this.state = { busy: false }; }
  connectedCallback() {
    this.onPaid = () => this.load();
    document.addEventListener('stripe-paid', this.onPaid);
    this.load();
  }
  disconnectedCallback() { document.removeEventListener('stripe-paid', this.onPaid); }
  attributeChangedCallback() { if (this.isConnected && this.state.status) this.render(); }
  async load() {
    const row = this.getAttribute('row');
    // The status first: a stage with payments off is not asked what a row owes.
    const s = await status();
    const due = row && !s.waiting ? await call('GET', `/row/${encodeURIComponent(row)}`).catch((e) => ({ error: e.message, code: e.code })) : null;
    this.state.status = s; this.state.due = due; this.render();
  }
  set(patch) { Object.assign(this.state, patch); this.render(); }
  what() { const row = this.getAttribute('row'); const price = this.getAttribute('price'); return row ? { row } : price ? { price, quantity: Number(this.getAttribute('quantity') || 1) } : null; }

  async pay() {
    const s = this.state.status; const what = this.what();
    this.set({ busy: true, error: null, note: null });
    try {
      const embedded = !this.hasAttribute('hosted') && !!s.publishableKey;
      const r = await call('POST', '/checkout', { ...what, embedded });
      if (r.url) { window.location.assign(r.url); return; }
      const out = await checkoutPanel({ title: this.getAttribute('label') || 'Pay', publishableKey: r.publishableKey || s.publishableKey, clientSecret: r.clientSecret, stripeJs: s.stripeJs });
      if (!out.complete) { this.set({ busy: false }); return; }
      await this.confirm(r.sessionId, what);
    } catch (e) { if (notSetUp(e)) { this.state.status = { waiting: true }; this.set({ busy: false }); return; } this.set({ busy: false, error: e.message }); }
  }
  async confirm(sessionId, what) {
    this.set({ busy: true, note: 'Checking with Stripe…' });
    const c = await call('POST', '/confirm', { sessionId });
    if (c.paid) { this.set({ busy: false, note: null, done: `Paid${c.amount != null ? ` ${money(c.amount, this.state.status.currency)}` : ''}. Thank you.`, paymentId: c.paymentId, sessionId }); paid({ ...what, amount: c.amount, paymentId: c.paymentId }); }
    else this.set({ busy: false, note: 'Stripe is still confirming the payment; this page updates when it does.' });
  }
  async paySaved() {
    const what = this.what();
    this.set({ busy: true, error: null, note: null });
    try {
      // A purchase has nothing "due" to make a double click one charge: this purchase's own id does (see buySaved).
      const r = await call('POST', '/pay-saved', what.price ? { ...what, attempt: this.state.attempt } : what);
      this.state.confirming = false; this.state.armed = false; this.state.attempt = null;
      this.set({ busy: false, done: `Paid ${money(r.amount, this.state.status.currency)} with your saved card. Thank you.`, paymentId: r.paymentId });
      paid({ ...what, amount: r.amount, paymentId: r.paymentId });
    } catch (e) {
      // The bank wants the buyer (3-D Secure) or the card was refused: the payment page this once.
      this.set({ busy: false, error: e.message, savedFailed: e.code === 'needs_checkout' });
    }
  }
  async forget() {
    this.set({ busy: true, error: null });
    try { await call('POST', '/remove-card'); this.state.status = await status(true); this.set({ busy: false, note: 'The saved card is forgotten, here and at Stripe.' }); }
    catch (e) { this.set({ busy: false, error: e.message }); }
  }

  render() {
    const st = this.state; const s = st.status || {}; const what = this.what();
    const label = `${this.getAttribute('label') || 'Pay'}${st.due?.due > 0 ? ` ${money(st.due.due, st.due.currency || s.currency)}` : ''}`;
    let body;
    if (!st.status) body = '<span class="muted">…</span>';
    else if (s.error) body = `<span class="err">${esc(s.error)}</span>`;
    else if (!what) body = '<span class="err">stripe-pay needs row="…" or price="…".</span>';
    else if (s.waiting || notSetUp(st.due)) body = `<button class="primary" disabled>${esc(this.getAttribute('label') || 'Pay')}</button> <span class="muted" part="not-set-up">${NOT_SET_UP}</span>`;
    else if (!s.configured) body = `<button class="primary" disabled>${esc(label)}</button> <span class="muted">Card payments are not connected yet.</span>`;
    else if (!s.signedIn && !s.guestCheckout) body = '<span class="muted">Sign in to pay.</span>';
    else if (st.due?.code === 'sign_in_required') body = '<span class="muted">Sign in to pay.</span>';
    else if (st.due?.error) body = `<span class="err">${esc(st.due.error)}</span>`;
    else if (st.due && !(st.due.due > 0) && !st.done) body = '<span class="ok">Nothing to pay.</span>';
    else if (st.done) body = `<span class="ok">${esc(st.done)}</span>${st.paymentId ? ` <a href="${API}/receipt/${encodeURIComponent(st.paymentId)}${st.sessionId && !s.signedIn ? `?session=${encodeURIComponent(st.sessionId)}` : ''}" target="_blank" rel="noopener">Receipt</a>` : ''}`;
    else if (what.row && s.card && !st.savedFailed) {
      body = `<button class="primary" data-act="saved" ${st.busy ? 'disabled' : ''}>${esc(label)} with ${esc(s.card)}</button>
        <button data-act="pay" ${st.busy ? 'disabled' : ''}>Another card</button>
        <button class="link" data-act="forget" ${st.busy ? 'disabled' : ''}>Forget this card</button>`;
    } else if (what.price && !this.hasAttribute('recurring') && s.card && !st.savedFailed) {
      // A purchase with the saved card asks once more, and a double click cannot answer it (2026-12-11: the Confirm
      // button sat where Buy was, so a double click bought). Cancel takes Buy's place; Pay is beside it, says the
      // amount, and is held back for a moment after it appears.
      const amount = this.getAttribute('amount');
      const sum = amount != null && amount !== '' ? money(Number(amount) * Number(what.quantity || 1), s.currency) : null;
      body = st.confirming
        ? `<button data-act="cancel" ${st.busy ? 'disabled' : ''}>Cancel</button>
           <button class="primary" data-act="saved" ${st.busy || !st.armed ? 'disabled' : ''}>Pay${sum ? ` ${esc(sum)}` : ''} with ${esc(s.card)}</button>`
        : `<button class="primary" data-act="ask" ${st.busy ? 'disabled' : ''}>${esc(label)} with ${esc(s.card)}</button>
           <button data-act="pay" ${st.busy ? 'disabled' : ''}>Another card</button>`;
    } else body = `<button class="primary" data-act="pay" ${st.busy ? 'disabled' : ''}>${esc(label)}</button>`;
    this.shadowRoot.innerHTML = `<style>${BASE_CSS}</style><div class="row" part="wrap">${body}</div>
      ${s.mode === 'test' && s.configured && !this.hasAttribute('no-hint') && !st.done && !(st.due && !(st.due.due > 0)) ? '<div class="muted" part="test" style="font-size:12px;margin-top:4px">Test mode: card 4242 4242 4242 4242, any future date, any CVC.</div>' : ''}
      ${st.note ? `<div class="muted" style="margin-top:4px">${esc(st.note)}</div>` : ''}
      ${st.error ? `<div class="err" role="alert" style="margin-top:4px">${esc(st.error)}</div>` : ''}`;
    this.shadowRoot.querySelector('[data-act="pay"]')?.addEventListener('click', () => this.pay());
    this.shadowRoot.querySelector('[data-act="saved"]')?.addEventListener('click', () => this.paySaved());
    this.shadowRoot.querySelector('[data-act="forget"]')?.addEventListener('click', () => this.forget());
    this.shadowRoot.querySelector('[data-act="ask"]')?.addEventListener('click', () => {
      const attempt = newAttempt();
      this.set({ confirming: true, armed: false, attempt, error: null });
      setTimeout(() => { if (this.state.attempt === attempt) this.set({ armed: true }); }, ARM_MS);
    });
    this.shadowRoot.querySelector('[data-act="cancel"]')?.addEventListener('click', () => this.set({ confirming: false, armed: false, attempt: null }));
  }
}

const ARM_MS = 1000; // how long Pay stays held back after it appears: longer than any double click
const newAttempt = () => (crypto.randomUUID ? crypto.randomUUID() : `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`);

// -------------------------------------------------------------------------------------------- <stripe-card>
// The signed-in person's saved card, for an account page: which card, Change card (Stripe's form saves a new one and
// charges nothing) and Forget this card. Nothing shows for a guest or an app that keeps no cards.
class StripeCard extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }); this.state = { busy: false }; }
  connectedCallback() { this.onPaid = () => this.load(true); document.addEventListener('stripe-paid', this.onPaid); this.load(); }
  disconnectedCallback() { document.removeEventListener('stripe-paid', this.onPaid); }
  async load(fresh = false) { this.state.status = await status(fresh); this.render(); }
  set(patch) { Object.assign(this.state, patch); this.render(); }
  async change() {
    const s = this.state.status;
    this.set({ busy: true, error: null, note: null });
    try {
      const embedded = !!s.publishableKey;
      const r = await call('POST', '/card', { embedded });
      if (r.url) { window.location.assign(r.url); return; }
      const out = await checkoutPanel({ title: 'Your card', publishableKey: r.publishableKey || s.publishableKey, clientSecret: r.clientSecret, stripeJs: s.stripeJs });
      if (!out.complete) { this.set({ busy: false }); return; }
      const c = await call('POST', '/card-saved', { sessionId: r.sessionId });
      this.state.status = await status(true);
      this.set({ busy: false, note: c.saved ? `Saved. Payments now use ${c.card}.` : 'Stripe is still saving the card; this page shows it when it is done.' });
    } catch (e) { this.set({ busy: false, error: e.message }); }
  }
  async forget() {
    this.set({ busy: true, error: null, note: null });
    try { await call('POST', '/remove-card'); this.state.status = await status(true); this.set({ busy: false, note: 'The saved card is forgotten, here and at Stripe.' }); }
    catch (e) { this.set({ busy: false, error: e.message }); }
  }
  render() {
    const st = this.state; const s = st.status || {};
    let body;
    if (!st.status) body = '<span class="muted">…</span>';
    else if (s.error) body = `<span class="err">${esc(s.error)}</span>`;
    else if (s.waiting) body = `<span class="muted" part="not-set-up">${NOT_SET_UP}</span>`;
    else if (!s.savedCards) body = '';
    else if (!s.signedIn) body = '<span class="muted">Sign in to see your card.</span>';
    else if (!s.configured) body = '<span class="muted">Card payments are not connected yet.</span>';
    else if (s.card) {
      body = `<span part="card">${esc(s.card)}</span>
        <button data-act="change" ${st.busy ? 'disabled' : ''}>Change card</button>
        <button class="link" data-act="forget" ${st.busy ? 'disabled' : ''}>Forget this card</button>`;
    } else body = `<span class="muted" part="card">No card saved.</span> <button data-act="change" ${st.busy ? 'disabled' : ''}>Add a card</button>`;
    this.shadowRoot.innerHTML = `<style>${BASE_CSS}</style><div class="row" part="wrap">${body}</div>
      ${st.note ? `<div class="muted" style="margin-top:4px">${esc(st.note)}</div>` : ''}
      ${st.error ? `<div class="err" role="alert" style="margin-top:4px">${esc(st.error)}</div>` : ''}`;
    this.shadowRoot.querySelector('[data-act="change"]')?.addEventListener('click', () => this.change());
    this.shadowRoot.querySelector('[data-act="forget"]')?.addEventListener('click', () => this.forget());
  }
}

// ---------------------------------------------------------------------------------------- <stripe-catalog>
class StripeCatalog extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }); }
  async connectedCallback() {
    this.shadowRoot.innerHTML = `<style>${BASE_CSS}</style><span class="muted">…</span>`;
    const calm = () => { this.shadowRoot.innerHTML = `<style>${BASE_CSS}</style><span class="muted" part="not-set-up">${NOT_SET_UP}</span>`; };
    if ((await status()).waiting) return calm();
    let c;
    try { c = await call('GET', '/catalog'); } catch (e) {
      if (notSetUp(e)) return calm();
      this.shadowRoot.innerHTML = `<style>${BASE_CSS}</style><span class="err">${esc(e.message)}</span>`; return;
    }
    const hosted = this.hasAttribute('hosted') ? ' hosted' : '';
    this.shadowRoot.innerHTML = `<style>${BASE_CSS}
      .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); }
      .card { border: 1px solid var(--ln); border-radius: 12px; padding: 14px; } h3 { margin: 0 0 4px; font-size: 17px; } .price { margin-top: 10px; }</style>
      ${c.products.length ? `<div class="grid">${c.products.map((p) => `<div class="card" part="product"><h3>${esc(p.title)}</h3>${p.description ? `<div class="muted">${esc(p.description)}</div>` : ''}
        ${p.prices.map((x) => `<div class="price"><div>${x.title ? `${esc(x.title)}: ` : ''}<strong>${esc(every(x, x.interval, x.intervalCount))}</strong></div>
          <stripe-pay price="${esc(x.id)}" amount="${esc(x.amount)}" label="${x.interval ? 'Subscribe' : 'Buy'}"${x.interval ? ' recurring' : ''} no-hint${hosted}></stripe-pay></div>`).join('')}</div>`).join('')}</div>`
        : '<span class="muted">Nothing is for sale yet.</span>'}
      ${c.products.length && (await status()).mode === 'test' ? '<div class="muted" style="font-size:12px;margin-top:8px">Test mode: card 4242 4242 4242 4242, any future date, any CVC.</div>' : ''}`;
  }
}

// ----------------------------------------------------------------------------------------- <stripe-return>
// Stripe's page sends the buyer back with ?stripe_session=cs_...: the server asks Stripe and records it, so "paid"
// shows at once whatever the event feeds are doing.
class StripeReturn extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }); }
  async connectedCallback() {
    const url = new URL(window.location.href);
    const id = url.searchParams.get('stripe_session');
    if (!id) return;
    url.searchParams.delete('stripe_session');
    window.history.replaceState(null, '', url);
    const show = (cls, html) => { this.shadowRoot.innerHTML = `<style>${BASE_CSS}</style><div class="${cls}" role="status" part="message">${html}</div>`; };
    show('muted', 'Checking your payment with Stripe…');
    try {
      const [c, s] = await Promise.all([call('POST', '/confirm', { sessionId: id }), status()]);
      if (c.paid) {
        show('ok', `Paid${c.amount != null ? ` ${esc(money(c.amount, s.currency))}` : ''}. Thank you.${c.paymentId ? ` <a href="${API}/receipt/${encodeURIComponent(c.paymentId)}${s.signedIn ? '' : `?session=${encodeURIComponent(id)}`}" target="_blank" rel="noopener">Receipt</a>` : ''}`);
        paid({ row: c.row, amount: c.amount, paymentId: c.paymentId });
      } else show('muted', 'Stripe is still confirming your payment (a bank transfer can take a few days). You will see it here when it is done.');
    } catch (e) { if (notSetUp(e)) show('muted', NOT_SET_UP); else show('err', esc(e.message)); }
  }
}

// ----------------------------------------------------------------------------------------- <stripe-portal>
class StripePortal extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }); }
  async connectedCallback() {
    const s = await status();
    if (!s.signedIn || !s.configured) { this.shadowRoot.innerHTML = ''; return; }
    const label = this.getAttribute('label') || 'Manage subscription and cards';
    this.shadowRoot.innerHTML = `<style>${BASE_CSS}</style><button part="button">${esc(label)}</button><span class="err" role="alert"></span>`;
    const b = this.shadowRoot.querySelector('button');
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { window.location.assign((await call('POST', '/portal')).url); }
      catch (e) { b.disabled = false; this.shadowRoot.querySelector('.err').textContent = ` ${e.message}`; }
    });
  }
}

// ------------------------------------------------------------------------------------------ <stripe-owner>
class StripeOwner extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }); this.state = { loading: true }; }
  connectedCallback() {
    // Behind the sign-in seed's gate: read again once someone signs in (its `ml-session` event).
    this.onSession = (e) => { if (e.detail?.signedIn) this.load(); };
    document.addEventListener('ml-session', this.onSession);
    this.load();
  }
  disconnectedCallback() { document.removeEventListener('ml-session', this.onSession); }
  async load(fresh = false) {
    const s = await status();
    if (s.waiting) { this.state = { waiting: s.says || NOT_SET_UP }; this.render(); return; }
    try { this.state = { data: await call('GET', `/owner${fresh ? '?fresh=1' : ''}`) }; }
    catch (e) { this.state = notSetUp(e) ? { waiting: e.message } : { error: e.message, status: e.status }; }
    this.render();
  }
  async sync() {
    this.state.busy = 'sync'; this.render();
    try { this.state.data.sync = await call('POST', '/sync'); } catch (e) { this.state.flash = { err: true, says: e.message }; }
    this.state.busy = null; this.render();
  }
  async refund(form) {
    const f = new FormData(form);
    this.state.busy = 'refund'; this.render();
    let flash;
    try {
      const r = await call('POST', '/refund', { paymentId: form.dataset.payment, amount: f.get('amount') || undefined, reason: f.get('reason') || '', attempt: form.dataset.attempt });
      flash = { says: `Refunded ${money(r.amount, form.dataset.currency)}${r.status === 'succeeded' ? '' : ` (${r.status})`}. It reaches the buyer's card in 5 to 10 days.` };
      await this.load();
    } catch (e) { flash = { err: true, says: e.message }; }
    Object.assign(this.state, { busy: null, refunding: flash.err ? this.state.refunding : null, flash });
    this.render();
  }

  render() {
    const st = this.state;
    const css = `<style>${BASE_CSS}
      :host { display: block; max-width: 1100px; margin: 0 auto; padding: 20px 16px 60px; }
      h1 { font-size: 24px; margin: 0 0 2px; } h2 { font-size: 17px; margin: 28px 0 8px; }
      section { border-top: 1px solid var(--ln); }
      table { border-collapse: collapse; width: 100%; font-size: 14px; } th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--ln); vertical-align: top; }
      th { color: var(--mu); font-weight: 500; } td.n, th.n { text-align: right; white-space: nowrap; }
      .pill { display: inline-block; padding: 1px 8px; border-radius: 99px; font-size: 12px; border: 1px solid var(--ln); }
      .pill.test { background: #fff4d6; color: #7a5200; border-color: #f0d68a; } .pill.live { background: #e3f5e8; color: #1e6b34; border-color: #a7dbb5; }
      ul { margin: 4px 0; padding-left: 20px; } li { margin: 2px 0; } .flash { padding: 8px 12px; border-radius: 8px; background: rgba(99,91,255,.08); margin: 12px 0; }
      .scroll { overflow-x: auto; } form.refund { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; } form.refund input { width: 110px; }
    </style>`;
    if (st.waiting) {
      this.shadowRoot.innerHTML = `${css}<h1>Payments</h1><p class="muted">${esc(st.waiting)} The stage was published without them: put the two Stripe keys in the stage's Secrets and publish again.</p>`; return;
    }
    if (st.error) {
      const why = st.status === 401 ? 'Sign in as the app\'s owner to see this page.' : st.status === 403 ? 'Only the app\'s owner can see this page.' : st.error;
      this.shadowRoot.innerHTML = `${css}<h1>Payments</h1><p class="err">${esc(why)}</p>`; return;
    }
    if (!st.data) { this.shadowRoot.innerHTML = `${css}<p class="muted">Loading…</p>`; return; }
    const d = st.data; const ck = d.check || {}; const col = d.columns || {};
    const cur = d.settings?.currency;
    const list = (items, cls = '') => (items?.length ? `<ul>${items.map((x) => `<li class="${cls}">${esc(x)}</li>`).join('')}</ul>` : '');
    const ready = !d.problems?.length && ck.ready !== false;
    const pays = d.payments || [];
    const paymentRows = pays.map((p) => {
      const id = p[col.payment]; const left = Number(p.refundable_amount ?? (Number(p.amount) - Number(p.amount_refunded || 0)));
      const open = st.refunding === id;
      return `<tr><td>${esc(when(p.paid_at))}</td><td>${esc(p.description || p.name || '')}${col.row && p[col.row] ? `<div class="muted">${esc(d.columns.rowTable || '')} ${esc(p[col.row])}</div>` : ''}</td>
        <td>${esc(p.buyer_email || '')}</td><td class="n">${esc(money(p.amount, p.currency))}${Number(p.amount_refunded) ? `<div class="muted">${esc(money(p.amount_refunded, p.currency))} refunded</div>` : ''}</td>
        <td class="n"><a href="${API}/receipt/${encodeURIComponent(id)}" target="_blank" rel="noopener">Receipt</a>
          ${p.stripe_payment_intent_id ? ` · <a href="${esc(d.dashboard)}payments/${encodeURIComponent(p.stripe_payment_intent_id)}" target="_blank" rel="noopener">Stripe</a>` : ''}
          ${left > 0 && p.stripe_payment_intent_id ? (open ? '' : ` · <button class="link" data-refund="${esc(id)}">Refund</button>`) : ''}
          ${open ? `<form class="refund" data-payment="${esc(id)}" data-currency="${esc(p.currency)}" data-attempt="${esc(st.attempt)}">
              <input name="amount" inputmode="decimal" placeholder="${esc(String(left))}" aria-label="Amount to refund (blank: all that is left)">
              <input name="reason" placeholder="Reason (optional)" aria-label="Reason">
              <button class="primary" ${st.busy === 'refund' ? 'disabled' : ''}>Refund</button><button type="button" data-cancel>Cancel</button></form>` : ''}</td></tr>`;
    }).join('');
    const subs = d.subscriptions;
    this.shadowRoot.innerHTML = `${css}
      <h1>Payments <span class="pill ${d.mode === 'live' ? 'live' : 'test'}">${d.mode === 'live' ? 'Live' : 'Test mode'}</span></h1>
      <div class="muted">Stage ${esc(d.stage)}${ck.account ? ` · Stripe account ${esc(ck.account.name || ck.account.id)} (${esc(ck.account.country || '')}, ${esc(String(ck.account.currency || '').toUpperCase())})` : ''} · <a href="${esc(d.dashboard)}" target="_blank" rel="noopener">Open Stripe</a></div>
      ${st.flash ? `<div class="flash ${st.flash.err ? 'err' : ''}" role="status">${esc(st.flash.says)}</div>` : ''}

      <section><h2>${ready ? '<span class="ok">Ready to take payments</span>' : '<span class="err">Not ready yet</span>'}</h2>
        ${list([...(d.problems || []), ...(ck.refusals || []).filter((r) => !(d.problems || []).includes(r))], 'err')}
        ${list(ck.warnings, 'warn')}
        <div>Secret key <code>${esc(d.keys?.secret || 'none')}</code>${d.keys?.restricted ? ' (restricted)' : ''} · publishable key <code>${esc(d.keys?.publishable ? `${d.keys.publishable.slice(0, 12)}…` : 'none')}</code>
          <span class="muted">(in this stage's Secrets; never in a chat or a file)</span></div>
        ${ck.paymentMethods ? `<div>Payment methods on: ${esc(ck.paymentMethods.join(', '))}</div>` : ''}
        ${ck.tax ? `<div>Stripe Tax: ${esc(ck.tax.status || 'unknown')}${ck.tax.registrations?.length ? `, registered in ${esc(ck.tax.registrations.join(', '))}` : ''}${d.settings?.collectTax ? '' : ' (not collected: collectTax is off)'}</div>` : ''}
        <button data-act="recheck">Check again</button></section>

      ${ck.fees ? `<section><h2>What Stripe charges</h2><ul>${ck.fees.lines.map((l) => `<li>${esc(l.says)} <a href="${esc(l.source)}" target="_blank" rel="noopener">source</a></li>`).join('')}</ul><div class="muted">${esc(ck.fees.note)}</div></section>` : ''}

      ${d.disputes?.length ? `<section><h2 class="err">Disputes</h2><div class="muted">Answer each in Stripe before its date, or the money goes back to the buyer's bank.</div><div class="scroll"><table>
        <tr><th>Opened</th><th>Payment</th><th>Reason</th><th>Status</th><th>Answer by</th><th class="n">Amount</th></tr>
        ${d.disputes.map((x) => `<tr><td>${esc(when(x.created))}</td><td>${esc(x.paymentId)}</td><td>${esc(String(x.reason || '').replace(/_/g, ' '))}</td><td>${esc(String(x.status).replace(/_/g, ' '))}</td><td>${esc(when(x.dueBy))}</td>
          <td class="n">${esc(money(x.amount, x.currency))} · <a href="${esc(x.link)}" target="_blank" rel="noopener">Open in Stripe</a></td></tr>`).join('')}</table></div></section>` : ''}

      <section><h2>Payments</h2>${pays.length ? `<div class="scroll"><table><tr><th>Paid</th><th>For</th><th>Buyer</th><th class="n">Amount</th><th class="n"></th></tr>${paymentRows}</table></div>` : '<div class="muted">No payments yet.</div>'}</section>

      ${d.refunds?.length ? `<section><h2>Refunds</h2><div class="scroll"><table><tr><th>When</th><th>Payment</th><th>Reason</th><th>Status</th><th class="n">Amount</th></tr>
        ${d.refunds.map((r) => `<tr><td>${esc(when(r.refunded_at))}</td><td>${esc(r[col.paymentLink] || '')}</td><td>${esc(r.reason || '')}</td><td>${esc(r.status || '')}</td><td class="n">${esc(money(r.amount, r.currency))}</td></tr>`).join('')}</table></div></section>` : ''}

      ${subs ? `<section><h2>Subscriptions</h2>${subs.length ? `<div class="scroll"><table><tr><th>Buyer</th><th>Plan</th><th>Status</th><th>Renews</th><th>Started</th></tr>
        ${subs.map((x) => `<tr><td>${esc(x.buyer_email || x[col.buyer] || '')}</td><td>${esc(x[col.price] || '')}${Number(x.quantity) > 1 ? ` × ${esc(x.quantity)}` : ''}</td><td>${esc(x.status)}${x.cancel_at_period_end ? ' (ends at period end)' : ''}</td>
          <td>${esc(when(x.current_period_end))}</td><td>${esc(when(x.started_at))}</td></tr>`).join('')}</table></div>` : '<div class="muted">No subscriptions yet.</div>'}</section>` : ''}

      ${d.customers?.length ? `<section><h2>Customers</h2><div class="scroll"><table><tr><th>Email</th><th class="n">Payments</th><th class="n">Paid</th><th>Last paid</th><th></th></tr>
        ${d.customers.map((c) => `<tr><td>${esc(c.email || '')}</td><td class="n">${esc(c.payments)}</td><td class="n">${esc(money(c.paid, cur))}</td><td>${esc(when(c.last_paid))}</td>
          <td class="n"><a href="${esc(d.dashboard)}customers/${encodeURIComponent(c.customer)}" target="_blank" rel="noopener">Stripe</a></td></tr>`).join('')}</table></div></section>` : ''}

      ${d.settings?.catalog ? `<section><h2>Catalog</h2>
        ${d.sync ? `<div class="muted">Last sync ${esc(when(d.sync.at))}: ${esc(d.sync.products)} product${d.sync.products === 1 ? '' : 's'}, ${esc(d.sync.prices)} price${d.sync.prices === 1 ? '' : 's'}.</div>${list(d.sync.lines?.map((l) => l.says), d.sync.ok ? '' : 'err')}` : '<div class="muted">Not synced yet.</div>'}
        <div class="muted">Products and prices are changed in the rulebook, never in Stripe: a change made in Stripe is set back at the next sync.</div>
        <button data-act="sync" ${st.busy === 'sync' ? 'disabled' : ''}>Sync now</button></section>` : ''}

      <section><h2>Events from Stripe</h2>
        <div>Doorbell: ${d.doorbell ? `registered at <code>${esc(d.doorbell.url)}</code>` : `<span class="muted">${d.stage === 'dev' ? 'not used in Dev; the feed reads Stripe instead' : 'not registered yet (it registers on the first request at the stage\'s address)'}</span>`}</div>
        <div>Feed: ${d.feed ? (d.feed.error ? `<span class="err">${esc(d.feed.error)}</span>` : `last read ${esc(when(d.feed.at))}, ${esc(d.feed.events)} new, ${esc(d.feed.handled ?? 0)} handled${d.feed.failed ? `, <span class="err">${esc(d.feed.failed)} failed</span>` : ''}`) : '<span class="muted">not read yet</span>'}</div>
        ${d.events?.length ? `<details><summary>The last ${d.events.length} events</summary><div class="scroll"><table><tr><th>Handled</th><th>Type</th><th>Outcome</th><th>Event</th></tr>
          ${d.events.map((e) => `<tr><td>${esc(when(e.handled_at))}</td><td>${esc(e.type)}</td><td>${esc(e.outcome || '')}</td><td><a href="${esc(d.dashboard)}events/${encodeURIComponent(e.event_id)}" target="_blank" rel="noopener"><code>${esc(e.event_id)}</code></a></td></tr>`).join('')}</table></div></details>` : ''}
      </section>`;
    const $ = (sel) => this.shadowRoot.querySelector(sel);
    $('[data-act="recheck"]')?.addEventListener('click', () => this.load(true));
    $('[data-act="sync"]')?.addEventListener('click', () => this.sync());
    this.shadowRoot.querySelectorAll('[data-refund]').forEach((b) => b.addEventListener('click', () => {
      this.state.refunding = b.dataset.refund; this.state.attempt = crypto.randomUUID(); this.state.flash = null; this.render();
    }));
    $('form.refund')?.addEventListener('submit', (e) => { e.preventDefault(); this.refund(e.target); });
    $('form.refund [data-cancel]')?.addEventListener('click', () => { this.state.refunding = null; this.render(); });
  }
}

const define = (name, cls) => { if (!customElements.get(name)) customElements.define(name, cls); };
define('stripe-pay', StripePay);
define('stripe-catalog', StripeCatalog);
define('stripe-return', StripeReturn);
define('stripe-portal', StripePortal);
define('stripe-card', StripeCard);
define('stripe-owner', StripeOwner);
