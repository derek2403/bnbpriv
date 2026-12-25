(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const RM = matchMedia("(prefers-reduced-motion: reduce)");
  if (new URLSearchParams(location.search).has("rm")) document.documentElement.classList.add("rm");
  const reduced = () => RM.matches || document.documentElement.classList.contains("rm");
  const root = document.documentElement;
  const saved = (() => { try { return localStorage.getItem("snap-theme"); } catch { return null; } })();
  const q = new URLSearchParams(location.search).get("theme");
  if (q || saved) root.dataset.theme = q || saved;

  /* ---------- Data (the demo wallet) ---------- */
  const ACCTS = [
    { id: "aster", name: "Aster perps", app: "Aster", logo: "aster", val: "$312.48", addr: "0x3C44…93BC", full: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", cg: "linear-gradient(140deg,#d8465f,#8f1f55)", ce: "#5a1035" },
    { id: "pancake", name: "PancakeSwap trades", app: "PancakeSwap", logo: "pancakeswap", val: "$151.86", addr: "0x8C8d…d650", full: "0x8C8d35429F74ec245F8Ef2f4Fd1e551cFF97d650", cg: "linear-gradient(140deg,#138a76,#0b4f47)", ce: "#06332e" },
    { id: "predict", name: "Predict.fun bets", app: "Predict.fun", logo: "predictfun", val: "$61.24", addr: "0x15d3…6A65", full: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", cg: "linear-gradient(140deg,#6d4fe0,#3a2596)", ce: "#24166a" },
    { id: "flap", name: "Flap coins", app: "Flap", logo: "flap", val: "$41.86", addr: "0x9965…A4dc", full: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", cg: "linear-gradient(140deg,#2f6fe0,#1b3f9a)", ce: "#10296a" },
    { id: "venus", name: "Venus lending", app: "Venus", logo: "venus", val: "$1.55", addr: "0x90F7…b906", full: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", cg: "linear-gradient(140deg,#ffd76a,#f0a92a)", ce: "#a8700c", darkInk: true },
  ];
  const TOK = {
    BNBp: { img: "BNB", nm: "BNB", amt: "1.84 BNB", chip: "private", val: "$1,141.54", chg: "−2.04%", c: "dn" },
    BNBu: { img: "BNB", nm: "BNB", amt: "0.21 BNB", chip: "public", val: "$130.28", chg: "−2.04%", c: "dn", shield: true },
    USDCp: { img: "USDC", nm: "USD Coin", amt: "2,450.25 USDC", chip: "private", val: "$2,450.25", chg: "0.00%", c: "flatc" },
    USDCu: { img: "USDC", nm: "USD Coin", amt: "120.00 USDC", chip: "public", val: "$120.00", chg: "0.00%", c: "flatc" },
    PAXG: { img: "PAXG", nm: "PAX Gold", amt: "0.7912 PAXG", chip: "private", val: "$2,096.79", chg: "+0.10%", c: "upc" },
    USDCa: { img: "USDC", nm: "USD Coin", amt: "150 USDC", val: "$150.00", chg: "0.00%", c: "flatc" },
    BNBa: { img: "BNB", nm: "BNB", amt: "0.003 BNB", val: "$1.86", chg: "−2.04%", c: "dn" },
  };
  const SW = [
    ["Surfaces"],
    ["--bg", "#f6eaf3", "#160c16", "page"], ["--bg-deep", "#eedbe9", "#1d101c", "table"], ["--card", "#ffffff", "#2a1829", "plate face"],
    ["--card-wall", "#ead3e2", "#120811", "plate wall"], ["--subtle", "#fcf4f9", "#331f32", "wells"], ["--line", "#ecdce7", "#422b40", "hairline"],
    ["Ink and paper"],
    ["--ink", "#1b1120", "#f8eaf3", "text"], ["--muted", "#69505f", "#c6aec1", "secondary"], ["--faint", "#a08b99", "#9a8395", "placeholder"],
    ["--paper", "#fffcf6", "#fffcf6", "receipt"], ["--key-face", "#fff6fb", "#4f344b", "key face"], ["--key-well", "#f0dde9", "#331e31", "pressed"],
    ["Brand"],
    ["--plum", "#8b306f", "#f3aee0", "accent text"], ["--berry", "#b02f7e", "#c03b8c", "primary"], ["--berry-deep", "#5e1a4c", "#4d1240", "primary wall"],
    ["--select", "#ba3b98", "#ba3b98", "selection"], ["--accent-soft", "#f7e2ef", "#4a2643", "tint"], ["--down", "#c62a3a", "#ff8a92", "loss"],
    ["Meaning (face / soft / ink)"],
    ["--mint", "#2fb383", "#2fb383", "private"], ["--butter", "#f5c24f", "#f5c24f", "public"], ["--lilac", "#8a6cf0", "#8a6cf0", "Nym"],
    ["--sky", "#4f8ff0", "#4f8ff0", "accounts"], ["--coral", "#ff7a66", "#ff7a66", "gauge empty"], ["--up", "#12805c", "#5ad1a0", "gain"],
  ];

  /* ---------- Builders ---------- */
  const plates = (n, step, start = 0, cls = "", i0 = 0) =>
    Array.from({ length: n }, (_, i) => `<span class="pl ${cls}" style="--z:${start + i * step};--i:${i0 + i}"></span>`).join("");
  const SIZES = { vault: [190, 200], coins: [150, 150], gauge: [170, 170], wallet: [270, 214], terminal: [300, 300] };
  const shadow = (w, b, l) => `<span class="objShadow" style="position:absolute;left:calc(50% - ${w / 2}px + ${l || 0}px);bottom:${b}px;width:${w}px;height:26px;border-radius:50%;background:var(--ground);filter:blur(11px)"></span>`;

  const vaultHTML = (amt) => `${shadow(150, 12, 14)}<div class="obj vault">${plates(13, 3)}<div class="face" style="--z:39;--i:13">
      <span class="vHinge a"></span><span class="vHinge b"></span>
      <div class="vDoor"><div class="vLcd"><small>PRIVATE</small><b data-lcd="${amt}">${amt}</b></div>
      <div class="vDial"></div><div class="vHandle"><i></i><i></i><i></i></div></div></div></div>`;

  const coinsHTML = () => {
    const off = [[0, 0], [4, -3], [-3, 2], [3, 3], [-2, -2]];
    let h = '<div class="obj coins"><span class="gnd"></span>';
    let i = 0;
    off.forEach(([x, y], c) => {
      const b = c * 8;
      [0, 2, 4].forEach((dz, k) => { h += `<span class="pl${k === 1 ? " k" : ""}" style="--z:${b + dz};--x:${x}px;--y:${y}px;--i:${i++}"></span>`; });
      h += `<span class="face" style="--z:${b + 6};--x:${x}px;--y:${y}px;--i:${i++}">$</span>`;
    });
    return h + "</div>";
  };

  const gaugeHTML = (val, read) => `${shadow(120, 10, -10)}<div class="obj gauge" data-ang="${-110 + 220 * val}">${plates(9, 3)}<div class="face" style="--z:27;--i:9">
      <div class="gDial"><span class="gArc"></span><span class="gTicks"></span><span class="gLbl e">E</span><span class="gLbl f">F</span>
      <span class="gNeedle"></span><span class="gHub"></span><span class="gRead">${read}</span></div></div></div>`;

  const ANG = [-21, -10.5, 0, 10.5, 21];
  const walletHTML = () => {
    const cards = ACCTS.map((a, i) => `<div class="wCard" data-i="${i}" style="--cg:${a.cg};--ce:${a.ce};--a:${ANG[i]}deg;--zi:${i}${a.darkInk ? ";color:#2e1d00" : ""}"><div class="cTop"><img src="assets/${a.logo}.png" alt="">${a.app}</div><span class="chipG"></span></div>`).join("");
    return `<div class="obj wallet"><span class="gnd"></span>${cards}${plates(4, 3, 30, "pocket", 0)}<div class="face pocket" style="--z:42;--i:4"><span class="pSnap"></span><div class="pLabel"><small data-w-name>${ACCTS[0].name}</small><b data-w-val data-amt="${ACCTS[0].val}">${ACCTS[0].val}</b></div></div></div>`;
  };

  const terminalHTML = () => `<div class="obj snmDevice"><span class="gnd"></span>${[0, 4, 8, 16, 20, 24].map((z, i) => `<span class="pl" style="--z:${z};--i:${i}"></span>`).join("")}
      <span class="snmCard"><b>SNAP!</b><i></i></span>
      <div class="face" style="--z:28;--i:6"><div class="snmScreen"><span class="snmScreenTop"><span data-scr-label>Sending to</span><span class="snmSpin"></span><svg class="i snmOk"><use href="#i-check"/></svg></span>
      <span class="snmEnd"><span>…</span>${[..."dc79C8"].map((c, i) => `<span style="animation-delay:${1000 + i * 90}ms">${c}</span>`).join("")}</span></div>
      <div class="snmKeys">${"<i></i>".repeat(6)}</div></div></div>`;

  function buildObj(box) {
    const type = box.dataset.obj;
    const s = +box.dataset.s || 1;
    const [w, h] = SIZES[type];
    box.style.width = w * s + "px";
    box.style.height = h * s + "px";
    let inner = "";
    if (type === "vault") inner = vaultHTML(box.dataset.vamt);
    if (type === "coins") inner = coinsHTML();
    if (type === "gauge") inner = gaugeHTML(+box.dataset.val, box.dataset.read);
    if (type === "wallet") inner = walletHTML();
    if (type === "terminal") inner = terminalHTML();
    box.setAttribute("aria-hidden", "true");
    box.innerHTML = `<div class="objScene" style="--s:${s};width:${w}px;height:${h}px"><div class="objTilt">${inner}</div></div>`;
  }
  $$("[data-obj]").forEach(buildObj);

  /* Token rows */
  $$("[data-tokens]").forEach((el) => {
    const wide = el.closest(".desk");
    el.innerHTML = el.dataset.tokens.split(",").map((k) => {
      const t = TOK[k];
      const chip = t.chip ? `<span class="chip ${t.chip}">${t.chip === "private" ? '<svg class="i"><use href="#i-lock"/></svg>Private' : '<svg class="i"><use href="#i-eye"/></svg>Public'}</span>` : "";
      const shield = t.shield && wide ? `<button class="key sm" type="button" style="margin-right:6px"><svg class="i" style="width:15px;height:15px"><use href="#i-shield"/></svg>Shield</button>` : "";
      return `<div class="tokenRow"><span class="coinIcon"><img src="assets/${t.img}.png" alt="">${t.chip === "private" ? '<span class="lockDot"><svg class="i"><use href="#i-lock"/></svg></span>' : ""}</span>
        <div><div class="nm">${t.nm}</div><div class="sub"><span>${t.amt}</span>${chip}</div></div>
        <div style="display:flex;align-items:center">${shield}<div><div class="val" data-amt="${t.val}">${t.val}</div><div class="chg ${t.c}">${t.chg}</div></div></div></div>`;
    }).join("");
  });

  /* Swatches */
  $("#swatches").innerHTML = SW.map((s) => s.length === 1 ? `<div class="swGroup">${s[0]}</div>` :
    `<div class="sw"><div class="chipc" style="--c:var(${s[0]})"></div><div><b>${s[0]}</b> <span style="color:var(--muted);font-size:12px">· ${s[3]}</span><code>light ${s[1]} · dark ${s[2]}</code></div></div>`).join("");

  /* ---------- Theme ---------- */
  function paintTheme() {
    const dark = root.dataset.theme === "dark";
    $$("[data-theme-toggle] use").forEach((u) => u.setAttribute("href", dark ? "#i-sun" : "#i-moon"));
    $$("[data-theme-label]").forEach((l) => (l.textContent = dark ? "Light theme" : "Dark theme"));
  }
  $$("[data-theme-toggle]").forEach((b) => b.addEventListener("click", () => {
    root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem("snap-theme", root.dataset.theme); } catch {}
    paintTheme();
  }));
  paintTheme();

  /* ---------- Tilt ---------- */
  $$("[data-tilt]").forEach((el) => {
    const t = $(".objTilt", el);
    if (!t) return;
    el.addEventListener("pointermove", (e) => {
      if (reduced()) return;
      const r = el.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width - 0.5;
      const y = (e.clientY - r.top) / r.height - 0.5;
      t.style.setProperty("--tx", (x * 26).toFixed(1) + "deg");
      t.style.setProperty("--ty", (-y * 18).toFixed(1) + "deg");
    });
    el.addEventListener("pointerleave", () => { t.style.removeProperty("--tx"); t.style.removeProperty("--ty"); });
  });

  /* ---------- Gauges ---------- */
  function sweep() {
    $$(".gauge").forEach((g) => {
      const n = $(".gNeedle", g);
      const target = g.dataset.ang + "deg";
      if (reduced()) { n.style.setProperty("--ang", target); return; }
      n.style.transition = "none";
      n.style.setProperty("--ang", "-110deg");
      void n.offsetWidth;
      n.style.transition = "";
      setTimeout(() => n.style.setProperty("--ang", "110deg"), 450);
      setTimeout(() => n.style.setProperty("--ang", target), 1150);
    });
  }
  sweep();
  $$('[data-obj="gauge"]').forEach((b) => b.addEventListener("pointerenter", () => {
    const g = $(".gauge", b); g.classList.remove("wobble"); void g.offsetWidth; g.classList.add("wobble");
  }));

  /* ---------- Hide balances ---------- */
  let hidden = false;
  const CIPHER = "0x9f·e2·7a";
  function setHidden(v) {
    hidden = v;
    $$("[data-amt]").forEach((el) => (el.textContent = v ? "••••••" : el.dataset.amt));
    $$("[data-lcd]").forEach((el) => (el.textContent = v ? CIPHER : el.dataset.lcd));
    $$("[data-hide-toggle]").forEach((b) => { $("use", b).setAttribute("href", v ? "#i-eyeoff" : "#i-eye"); b.setAttribute("aria-pressed", v); });
    $$("[data-hide-all]").forEach((t) => t.setAttribute("aria-checked", v));
  }
  $$("[data-hide-toggle]").forEach((b) => b.addEventListener("click", () => setHidden(!hidden)));

  /* ---------- Vault: spin the dial and decrypt ---------- */
  function scramble(el) {
    const final = el.dataset.lcd;
    if (hidden || reduced()) return;
    const chars = "0123456789abcdef$#";
    let n = 0;
    const id = setInterval(() => {
      n++;
      el.textContent = [...final].map((c, i) => (i < n / 2 || c === "," || c === ".") ? c : chars[(Math.random() * chars.length) | 0]).join("");
      if (n > final.length * 2) { clearInterval(id); el.textContent = final; }
    }, 40);
  }
  $$('[data-obj="vault"]').forEach((b) => b.addEventListener("click", () => {
    const v = $(".vault", b);
    v.classList.toggle("spin");
    scramble($("[data-lcd]", b));
  }));

  /* ---------- Wallet fan ---------- */
  let wIdx = 0;
  function paintWallets(hop) {
    $$(".wallet").forEach((w) => {
      $$(".wCard", w).forEach((c) => {
        const on = +c.dataset.i === wIdx;
        c.classList.toggle("on", on);
        if (on && hop && !reduced()) { c.classList.remove("hop"); void c.offsetWidth; c.classList.add("hop"); }
      });
      const a = ACCTS[wIdx];
      $("[data-w-name]", w).textContent = a.name;
      const v = $("[data-w-val]", w); v.dataset.amt = a.val; v.textContent = hidden ? "••••••" : a.val;
    });
    $$("[data-wallet-live]").forEach((l) => (l.textContent = `${ACCTS[wIdx].name}, ${ACCTS[wIdx].val}`));
  }
  const wGo = (d) => { wIdx = (wIdx + d + ACCTS.length) % ACCTS.length; paintWallets(true); };
  $$("[data-wallet-prev]").forEach((b) => b.addEventListener("click", () => wGo(-1)));
  $$("[data-wallet-next]").forEach((b) => b.addEventListener("click", () => wGo(1)));
  $$('[data-obj="wallet"]').forEach((box) => {
    let sx = null;
    box.addEventListener("pointerdown", (e) => (sx = e.clientX));
    box.addEventListener("pointerup", (e) => {
      if (sx === null) return;
      const dx = e.clientX - sx; sx = null;
      if (Math.abs(dx) > 24) return wGo(dx < 0 ? 1 : -1);
      const card = e.target.closest(".wCard");
      if (card && +card.dataset.i !== wIdx) { wIdx = +card.dataset.i; paintWallets(true); } else wGo(1);
    });
  });
  paintWallets(false);

  /* ---------- Account cards (deck) ---------- */
  function qr(seed) {
    let s = seed, out = "";
    for (let i = 0; i < 81; i++) {
      const r = (i / 9) | 0, c = i % 9;
      const finder = (r < 3 && c < 3) || (r < 3 && c > 5) || (r > 5 && c < 3);
      const ring = finder && !(r % 6 === 1 && c % 6 === 1) && !(r === 1 && c === 7) && !(r === 7 && c === 1);
      s = (s * 9301 + 49297) % 233280;
      out += `<i class="${finder ? (ring ? "" : "o") : (s / 233280 > 0.5 ? "" : "o")}"></i>`;
    }
    return out;
  }
  const cardHTML = (a, i) => `<div class="aCard${a.darkInk ? " dark-ink" : ""}" data-i="${i}" style="--cg:${a.cg};--ce:${a.ce}">
      <div class="aIn"><span class="slab" style="--z:1.3"></span><span class="slab" style="--z:2.6"></span>
        <div class="aFace front"><div class="aHead"><img src="assets/${a.logo}.png" alt=""><div>${a.name}<small>Used in ${a.app}</small></div></div><span class="aChip"></span>
          <div class="aVal">${a.val}</div><div class="aAddr">${a.addr}</div><div class="aMark">SNAP!</div></div>
        <div class="aFace back"><div class="aBackTxt">Funded privately through the relay. Send only BNB Chain tokens here.<span class="mono">${a.full}</span></div><div class="aQr">${qr(i * 77 + 13)}</div><div class="aMark">SNAP!</div></div>
      </div></div>`;
  $$("[data-deck]").forEach((scene) => {
    const deck = $(".deck", scene);
    const scr = scene.closest(".scr");
    deck.innerHTML = ACCTS.map(cardHTML).join("");
    const dots = $("[data-deck-dots]", scr);
    dots.innerHTML = ACCTS.map(() => "<i></i>").join("");
    const list = $("[data-acct-list]", scr);
    list.innerHTML = ACCTS.map((a, i) => `<button class="acctRow" type="button" data-i="${i}"><span class="miniCard" style="--cg:${a.cg};--ce:${a.ce}"><img src="assets/${a.logo}.png" alt=""></span><span><span class="nm" style="display:block">${a.name}</span><span class="sub">${a.app} · <span class="mono">${a.addr}</span></span></span><span class="val">${a.val}</span></button>`).join("");
    let idx = 0;
    const cards = $$(".aCard", deck);
    function lay() {
      cards.forEach((c, i) => {
        const d = i - idx, ad = Math.abs(d);
        c.style.setProperty("--x", d * 50 + "px");
        c.style.setProperty("--zz", -ad * 70 + "px");
        c.style.setProperty("--ry", -d * 16 + "deg");
        c.style.setProperty("--sc", ad ? 0.9 - (ad - 1) * 0.06 : 1);
        c.style.zIndex = 10 - ad;
        c.classList.toggle("gone", ad > 2);
        if (d !== 0) c.classList.remove("flipped");
      });
      $$("i", dots).forEach((d, i) => d.classList.toggle("on", i === idx));
      $$(".acctRow", list).forEach((r, i) => r.classList.toggle("on", i === idx));
    }
    const go = (n) => { idx = (n + ACCTS.length) % ACCTS.length; lay(); };
    $("[data-deck-prev]", scr).addEventListener("click", () => go(idx - 1));
    $("[data-deck-next]", scr).addEventListener("click", () => go(idx + 1));
    $("[data-deck-flip]", scr).addEventListener("click", () => cards[idx].classList.toggle("flipped"));
    list.addEventListener("click", (e) => { const r = e.target.closest(".acctRow"); if (r) go(+r.dataset.i); });
    let sx = null;
    scene.addEventListener("pointerdown", (e) => (sx = e.clientX));
    scene.addEventListener("pointerup", (e) => {
      if (sx === null) return;
      const dx = e.clientX - sx; sx = null;
      if (Math.abs(dx) > 30) return go(idx + (dx < 0 ? 1 : -1));
      const c = e.target.closest(".aCard");
      if (!c) return;
      if (+c.dataset.i === idx) c.classList.toggle("flipped"); else go(+c.dataset.i);
    });
    lay();
  });
  $$("[data-solo]").forEach((scene) => {
    const i = ACCTS.findIndex((a) => a.id === scene.dataset.solo);
    $(".deck", scene).innerHTML = cardHTML(ACCTS[i], i);
    const c = $(".aCard", scene);
    const flip = () => c.classList.toggle("flipped");
    c.addEventListener("click", flip);
    $("[data-solo-flip]", scene.closest(".scr")).addEventListener("click", flip);
  });

  /* ---------- Segmented, toggles, motion demo, loading demo ---------- */
  $$("[data-seg]").forEach((g) => g.addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    $$("button", g).forEach((x) => x.setAttribute("aria-pressed", x === b));
  }));
  $$("[data-toggle]").forEach((t) => t.addEventListener("click", () => {
    const v = t.getAttribute("aria-checked") !== "true";
    t.setAttribute("aria-checked", v);
    if (t.hasAttribute("data-hide-all")) setHidden(v);
  }));
  $("[data-play-motion]").addEventListener("click", () => {
    $$(".track").forEach((t) => { t.classList.remove("go"); void t.offsetWidth; t.classList.add("go"); });
  });
  $("[data-demo-loading]").addEventListener("click", (e) => {
    const b = e.currentTarget;
    if (!$(".spin", b)) { b.innerHTML = `<span>${b.textContent}</span><i class="spin"></i>`; }
    b.classList.add("is-loading");
    setTimeout(() => b.classList.remove("is-loading"), 1600);
  });

  /* ---------- Toast ---------- */
  const host = $("#toastHost");
  function toast(t, s) {
    host.innerHTML = "";
    const el = document.createElement("div");
    el.className = "toast";
    el.innerHTML = `<span class="led"><svg class="i"><use href="#i-check"/></svg></span><div>${t}${s ? `<small>${s}</small>` : ""}</div>`;
    host.append(el);
    setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 260); }, 2200);
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-toast]");
    if (b) { const [t, s] = b.dataset.toast.split("|"); toast(t, s); }
  });

  /* ---------- Page sheet (gas top-up) ---------- */
  const ps = $("#pageSheet");
  $$("[data-open-page-sheet]").forEach((b) => b.addEventListener("click", () => { ps.classList.add("is-sheet"); sweep(); }));
  $$("[data-close]", ps).forEach((b) => b.addEventListener("click", () => ps.classList.remove("is-sheet")));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { ps.classList.remove("is-sheet"); $$(".scr.is-sheet").forEach((s) => s.classList.remove("is-sheet")); } });

  /* ---------- Send flow ---------- */
  const tpl = $("#tpl-send");
  const STEPS = [
    [0, 0, "Hiding the amount…"],
    [1500, 1, "Through the Nym mixnet…"],
    [2800, 2, "Confirming on BNB Chain…"],
  ];
  function openSheet(scr) {
    const sh = $(".sheet", scr);
    const key = $("[data-confirm]", scr);
    clearTimeout(scr._arm);
    scr.classList.add("is-sheet");
    sh.classList.remove("printing");
    key.classList.remove("arming");
    void sh.offsetWidth;
    if (reduced()) {
      key.classList.add("arming");
      scr._arm = setTimeout(() => key.classList.remove("arming"), 800);
      return;
    }
    sh.classList.add("printing");
    $("[data-printer-label]", scr).textContent = "PRINTING…";
    key.classList.add("arming");
    key.style.setProperty("--armDelay", "1.4s");
    scr._arm = setTimeout(() => { key.classList.remove("arming"); $("[data-printer-label]", scr).textContent = "CHECK, THEN CONFIRM"; sh.classList.remove("printing"); }, 2250);
  }
  const closeSheet = (scr) => scr.classList.remove("is-sheet");
  function playSend(scr) {
    const v = $(".sendView", scr);
    (scr._t || []).forEach(clearTimeout);
    clearInterval(scr._sec);
    scr._t = [];
    closeSheet(scr);
    v.classList.remove("run", "assemble", "approved", "done");
    $$(".step", v).forEach((s) => s.classList.remove("on", "ok"));
    $("[data-s-title]", v).textContent = "Sending 25 USDC";
    $("[data-scr-label]", v).textContent = "Sending to";
    $("[data-s-to]", v).innerHTML = "To <b>…dc79C8</b>";
    v.classList.add("show");
    void v.offsetWidth;
    v.classList.add("run", "assemble");
    const at = (ms, fn) => scr._t.push(setTimeout(fn, ms));
    let sec = 0;
    const secEl = $("[data-s-sec]", v);
    STEPS.forEach(([ms, i, txt]) => at(ms, () => {
      $$(".step", v).forEach((s, k) => { s.classList.toggle("ok", k < i); s.classList.toggle("on", k === i); });
      $("[data-s-status]", v).textContent = txt;
      sec = 0; secEl.textContent = "";
    }));
    scr._sec = setInterval(() => { sec++; secEl.textContent = sec + " s"; }, 1000);
    at(3800, () => {
      clearInterval(scr._sec); secEl.textContent = "";
      v.classList.add("approved");
      $$(".step", v).forEach((s) => { s.classList.remove("on"); s.classList.add("ok"); });
      $("[data-scr-label]", v).textContent = "Sent to";
      $("[data-s-status]", v).textContent = "Done";
      $("[data-s-title]", v).textContent = "Sent 25 USDC";
    });
    at(4900, () => {
      v.classList.add("done");
      $("[data-s-to]", v).textContent = "Only you and the recipient can see the amount.";
    });
  }
  window.playSend = playSend;
  $$("[data-send-flow]").forEach((scr) => {
    scr.append(tpl.content.cloneNode(true));
    $("[data-terminal]", scr).innerHTML = terminalHTML();
    $$("[data-seg]", scr).forEach((g) => g.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      $$("button", g).forEach((x) => x.setAttribute("aria-pressed", x === b));
    }));
    $("[data-review]", scr).addEventListener("click", () => openSheet(scr));
    $$("[data-close]", scr).forEach((b) => b.addEventListener("click", () => closeSheet(scr)));
    $("[data-confirm]", scr).addEventListener("click", () => playSend(scr));
    $("[data-replay]", scr).addEventListener("click", () => playSend(scr));
    $("[data-done]", scr).addEventListener("click", () => {
      (scr._t || []).forEach(clearTimeout); clearInterval(scr._sec);
      $(".sendView", scr).classList.remove("show", "run", "assemble", "approved", "done");
    });
    const mode = scr.dataset.sendFlow;
    if (mode === "sheet") setTimeout(() => openSheet(scr), 300);
    if (mode === "sending") setTimeout(() => playSend(scr), 300);
  });

  /* ---------- Assemble again ---------- */
  $("[data-reassemble]").addEventListener("click", () => {
    const els = $$(".assemble");
    els.forEach((e) => e.classList.remove("assemble"));
    void document.body.offsetWidth;
    els.forEach((e) => e.classList.add("assemble"));
    sweep();
  });
})();
