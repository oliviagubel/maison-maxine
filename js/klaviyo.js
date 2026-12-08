/* ═══════════════════════════════════════════════════════════════════════════
   MAISON MAXINE — KLAVIYO
   Loaded next to js/tracking.js on every public page.

   1. Klaviyo's onsite script (viewed products, started checkouts), unless
      this browser said "do not sell or share" (the same switch tracking.js
      reads).
   2. window.mmKlaviyo.subscribe(email, source): someone said "yes, email
      me". Adds them to the Email List with where it happened (homepage,
      checkout, giveaway). Klaviyo asks that this call come from the browser,
      so the checkout and giveaway pages make it once their server says yes.
   3. window.mmKlaviyo.soldOut(...): the "tell me when it's back ♡" box that
      stands in for a buy button when a product is out of stock.

   Pages call in through a queue, so order of loading never matters:
     (window.mmKQ = window.mmKQ || []).push(function (K) { K.track(...) });

   Only the PUBLIC site id lives here (it is meant to be public). Every call
   has a time limit and swallows its own errors: if Klaviyo is down or slow,
   nothing else on the page notices.
   ═══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';
  if (window.mmKlaviyo) return;

  var COMPANY_ID = 'XP7c9h';
  var LIST_ID    = 'UX6eb4';                 // Email List
  var REVISION   = '2026-10-15';
  var WAIT_MS    = 6000;
  var FEED       = 'https://vinoshipper.com/api/v3/feeds/vs/5982/products';
  var EMAIL      = /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i;

  /* a vinoshipper product id → klaviyo's id for it. the vinoshipper
     integration files each product as an item with one variant, both
     keyed by the vinoshipper product id. */
  function variantId(vsId) { return '$custom:::$default:::' + vsId; }

  function optedOut() {
    try { return localStorage.getItem('mmDoNotSell') === '1'; } catch (e) { return false; }
  }

  /* ═══ 1. ONSITE SCRIPT ═══
     the stub queues calls until klaviyo.js arrives, so track() works at once */
  var k = window.klaviyo = window.klaviyo || [];
  if (!optedOut()) {
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://static.klaviyo.com/onsite/js/' + COMPANY_ID + '/klaviyo.js';
    (document.head || document.documentElement).appendChild(s);
  }
  function track(name, props) { if (!optedOut()) { try { k.push(['track', name, props || {}]); } catch (e) {} } }
  function identify(email) { if (!optedOut()) { try { k.push(['identify', { email: email }]); } catch (e) {} } }

  /* ═══ 2. CLIENT API ═══ */
  function post(path, data) {
    var ctl = window.AbortController ? new AbortController() : null;
    var t = ctl && setTimeout(function () { ctl.abort(); }, WAIT_MS);
    return fetch('https://a.klaviyo.com/client/' + path + '?company_id=' + COMPANY_ID, {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.api+json', revision: REVISION },
      body: JSON.stringify({ data: data }),
      keepalive: true,                       // finishes even if the page moves on
      signal: ctl ? ctl.signal : undefined
    }).then(function (r) { return r.ok; })
      .catch(function () { return false; })
      .then(function (ok) { if (t) clearTimeout(t); return ok; });
  }

  /* yes, email me: subscribed to the Email List, with where it came from */
  function subscribe(email, source, name) {
    email = String(email || '').trim().toLowerCase();
    if (!EMAIL.test(email)) return Promise.resolve(false);
    identify(email);
    var who = { email: email, subscriptions: { email: { marketing: { consent: 'SUBSCRIBED' } } } };
    if (name && name.first) who.first_name = String(name.first).slice(0, 60);
    if (name && name.last)  who.last_name  = String(name.last).slice(0, 60);
    return post('subscriptions', {
      type: 'subscription',
      attributes: {
        custom_source: source,
        profile: { data: { type: 'profile', attributes: who } }
      },
      relationships: { list: { data: { type: 'list', id: LIST_ID } } }
    });
  }

  /* one email when that exact product is back. this is a back-in-stock
     request only, not a marketing sign-up. klaviyo's back-in-stock call
     takes no source, so the profile is tagged separately afterwards. */
  function backInStock(email, vsId) {
    email = String(email || '').trim().toLowerCase();
    if (!EMAIL.test(email)) return Promise.resolve(false);
    identify(email);
    return post('back-in-stock-subscriptions', {
      type: 'back-in-stock-subscription',
      attributes: {
        channels: ['EMAIL'],
        profile: { data: { type: 'profile', attributes: { email: email } } }
      },
      relationships: { variant: { data: { type: 'catalog-variant', id: variantId(vsId) } } }
    }).then(function (ok) {
      if (ok) post('profiles', { type: 'profile', attributes: { email: email,
        properties: { back_in_stock_source: 'back_in_stock', back_in_stock_product: String(vsId) } } });
      return ok;
    });
  }

  /* ═══ 3. SOLD OUT → "tell me when it's back ♡" ═══ */

  /* what vinoshipper has right now: { id: inventory }, live products only.
     if the feed can't be read, nothing is treated as sold out: we never hide
     a buy button on a guess. */
  var feed = null;
  function stock() {
    if (!feed) {
      var ctl = window.AbortController ? new AbortController() : null;
      if (ctl) setTimeout(function () { ctl.abort(); }, WAIT_MS);
      feed = fetch(FEED, { signal: ctl ? ctl.signal : undefined })
        .then(function (r) { if (!r.ok) throw 0; return r.json(); })
        .then(function (d) {
          var m = {};
          (d.products || []).forEach(function (p) { if (p.status === 'LIVE') m[p.id] = +p.inventory || 0; });
          return m;
        })
        .catch(function () { return null; });
    }
    return feed;
  }
  /* ?soldout=1 previews the sold-out box on any page, for checking the design */
  var PREVIEW = /[?&]soldout=1\b/.test(location.search);

  /* resolves true when vsId has fewer than `min` units left.
     a product missing from the live feed counts as sold out only when the
     page says so (ifMissing). the merch is hidden on vinoshipper but still
     has stock, and klaviyo only sends back-in-stock emails when stock goes
     from zero to more, so a promise made for it would never be kept. */
  function isSoldOut(vsId, min, ifMissing) {
    if (PREVIEW) return Promise.resolve(true);
    return stock().then(function (m) {
      if (!m) return false;
      if (!(vsId in m)) return !!ifMissing;
      return m[vsId] < (min || 1);
    });
  }

  var CSS = '' +
    '.mm-notify{margin:14px 0 0;padding:16px 16px 14px;background:#fff;border:1.5px dashed #e7a9c7;border-radius:14px;text-align:center;' +
      'font-family:"Cormorant Garamond",Georgia,serif;color:#4a3a3a;box-shadow:0 6px 20px rgba(182,86,127,.12)}' +
    '.mm-notify[hidden]{display:none!important}' +
    '.mm-notify-lead{margin:0;font-style:italic;font-size:19px;line-height:1.3;color:#a8437a;text-transform:none;letter-spacing:0}' +
    '.mm-notify-sub{margin:4px 0 12px;font-style:italic;font-size:15px;line-height:1.4;color:#6a4a5a;text-transform:none;letter-spacing:0}' +
    '.mm-notify-row{display:flex;gap:8px}' +
    '.mm-notify input{flex:1;min-width:0;height:46px;padding:0 14px;border:1.5px solid #f3cfe3;border-radius:11px;background:#fffafc;' +
      'font:italic 16px "Cormorant Garamond",Georgia,serif;color:#4a3a3a;outline:none;-webkit-appearance:none;appearance:none}' +
    '.mm-notify input:focus{border-color:#a8437a;box-shadow:0 0 0 3px rgba(168,67,122,.12)}' +
    '.mm-notify input::placeholder{color:#b896a8}' +
    '.mm-notify button{flex:none;height:46px;padding:0 18px;border:0;border-radius:11px;background:#a8437a;color:#fff;cursor:pointer;' +
      'font:italic 16px "Cormorant Garamond",Georgia,serif;letter-spacing:.04em;box-shadow:0 6px 18px rgba(168,67,122,.3);text-transform:none}' +
    '.mm-notify button:hover{background:#8a1a4a}' +
    '.mm-notify button[disabled]{opacity:.6;cursor:default}' +
    '.mm-notify-fine{margin:10px 0 0;font-family:"Pixelify Sans",monospace;font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:#bb3a72;line-height:1.5}' +
    '.mm-notify-msg{margin:8px 0 0;font-style:italic;font-size:15px;color:#bb3a72;min-height:0}' +
    '.mm-notify-msg:empty{display:none}' +
    '.mm-notify.done .mm-notify-row,.mm-notify.done .mm-notify-fine,.mm-notify.done .mm-notify-sub{display:none}' +
    '.mm-notify.done .mm-notify-msg{font-size:17px;color:#a8437a;margin-top:6px}' +
    /* the shop on phones is the quiet luxury layout: georgia, square corners,
       the plum of its add to bag button */
    '@media (max-width:768px){' +
      '.mm-notify.shop{border-radius:0;border:1px solid #e9d3dd;box-shadow:none;background:#fffafc;font-family:Georgia,"Times New Roman",serif;padding:18px 16px 14px}' +
      '.mm-notify.shop .mm-notify-lead{font-family:Georgia,serif;font-style:italic;font-size:20px;color:#3d1a2b}' +
      '.mm-notify.shop .mm-notify-sub{font-family:Georgia,serif;font-size:15px;color:#6a4a5a}' +
      '.mm-notify.shop input{border-radius:0;border:1px solid #c9b3bf;background:#fff;font:16px Georgia,serif;height:54px}' +
      '.mm-notify.shop button{border-radius:0;box-shadow:none;background:#3d1a2b;height:54px;font:14px Georgia,serif;letter-spacing:.14em;text-transform:uppercase}' +
      '.mm-notify.shop .mm-notify-fine{font-family:Georgia,serif;font-size:11px;letter-spacing:.12em;color:#8a6a7a}' +
      '.mm-notify.shop .mm-notify-msg,.mm-notify.shop.done .mm-notify-msg{font-family:Georgia,serif;color:#3d1a2b}' +
    '}';
  function styles() {
    if (document.getElementById('mm-notify-css')) return;
    var st = document.createElement('style');
    st.id = 'mm-notify-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  /* the box. getId() says which product it is for at the moment it's sent
     (the shop's two sizes, the jeans' eight) */
  function notifyBox(getId, name) {
    styles();
    var f = document.createElement('form');
    f.className = 'mm-notify';
    f.noValidate = true;
    f.innerHTML =
      '<p class="mm-notify-lead">sold out for now ♡</p>' +
      '<p class="mm-notify-sub">leave your email and we’ll tell you the minute it’s back</p>' +
      '<div class="mm-notify-row">' +
        '<input type="email" name="email" autocomplete="email" inputmode="email" autocapitalize="off" spellcheck="false" placeholder="your email" aria-label="your email">' +
        '<button type="submit">tell me ♡</button>' +
      '</div>' +
      '<p class="mm-notify-fine">one email when it’s back, that’s all</p>' +
      '<p class="mm-notify-msg" role="status" aria-live="polite"></p>';
    var input = f.querySelector('input'), btn = f.querySelector('button'), msg = f.querySelector('.mm-notify-msg');
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var v = input.value.trim();
      if (!EMAIL.test(v)) { msg.textContent = 'hmm, that email looks a little off. try again?'; input.focus(); return; }
      btn.disabled = true; btn.textContent = 'one sec…'; msg.textContent = '';
      backInStock(v, getId()).then(function (ok) {
        if (ok) {
          f.classList.add('done');
          msg.textContent = 'it’s a promise ♡ you’ll be the first to know' + (name ? ' when ' + name + ' is back' : '') + '.';
          (window.mmQ = window.mmQ || []).push(['BackInStockRequested', false, { product: String(getId()) }]);
        } else {
          btn.disabled = false; btn.textContent = 'tell me ♡';
          msg.textContent = 'that didn’t go through. try once more?';
        }
      });
    });
    return f;
  }

  /* hide `hide` (elements or selectors) and put the box after `after`,
     or undo it. one box per anchor, reused. */
  function soldOut(opts) {
    var after = typeof opts.after === 'string' ? document.querySelector(opts.after) : opts.after;
    if (!after) return;
    var box = after._mmNotify;
    if (!box) {
      box = after._mmNotify = notifyBox(function () { return box._id; }, opts.name);
      if (opts.look) box.classList.add(opts.look);
      box.hidden = true;
      after.parentNode.insertBefore(box, after.nextSibling);
    }
    box._id = opts.id;
    var hides = [].concat(opts.hide || []).map(function (h) {
      return typeof h === 'string' ? [].slice.call(document.querySelectorAll(h)) : [h];
    }).reduce(function (a, b) { return a.concat(b); }, []);
    function set(out) {
      if (box._id !== opts.id) return;          // a newer choice already won
      hides.forEach(function (el) {
        if (!el) return;
        if (out) el.style.setProperty('display', 'none', 'important');
        else el.style.removeProperty('display');
      });
      if (out && box.hidden) { box.classList.remove('done'); box.querySelector('.mm-notify-msg').textContent = ''; }
      box.hidden = !out;
      if (opts.onChange) opts.onChange(out);
    }
    return isSoldOut(opts.id, opts.min, opts.ifMissing).then(set);
  }

  window.mmKlaviyo = {
    subscribe: subscribe,
    backInStock: backInStock,
    soldOut: soldOut,
    isSoldOut: isSoldOut,
    track: track,
    identify: identify
  };

  /* pages queue work before this file has loaded (it loads deferred):
     (window.mmKQ = window.mmKQ || []).push(function (K) { ... }) */
  function run(fn) { try { fn(window.mmKlaviyo); } catch (e) {} }
  var q = window.mmKQ || [];
  window.mmKQ = { push: run };
  for (var i = 0; i < q.length; i++) run(q[i]);
})();
