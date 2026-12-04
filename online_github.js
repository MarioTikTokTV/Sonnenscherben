/* Sonnenscherben – Online-Ersatz für die GitHub-Version.
 * Auf claude.ai stellt die Seite window.claude bereit (Raum, Datenbank, Spieler).
 * Auf GitHub Pages gibt es das nicht. Dieses Skript baut dieselbe Schnittstelle nach:
 *   room → direkte Verbindung zwischen den Spielern (WebRTC via Trystero, Vermittlung über öffentliche Nostr-Relays)
 *   db   → Bestenliste als öffentliche Nostr-Einträge (kind 30078), lokal zwischengespeichert
 *   user → Spielername + Schlüssel, im Browser gespeichert
 * Kein Server und kein Konto nötig. Läuft nur, wenn window.claude fehlt.
 */
(function () {
  if (window.claude) return;

  const TRYSTERO = 'https://cdn.jsdelivr.net/npm/trystero@0.25.4/+esm';
  const NOSTR = 'https://cdn.jsdelivr.net/npm/nostr-tools@2.26.0/+esm';
  const APP_ID = 'sonnenscherben-mariotiktoktv-v1';
  const RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://offchain.pub'];
  const CATS = ['ALL', 'D1', 'D2', 'D3', 'D4', 'D5'];

  // Testhilfe: ?spieler=2 nutzt eine zweite Identität im selben Browser
  let slot = (new URLSearchParams(location.search).get('spieler') || '').replace(/[^a-z0-9]/gi, '').slice(0, 8);
  try { if (slot) sessionStorage.setItem('ss_gh_slot', slot); else slot = sessionStorage.getItem('ss_gh_slot') || ''; } catch (e) { }
  const K = k => 'ss_gh_' + (slot ? slot + '_' : '') + k;
  // Testidentitäten (?spieler=…) schreiben in eine getrennte Testliste, nie in die echte Bestenliste
  const TAG = slot ? 'sonnenscherben-speedrun-test' : 'sonnenscherben-speedrun-v1';
  const ls = {
    get(k) { try { return localStorage.getItem(K(k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(K(k), v); } catch (e) { } },
  };
  const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  const unhex = h => new Uint8Array((h.match(/../g) || []).map(x => parseInt(x, 16)));
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  const num = v => (typeof v === 'number' && isFinite(v)) ? v : 0;

  // ---------- Bibliotheken (erst bei Bedarf laden)
  let trysteroP = null, nostrP = null;
  const loadTrystero = () => trysteroP || (trysteroP = import(TRYSTERO));
  const loadNostr = () => nostrP || (nostrP = import(NOSTR));

  // ---------- Identität
  let ident = null;
  async function identity() {
    if (ident) return ident;
    const N = await loadNostr();
    let skHex = ls.get('sk');
    if (!skHex || skHex.length !== 64) { skHex = hex(N.generateSecretKey()); ls.set('sk', skHex); }
    const sk = unhex(skHex);
    ident = { sk, pk: N.getPublicKey(sk), N };
    return ident;
  }
  let myName = ls.get('name') || '';
  const names = {};

  let namePromise = null;
  function askName() {
    if (myName) return Promise.resolve(myName);
    return namePromise || (namePromise = new Promise(res => {
      const ov = document.createElement('div');
      ov.style.cssText = 'position:fixed;inset:0;z-index:99;display:flex;align-items:center;justify-content:center;background:#07061099';
      ov.innerHTML = '<form style="background:#1a1530;border:1px solid #8fd4ff66;border-radius:16px;padding:20px;width:min(380px,calc(100% - 32px));color:#eef;font-family:Georgia,serif">' +
        '<h3 style="margin:0 0 8px;color:#8fd4ff">Spielername</h3>' +
        '<p style="margin:0 0 12px;font-size:14px;opacity:.85;line-height:1.4">So sehen dich andere in der Lobby und in der öffentlichen Bestenliste. Bitte keinen echten vollen Namen verwenden.</p>' +
        '<input maxlength="20" required placeholder="z. B. Lio_der_Schnelle" style="width:100%;box-sizing:border-box;padding:10px;font-size:16px;border-radius:9px;border:1px solid #8fd4ff55;background:#241e3c;color:#fff">' +
        '<button style="margin-top:12px;background:#4a86d0;color:#fff;border:0;border-radius:9px;padding:10px 14px;font-size:15px;cursor:pointer;width:100%">Weiter</button></form>';
      document.body.appendChild(ov);
      const f = ov.querySelector('form'), i = ov.querySelector('input');
      setTimeout(() => i.focus(), 50);
      i.addEventListener('keydown', e => e.stopPropagation());
      f.onsubmit = e => {
        e.preventDefault();
        const v = i.value.trim().replace(/\s+/g, ' ').slice(0, 20);
        if (!v) return;
        myName = v; ls.set('name', v); ov.remove(); res(v);
      };
    }));
  }

  // ---------- user
  async function makeUser() {
    const id = await identity();
    await askName();
    names[id.pk] = myName;
    return {
      id: async () => id.pk,
      me: async () => ({ id: id.pk, name: myName }),
      profiles: async ids => { const o = {}; for (const i of ids || []) o[i] = { name: names[i] || '' }; return o; },
      isOwner: () => false, canEdit: () => false, can: () => null,
    };
  }

  // ---------- room (Trystero)
  function cleanPresence(p) {
    if (!p || typeof p !== 'object') return null;
    const o = {};
    if (typeof p._u === 'string') o.uid = str(p._u, 80);
    if (typeof p._n === 'string') o._n = str(p._n, 20);
    if ('ready' in p) o.ready = !!p.ready;
    if ('done' in p) o.done = !!p.done;
    if ('time' in p) o.time = Math.max(0, num(p.time));
    if (typeof p.ch === 'string') o.ch = str(p.ch, 4);
    if (typeof p.a === 'string') o.a = str(p.a, 12);
    if ('r' in p) o.r = num(p.r);
    if (Array.isArray(p.p) && p.p.length === 3 && p.p.every(v => typeof v === 'number' && isFinite(v))) o.p = p.p.slice();
    if (p.lobby && typeof p.lobby === 'object') {
      o.lobby = { code: str(p.lobby.code, 12), ch: CATS.includes(p.lobby.ch) ? p.lobby.ch : 'D1', host: !!p.lobby.host, state: p.lobby.state === 'start' ? 'start' : 'open' };
    } else if ('lobby' in p) o.lobby = null;
    return o;
  }

  async function makeRoom(roomId) {
    const T = await loadTrystero();
    const id = await identity();
    await askName(); // erst mit Namen beitreten, sonst sehen andere nur „Spieler“
    const r = T.joinRoom({ appId: APP_ID }, roomId);
    const act = r.makeAction('pres');
    // Trystero 0.25: Aktion ist ein Objekt mit send() und onMessage
    const sendP = (d, pid) => act.send(d, pid ? { target: pid } : undefined);
    const getP = cb => { act.onMessage = (d, meta) => cb(d, meta && meta.peerId); };
    const others = new Map();
    const listeners = new Set();
    let my = {};
    const list = () => [{ isMe: true, sameTab: true, by: id.pk, presence: my },
      ...[...others].map(([pid, pres]) => ({ isMe: false, sameTab: false, peerId: pid, by: pres.uid, presence: pres }))];
    const fire = () => { const ps = list(); for (const cb of listeners) { try { cb({ peers: ps }); } catch (e) { console.error(e); } } };
    const wire = () => Object.assign({}, my, { _u: id.pk, _n: myName });
    getP((data, pid) => {
      const p = cleanPresence(data); if (!p) return;
      if (p.uid && p._n) names[p.uid] = p._n;
      others.set(pid, Object.assign(others.get(pid) || {}, p)); fire();
    });
    const onJoin = pid => { try { sendP(wire(), pid); } catch (e) { } };
    const onLeave = pid => { others.delete(pid); fire(); };
    r.onPeerJoin = onJoin; r.onPeerLeave = onLeave; // Trystero 0.25: Handler als Eigenschaft zuweisen
    return {
      presence(patch) {
        my = Object.assign({}, my, patch || {});
        try { sendP(wire()); } catch (e) { }
        fire();
        return Promise.resolve();
      },
      peers: list,
      onPeers(cb) { listeners.add(cb); return () => listeners.delete(cb); },
      join: name => makeRoom(str(name, 60)),
      leave() { try { r.leave(); } catch (e) { } listeners.clear(); },
      emit() { }, on() { return () => { }; },
    };
  }

  // ---------- db (Bestenliste über Nostr)
  function cleanRecord(d) {
    const o = { best: {}, wins: 0, losses: 0, runs: [] };
    if (!d || typeof d !== 'object') return o;
    if (d.best && typeof d.best === 'object') for (const c of CATS) { const v = num(d.best[c]); if (v > 0) o.best[c] = Math.round(v); }
    o.wins = Math.max(0, Math.floor(num(d.wins)));
    o.losses = Math.max(0, Math.floor(num(d.losses)));
    if (Array.isArray(d.runs)) o.runs = d.runs.slice(0, 20).map(x => ({ ch: CATS.includes(x && x.ch) ? x.ch : 'D1', solo: !!(x && x.solo), time: Math.round(Math.max(0, num(x && x.time))), won: x && typeof x.won === 'boolean' ? x.won : null, at: num(x && x.at) }));
    if (typeof d.name === 'string') o.name = str(d.name, 20);
    return o;
  }
  async function makeDb() {
    const id = await identity();
    const N = id.N;
    const pool = new N.SimplePool();
    let board = new Map(); // pubkey -> {at, data}
    const listeners = new Set();
    const mineKey = 'board_me';
    try { const m = JSON.parse(ls.get(mineKey) || 'null'); if (m && m.data) board.set(id.pk, m); } catch (e) { }

    const snapshot = () => ({ docs: [...board].map(([pk, rec]) => ({ id: pk, exists: true, data: () => JSON.parse(JSON.stringify(rec.data)) })) });
    const fire = () => { const s = snapshot(); for (const cb of listeners) { try { cb(s); } catch (e) { console.error(e); } } };

    async function refresh() {
      try {
        const evs = await pool.querySync(RELAYS, { kinds: [30078], '#t': [TAG], limit: 500 });
        for (const ev of evs || []) {
          try {
            if (!N.verifyEvent || !N.verifyEvent(ev)) continue;
            const prev = board.get(ev.pubkey);
            if (prev && prev.at >= ev.created_at) continue;
            const data = cleanRecord(JSON.parse(ev.content));
            if (data.name) names[ev.pubkey] = data.name;
            board.set(ev.pubkey, { at: ev.created_at, data });
          } catch (e) { }
        }
        fire();
      } catch (e) { console.warn('Bestenliste nicht erreichbar', e); }
    }
    let timer = null;
    const ensurePolling = () => { if (!timer) { refresh(); timer = setInterval(refresh, 30000); } };

    function doc(path) {
      const pk = String(path).split('/')[1] || '';
      return {
        async get() {
          if (!board.has(pk)) await refresh();
          const rec = board.get(pk);
          return { exists: !!rec, data: () => rec ? JSON.parse(JSON.stringify(rec.data)) : undefined };
        },
        async set(d) {
          if (pk !== id.pk) throw new Error('not_writer');
          const data = cleanRecord(d); data.name = myName;
          const at = Math.floor(Date.now() / 1000);
          board.set(id.pk, { at, data }); ls.set(mineKey, JSON.stringify({ at, data })); fire();
          const ev = N.finalizeEvent({ kind: 30078, created_at: at, tags: [['d', TAG], ['t', TAG]], content: JSON.stringify(data) }, id.sk);
          await Promise.any(pool.publish(RELAYS, ev));
        },
        async update(d) { const cur = (await this.get()).data() || {}; return this.set(Object.assign(cur, d)); },
      };
    }
    return {
      collection(name) {
        return {
          onSnapshot(cb, err) { listeners.add(cb); try { cb(snapshot()); } catch (e) { } ensurePolling(); return () => listeners.delete(cb); },
          doc: k => doc(name + '/' + k),
        };
      },
      doc,
    };
  }

  // ---------- window.claude nachbauen
  const cache = {};
  const factories = { room: () => makeRoom('lobby'), db: makeDb, user: makeUser };
  window.claude = {
    use(name) {
      if (!factories[name]) return Promise.resolve(null);
      if (!cache[name]) cache[name] = factories[name]().catch(e => { console.warn('Online-Funktion „' + name + '“ nicht verfügbar:', e); return null; });
      return cache[name];
    },
  };
  window.__ssGithubOnline = true;
})();
