// Browser tests: two simulated phones using the app against a running server, Go or
// Cloudflare Worker.
//
//   BASE=http://127.0.0.1:8080 SETUP=ABCD-EFGH-JKMN STORE=./data node --test test/browser.test.mjs
//
// STORE, optional, is the server's data directory; the tests then check that no item
// name was ever written to it. BROWSER picks Playwright's chromium (the default) or
// firefox. LAYOUT=compact runs every test in the compact layout, as chosen in Settings;
// the test of Settings itself then stands aside.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { zip } from "./zip.mjs";

const require = createRequire(import.meta.url);
const ENGINE = process.env.BROWSER || "chromium";
const engine = require("playwright")[ENGINE];

const BASE = process.env.BASE || "http://127.0.0.1:8080";
const SETUP = process.env.SETUP;
if (!SETUP) throw new Error("set SETUP to the server's setup code");

let browser;
before(async () => { browser = await engine.launch(); });
after(async () => { await browser.close(); });

/* ---------- Helpers ---------- */

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function eventually(fn, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) {
    try { if (await fn()) return true; } catch (_) {}
    if (Date.now() > end) return false;
    await sleep(100);
  }
}

const LAYOUT = process.env.LAYOUT || "";
async function phone(errors, options = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ...options });
  if (LAYOUT) await ctx.addInitScript(l => { try { localStorage.setItem("panier-layout", l); } catch (_) {} }, LAYOUT);
  const page = await ctx.newPage();
  watch(page, errors);
  return { ctx, page };
}
function watch(page, errors) {
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => {
    // Being offline is expected in some tests: Chromium and Firefox each log it in their own words.
    // So is Firefox noting a live connection cut short when a test reloads the page.
    if (m.type() === "error" && !/ERR_INTERNET_DISCONNECTED|Failed to load resource|can.t establish a connection to the server|was interrupted while the page was loading/.test(m.text())) errors.push(m.text());
  });
}

// What a phone stores: its index of lists, and the list on screen, or last on screen.
const index = pg => pg.evaluate(() => JSON.parse(localStorage.getItem("panier2")));
const stored = pg => pg.evaluate(() => JSON.parse(localStorage.getItem("panier2:" + JSON.parse(localStorage.getItem("panier2")).open)));
const openKey = pg => pg.evaluate(() => { const ix = JSON.parse(localStorage.getItem("panier2")); return ix.lists.find(e => e.lid === ix.open).key; });

// A list made with the setup link opens with its name to type, as a plain sheet. The
// tests name it, and give it three sections, which most of them use: the one without a
// name, named, then two more, each written out as sections added on screen are.
async function started(pg) {
  await pg.locator("#list-name.editing").waitFor();
  const fr = (await pg.evaluate(() => document.documentElement.lang)) === "fr";
  await pg.keyboard.type(fr ? "Liste de courses" : "Shopping list");
  await pg.keyboard.press("Enter");
  await pg.evaluate(async names => {
    const store = await import("/store.js"), list = await import("/list.js");
    store.change(null, [["#ess", "name", names[0]],
      ["#look", "name", names[1]], ["#look", "color", "look"], ["#look", "pos", 2], ["#look", "deleted", false],
      ["#long", "name", names[2]], ["#long", "color", "long"], ["#long", "pos", 3], ["#long", "deleted", false]]);
    list.repaint();
  }, fr ? ["Essentiels", "À l’occasion", "À long terme"] : ["Essentials", "Look out for", "Long term"]);
  // Sent before anyone joins, so another phone has the sections from its first download.
  assert.ok(await eventually(() => pg.evaluate(async () => (await import("/store.js")).status().waiting === 0)), "the list's start is sent");
}

// Two phones sharing a new list: A creates it, B joins with the pairing link.
async function pair(options) {
  const errors = [];
  const A = await phone(errors, options), B = await phone(errors, options);
  await A.page.goto(BASE + "/#setup=" + SETUP.toLowerCase());
  await started(A.page);
  const key = await openKey(A.page);
  await B.page.goto(BASE + "/#k=" + key);
  await B.page.locator("#app").waitFor();
  // Each phone writes itself onto the list as it joins: sent before a test begins.
  for (const pg of [A.page, B.page]) assert.ok(await eventually(() => pg.evaluate(async () => (await import("/store.js")).status().waiting === 0)), "joined");
  return {
    A: A.ctx, B: B.ctx, a: A.page, b: B.page, key, errors,
    async close() {
      await A.ctx.close();
      await B.ctx.close();
      assert.deepEqual(errors, [], "no errors in the pages");
    },
  };
}

const add = async (pg, sec, text) => { await pg.fill("#add-" + sec, text); await pg.press("#add-" + sec, "Enter"); };
const section = (pg, name) => pg.locator(`#list .sec:has(.sec-name:text-is("${name}"))`);
const texts = (pg, name) => section(pg, name).locator(".items .text").allInnerTexts();
const names = pg => pg.locator("#list .sec-name").allInnerTexts();
// Ticked rows off screen aren't laid out (see app.css), so their text is read as written.
const ticked = async pg => (await pg.locator("#basket-list .text").allTextContents()).map(x => x.trim());
// An item by its whole text, including a quantity shown apart from the name.
const exactly = text => new RegExp("^\\s*" + text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$");
const item = (pg, text) => pg.locator("#list .item").filter({ has: pg.locator(".text", { hasText: exactly(text) }) });
const blur = pg => pg.evaluate(() => document.activeElement.blur());
// A colour as the screen shows it, [r, g, b], whatever notation the browser keeps it in;
// the page's paper; and a colour as the browser's bars are given it.
const shown = (pg, css) => pg.evaluate(css => { const c = document.createElement("canvas").getContext("2d"); c.fillStyle = css; c.fillRect(0, 0, 1, 1); return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3); }, css);
const paperOf = async pg => shown(pg, await pg.evaluate(() => getComputedStyle(document.body).backgroundColor));
const rgbText = c => `rgb(${c.join(",")})`;
const spread = c => Math.max(...c) - Math.min(...c); // how coloured, rather than grey
// History has caught up with what's shown, with no step left to take back (sheets.js): a
// reload or a link opened before then would be cut short by the step.
const settled = pg => eventually(() => pg.evaluate(() => !(history.state && Array.isArray(history.state.path) && history.state.path.length)));
async function offline(ctx, pg) { await ctx.setOffline(true); await pg.evaluate(() => dispatchEvent(new Event("offline"))); }
async function online(ctx, pg) { await ctx.setOffline(false); await pg.evaluate(() => dispatchEvent(new Event("online"))); }
// A section's own sheet, from its row in the list's settings, over them; renaming there,
// Enter closes it. Renaming, deleting and adding go back to the list after.
async function editSection(pg, name) {
  if (!(await pg.locator("#list-settings[open]").count())) await listSettings(pg);
  await pg.locator("#section-rows .sec-row").filter({ has: pg.locator(`span:first-child:text-is("${name}")`) }).click();
  await pg.locator("#section-sheet[open]").waitFor();
}
async function renameSection(pg, from, to) {
  await editSection(pg, from);
  await pg.fill("#section-rename", to);
  await pg.press("#section-rename", "Enter");
  await backToList(pg);
}
async function deleteSection(pg, name) {
  await editSection(pg, name);
  await pg.click("#section-delete");
  await backToList(pg);
}
async function addSection(pg, name) {
  await listSettings(pg);
  await pg.click("#section-add");
  await pg.fill("#section-rename", name);
  await pg.press("#section-rename", "Enter");
  await backToList(pg);
}

// A list's own settings, from Settings at the top right of the list, and back to it.
async function listSettings(pg) {
  await pg.click("#list-settings-open");
  await turned(pg);
  await pg.locator("#list-settings[open]").waitFor();
}
async function backToList(pg) {
  await pg.click("#list-settings-close");
  await turned(pg);
}
async function renameList(pg, to) {
  await listSettings(pg);
  await pg.fill("#list-rename", to);
  await pg.press("#list-rename", "Enter");
  await backToList(pg);
}
// The share sheet, from the list's settings; closed, it goes back to them, and then to the list.
async function share(pg) {
  await listSettings(pg);
  await pg.click("#pair-open");
}
async function unshare(pg) {
  await pg.click("#pair-close");
  await pg.locator("#list-settings[open]").waitFor();
  await backToList(pg);
}

// Sends changes to a list from page pg, as another phone with the list's key would: each
// change { d: its device, o: [[id, field, value, time], ...] }, encrypted as store.js does.
async function sendAs(pg, key, changes) {
  await pg.evaluate(async ([key, changes]) => {
    const enc = new TextEncoder(), raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
    const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits", "deriveKey"]);
    const p = info => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) });
    const bytes = b => String.fromCharCode(...new Uint8Array(b));
    const id = [...new Uint8Array(await crypto.subtle.deriveBits(p("panier list id"), base, 128))].map(x => x.toString(16).padStart(2, "0")).join("");
    const auth = btoa(bytes(await crypto.subtle.deriveBits(p("panier auth"), base, 256))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const k = await crypto.subtle.deriveKey(p("panier encryption"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const sealed = [];
    for (const c of changes) {
      const plain = enc.encode(JSON.stringify(c)), padded = new Uint8Array(Math.ceil((plain.length + 1) / 256) * 256).fill(0x20);
      padded.set(plain);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(id) }, k, padded));
      const out = new Uint8Array(12 + ct.length);
      out.set(iv);
      out.set(ct, 12);
      sealed.push(btoa(bytes(out)));
    }
    await fetch("/api/lists/" + id + "/changes", { method: "POST", headers: { Authorization: "Bearer " + auth, "Content-Type": "application/json" }, body: JSON.stringify({ changes: sealed }) });
  }, [key, changes]);
}

// Waits until nothing is gliding (see motion.js), so positions measured next are final.
const still = pg => pg.waitForFunction(() => !document.getAnimations().some(a => (a.id === "glide" || a.id === "fly") && a.playState === "running"));
// Waits until the page has turned between the lists page and a list (app.js), which
// changes what's shown a moment after the tap or the back gesture.
const turned = pg => pg.waitForFunction(() => !document.documentElement.dataset.turn);
// Waits until a new colour has spread over the page (motion.js), which it does a moment after the tap.
const dyed = pg => pg.waitForFunction(() => !("dye" in document.documentElement.dataset));

// Drags an item with the mouse to a point; returns before releasing if hold is set.
async function dragTo(pg, from, toY, { hold = false } = {}) {
  await still(pg);
  const box = await from.boundingBox();
  const x = box.x + 60, y = box.y + box.height / 2;
  await pg.mouse.move(x, y);
  await pg.mouse.down();
  await pg.mouse.move(x, y + 10);
  await still(pg);
  const target = typeof toY === "function" ? await toY() : toY;
  for (let i = 1; i <= 20; i++) {
    await pg.mouse.move(x, y + ((target - y) * i) / 20);
    await sleep(20);
  }
  await sleep(150);
  if (!hold) await pg.mouse.up();
}

/* ---------- Tests ---------- */

test("two phones share changes live", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk");
  await add(a, "ess", "Bread");
  await add(a, "look", "Ripe avocados");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk,Bread" && (await texts(b, "Look out for")).join() === "Ripe avocados"));

  await item(b, "Milk").locator(".boxcell").click();
  assert.ok(await eventually(async () => (await ticked(a)).includes("Milk")), "a tick reaches the other phone");

  await item(b, "Bread").locator(".text").click();
  await b.keyboard.press("End");
  await b.keyboard.type(" (sliced)");
  await b.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).includes("Bread (sliced)")), "a rename reaches the other phone");

  await item(a, "Ripe avocados").locator(".text").click();
  await a.locator(".item .bin").click();
  assert.ok(await eventually(async () => (await texts(b, "Look out for")).length === 0), "a delete reaches the other phone");
  assert.equal(await a.locator("#undo-what").innerText(), "Ripe avocados", "undo names what it would bring back");
  assert.equal(await a.locator("#redo").isVisible(), false, "redo only shows once something has been undone");
  await a.click("#undo");
  assert.ok(await eventually(async () => (await texts(b, "Look out for")).join() === "Ripe avocados"), "undo reaches the other phone");
  assert.equal(await a.locator("#undo-what").isVisible(), false);
  assert.equal(await a.locator("#redo").isVisible(), true, "and now redo can put the delete back");

  await share(a);
  assert.equal(await a.locator("#pair-title").innerText(), "Add someone", "named as the action that opens it");
  await unshare(a);

  assert.equal(await b.evaluate(() => typeof window.qrcode), "undefined", "the QR code library loads only for pairing");
  await share(b);
  assert.ok(await eventually(async () => (await b.locator("#qr svg").count()) === 1), "and draws the code when pairing opens");
  await unshare(b);
  assert.equal(await a.locator(".item .boxcell svg").count(), 0, "tick boxes draw their tick and grip in CSS");
  await t.close();
});

test("what the other phone changes is tinted where it is", async () => {
  const t = await pair();
  const { a, b } = t;
  const tinted = (pg, sel = "#list") => pg.locator(sel + " .item.flash .text").allInnerTexts();
  for (const x of ["Milk", "Bread", "Eggs"]) await add(a, "ess", x);
  await blur(a);
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk,Bread,Eggs"));
  assert.ok(await eventually(async () => (await tinted(b)).length > 0), "items the other phone adds are tinted");

  await item(b, "Eggs").locator(".chk").focus();
  await b.keyboard.press("Alt+ArrowUp");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Eggs,Bread"));
  await sleep(300);
  assert.deepEqual(await tinted(a), [], "a change of order alone isn't");
  await item(b, "Bread").locator(".boxcell").click();
  assert.ok(await eventually(async () => (await tinted(a, "#basket-list")).join() === "Bread"), "an item the other phone ticks is, in the ticked group");

  const C = await browser.newContext({ viewport: { width: 390, height: 844 } }), c = await C.newPage();
  await c.goto(BASE + "/#k=" + t.key);
  assert.ok(await eventually(async () => (await texts(c, "Essentials")).join() === "Milk,Eggs"));
  assert.deepEqual(await c.locator(".item.flash").allInnerTexts(), [], "a phone opening the list for the first time sees nothing tinted");
  await C.close();
  await t.close();
});

test("a link opened in a tab where the app is already open is followed", async () => {
  const errors = [];
  const { ctx, page: a } = await phone(errors);
  await a.goto(BASE + "/");
  await a.locator("#lists").waitFor();
  assert.ok(await a.locator("#setup-form").isVisible(), "the first time, the lists page asks for the setup code");
  await a.evaluate(c => { location.hash = "setup=" + c.toLowerCase(); }, SETUP); // pasted into the address bar
  await a.locator("#list-name.editing").waitFor();
  assert.ok(await a.locator("#app").isVisible(), "a setup link starts the list, named first");
  await ctx.close();
  assert.deepEqual(errors, []);
});

test("a link to another list adds it beside this one, and keeps what this one hasn't sent", async () => {
  const t = await pair();
  const { a, A } = t;
  await add(a, "ess", "Milk");
  await blur(a);
  const other = await browser.newContext(), o = await other.newPage();
  await o.goto(BASE + "/#setup=" + SETUP.toLowerCase());
  await started(o);
  await add(o, "ess", "Garden hose");
  await blur(o);
  assert.ok(await eventually(async () => { const st = await stored(o); return st && !st.outbox.length && Object.values(st.items).some(f => f.text && f.text[0] === "Garden hose"); }), "sent before that phone closes");
  const key2 = await openKey(o);
  await other.close();

  await a.goto("about:blank");
  await a.goto(BASE + "/#k=" + t.key);
  await a.locator("#app").waitFor();
  assert.equal((await index(a)).lists.length, 1, "its own link opens the list, and adds nothing");

  await offline(A, a);
  await add(a, "ess", "Bread");
  await blur(a);
  await a.goto("about:blank"); // a link opened from another app loads the page afresh
  await a.goto(BASE + "/#k=" + key2);
  await a.locator("#app").waitFor();
  await online(A, a);
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Garden hose", 10000), "the other list opens");
  assert.equal(await openKey(a), key2);
  assert.equal((await index(a)).lists.length, 2, "beside the first");
  await toLists(a);
  await a.locator("#lists").waitFor();
  assert.ok(await eventually(async () => (await a.locator(".sheet-name").allInnerTexts()).length === 2));
  await a.locator("#sheets .sheet-open").first().click(); await turned(a);
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Bread", 10000), "and the first still has what it hadn't sent");
  assert.ok(await eventually(async () => (await texts(t.b, "Essentials")).join() === "Milk,Bread", 10000), "which it now sends");
  await t.close();
});

test("an added item, a tick and a put-back each fit in one 256-byte block", async () => {
  const t = await pair();
  const { a, A } = t;
  await offline(A, a);
  await add(a, "ess", "Wholemeal bread");
  await item(a, "Wholemeal bread").locator(".boxcell").click();
  await sleep(1900);
  await add(a, "ess", "Wholemeal bread");
  await blur(a);
  assert.ok(await eventually(async () => (await stored(a)).outbox.length === 3));
  const sizes = (await stored(a)).outbox.map(c => new TextEncoder().encode(JSON.stringify(c)).length);
  assert.ok(sizes.every(n => n < 256), "sizes: " + sizes.join(", "));
  assert.deepEqual(await texts(a, "Essentials"), ["Wholemeal bread"]);
  await online(A, a);
  await a.click("#undo");
  assert.deepEqual(await ticked(a), ["Wholemeal bread"], "undoing the put-back ticks it again");
  await a.click("#undo");
  await a.click("#undo");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).length === 0 && (await ticked(a)).length === 0), "and undoing the add removes it");
  await t.close();
});

test("undo leaves the other phone's later change alone", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Bread");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).includes("Bread")));
  await item(a, "Bread").locator(".text").click();
  await a.keyboard.press("End");
  await a.keyboard.type(" (sliced)");
  await a.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).includes("Bread (sliced)")));
  await item(b, "Bread (sliced)").locator(".text").click();
  await b.keyboard.press("Control+A");
  await b.keyboard.type("Sourdough");
  await b.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).includes("Sourdough")));
  await a.click("#undo");
  await sleep(300);
  assert.deepEqual(await texts(a, "Essentials"), ["Sourdough"]);
  assert.match(await a.locator("#live").innerText(), /Nothing to undo: someone else already changed it/);
  await t.close();
});

test("changes made offline are sent later, the status says so, and the app opens offline", async () => {
  const t = await pair();
  const { a, b, A, B } = t;
  await offline(B, b);
  await add(b, "long", "Bike lights");
  await blur(b); // the status hides while you type, like undo
  assert.ok(await eventually(() => b.locator("#status").isVisible(), 4000), "the status appears");
  assert.equal(await b.locator("#status-text").innerText(), "Offline");
  await b.click("#status-pill");
  assert.match(await b.locator("#status-detail").innerText(), /1 change is saved on this phone, to be sent when you're back online/);
  assert.deepEqual(await texts(a, "Long term"), [], "nothing reaches the other phone yet");
  await online(B, b);
  assert.ok(await eventually(async () => (await texts(a, "Long term")).join() === "Bike lights", 10000), "sent when back online");
  assert.ok(await eventually(async () => !(await b.locator("#status").isVisible())), "the status goes away");

  await offline(A, a);
  await a.reload();
  await a.locator("#app").waitFor();
  assert.deepEqual(await texts(a, "Long term"), ["Bike lights"], "the app and list open offline");
  await online(A, a);
  await t.close();
});

// Fills the browser's storage for this phone to the last byte, with keys starting "junk".
const fillStorage = pg => pg.evaluate(() => {
  for (const len of [100000, 10000, 1000, 100, 10, 1]) {
    const s = "x".repeat(len);
    try { for (let i = 0; ; i++) localStorage.setItem("junk" + len + "-" + i, s); } catch (_) {}
  }
});
const holds = async (pg, text) => JSON.stringify(await stored(pg)).includes(text); // what the phone has saved of its open list

test("with the phone's storage full, the status says so rather than \"saved\", and what waited is saved once there's room", async () => {
  const t = await pair();
  const { b, B } = t;
  await fillStorage(b);
  await offline(B, b);
  await add(b, "long", "Bike lights for the winter, the bright ones that charge by USB");
  await blur(b);
  assert.ok(await eventually(() => b.locator("#status").isVisible(), 4000), "the status appears");
  assert.equal(await b.locator("#status-text").innerText(), "Phone storage full");
  await b.click("#status-pill");
  const detail = await b.locator("#status-detail").innerText();
  assert.match(detail, /lost if the app closes/);
  assert.doesNotMatch(detail, /saved on this phone/, "nothing claims to be saved");
  assert.equal(await holds(b, "Bike lights"), false, "it really isn't");
  await b.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("junk")) localStorage.removeItem(k); });
  await add(b, "long", "Pump"); // the next change finds room, and the list is written whole
  await blur(b);
  assert.ok(await eventually(() => holds(b, "Bike lights")), "what waited in memory is saved");
  assert.ok(await eventually(async () => (await b.locator("#status-text").innerText()) === "Offline"), "the status is back to being offline");
  await online(B, b);
  await t.close();
});

test("with the server not answering, the status says so and the change waits; it's sent once it answers", async () => {
  const t = await pair();
  const { a, b } = t;
  await b.route("**/api/**", r => r.abort());
  await add(b, "long", "Bike lights");
  await blur(b);
  assert.ok(await eventually(() => b.locator("#status").isVisible(), 6000), "the status appears");
  assert.equal(await b.locator("#status-text").innerText(), "Can't reach the server");
  await b.click("#status-pill");
  assert.match(await b.locator("#status-detail").innerText(), /1 change is saved on this phone, to be sent as soon as it answers/);
  await b.unroute("**/api/**");
  // The live connection isn't routed, so it stayed up; the app tries again when the connection changes.
  await b.evaluate(() => dispatchEvent(new Event("online")));
  assert.ok(await eventually(async () => (await texts(a, "Long term")).join() === "Bike lights", 10000), "sent once the server answers");
  await t.close();
});

test("a list the server has no room for says List full, and keeps the change on the phone", async () => {
  const t = await pair();
  const { b } = t;
  await b.route("**/api/lists/*/changes", r => (r.request().method() === "POST" ? r.fulfill({ status: 507, body: "this list is full\n" }) : r.continue()));
  await add(b, "long", "Bike lights");
  await blur(b);
  assert.ok(await eventually(() => b.locator("#status").isVisible(), 6000), "the status appears");
  assert.equal(await b.locator("#status-text").innerText(), "List full");
  await b.click("#status-pill");
  assert.match(await b.locator("#status-detail").innerText(), /no room left for this list\. 1 change is saved on this phone/);
  assert.ok(await eventually(() => holds(b, "Bike lights")), "kept on the phone");
  await t.close();
});

test("the server stores no item names", { skip: !process.env.STORE }, async () => {
  const t = await pair();
  const words = ["Camembert", "Baguette tradition", "Persil frais"];
  for (const w of words) await add(t.a, "ess", w);
  assert.ok(await eventually(async () => (await texts(t.b, "Essentials")).length === 3));
  await renameList(t.a, "Marché du samedi");
  words.push("Marché du samedi");
  assert.ok(await eventually(async () => (await t.b.locator("#list-name").innerText()) === "Marché du samedi"));
  const all = [];
  const walk = dir => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      try {
        if (statSync(p).isDirectory()) walk(p);
        else all.push(readFileSync(p));
      } catch (e) {
        if (e.code !== "ENOENT") throw e; // a database's temporary file, gone as it closed
      }
    }
  };
  walk(process.env.STORE);
  const blob = Buffer.concat(all);
  for (const w of words) assert.ok(!blob.includes(w), w + " must not appear on the server");
  await t.close();
});

test("sections can be renamed, added, and deleted, with what's left to tick in them after a question", async () => {
  const t = await pair();
  const { a, b } = t;
  assert.deepEqual(await names(a), ["Essentials", "Look out for", "Long term"]);
  await add(a, "long", "Bike lights");

  await renameSection(a, "Essentials", "Weekly");
  assert.ok(await eventually(async () => (await names(b))[0] === "Weekly"), "a rename reaches the other phone");
  await a.click("#undo");
  assert.ok(await eventually(async () => (await names(a))[0] === "Essentials" && (await names(b))[0] === "Essentials"), "undo restores the default name");

  await addSection(a, "Fruit & Veg");
  assert.deepEqual(await names(a), ["Essentials", "Look out for", "Long term", "Fruit & Veg"], "a section added in the list's settings goes at the end");
  await section(a, "Fruit & Veg").locator(".add-input").fill("Apples");
  await section(a, "Fruit & Veg").locator(".add-input").press("Enter");
  assert.ok(await eventually(async () => (await texts(b, "Fruit & Veg")).join() === "Apples"));

  await editSection(a, "Long term");
  assert.equal(await a.locator("#section-delete-what").innerText(), "With 1 item still to tick", "deleting says what's still to tick in it");
  await a.click("#section-delete");
  await a.locator("#confirm[open]").waitFor();
  assert.equal(await a.locator("#confirm-title").innerText(), "Delete “Long term”?", "and asks first");
  assert.equal(await a.locator("#confirm-text").innerText(), "“Bike lights” goes with it. Undo brings both back.", "naming what goes with it");
  assert.equal(await a.locator("#confirm-more").isVisible(), false, "a tap, not a hold: Undo brings it back");
  await a.click("#confirm-cancel");
  assert.equal(await a.locator("#section-sheet").evaluate(d => d.open), true, "Cancel goes back to its sheet");
  assert.ok((await names(a)).includes("Long term"), "with nothing deleted");
  await add(b, "long", "Pump");
  assert.ok(await eventually(async () => (await a.locator("#section-delete-what").innerText()) === "With 2 items still to tick"), "counting what the other phone adds");
  await a.click("#section-delete");
  assert.equal(await a.locator("#confirm-text").innerText(), "Its 2 items still to tick go with it. Undo brings them all back.");
  await a.click("#confirm-ok");
  assert.equal(await a.locator("dialog[open]:not(#list-settings)").count(), 0, "deleting closes the question and the sheet");
  assert.ok(await eventually(async () => !(await names(b)).includes("Long term")), "the section goes, on both phones");
  assert.deepEqual(await names(a), ["Essentials", "Look out for", "Fruit & Veg"]);
  assert.equal(await a.locator("#list .item", { hasText: /Bike lights|Pump/ }).count(), 0, "its items with it");
  assert.equal(await a.evaluate(() => document.activeElement.closest(".sec-row")?.firstChild.textContent), "Fruit & Veg", "the cursor goes to the section in its place, in the list's settings");
  await backToList(a);
  await a.click("#undo");
  assert.ok(await eventually(async () => (await texts(b, "Long term")).join() === "Bike lights,Pump"), "one Undo brings it all back");

  await listSettings(a);
  await a.click("#section-add");
  assert.equal(await a.evaluate(() => document.activeElement.id), "section-rename", "Add a section opens a sheet for it, keyboard up");
  assert.equal(await a.locator("#section-name-label").innerText(), "Name");
  assert.equal(await a.locator("#section-delete").isVisible(), false, "with nothing to delete yet");
  await a.keyboard.press("Escape");
  assert.equal(await a.locator("#section-rows .sec-row").count(), 4, "left without a name, nothing is made");
  await a.click("#section-add");
  await a.click('#section-colours .swatch[aria-label="Plum"]');
  await a.fill("#section-rename", "Temp");
  await a.keyboard.press("Escape");
  assert.ok(await eventually(async () => (await names(b)).includes("Temp")), "named, it's made as the sheet closes");
  assert.equal(await section(a, "Temp").getAttribute("data-color"), "plum", "in the colour chosen");
  await editSection(a, "Temp");
  assert.equal(await a.locator("#section-delete-what").innerText(), "Undo brings it back");
  await a.click("#section-delete");
  assert.equal(await a.locator("#section-sheet").evaluate(d => d.open), false, "with nothing to tick in it, deleting asks nothing and closes its sheet");
  assert.equal(await a.locator("#confirm").evaluate(d => d.open), false);
  assert.ok(await eventually(async () => !(await names(b)).includes("Temp")), "deleting reaches the other phone");
  await backToList(a);
  await a.click("#undo");
  assert.ok(await eventually(async () => (await names(b)).includes("Temp")), "undo brings it back");
  await t.close();
});

test("the list has a name, at the top, between the way back and its settings, where it's renamed", async () => {
  const t = await pair();
  const { a, b } = t;
  assert.equal(await a.locator("#list-name").innerText(), "Shopping list", "named as it started");
  assert.equal(await a.title(), "Shopping list");
  const font = await a.locator("#list-name").evaluate(el => getComputedStyle(el).fontSize);
  assert.equal(font, LAYOUT === "compact" ? "20px" : "26px", "the size of a page title");
  const back = await a.locator("#lists-open").boundingBox(), name = await a.locator("#list-name").boundingBox(), set = await a.locator("#list-settings-open").boundingBox();
  assert.ok(back.x + back.width <= name.x && name.x + name.width <= set.x, "the arrow back, the name, then Settings, in a row");
  assert.ok(Math.abs(back.y + back.height / 2 - (set.y + set.height / 2)) < 2, "level with each other");
  assert.equal(await a.getAttribute("#lists-open", "aria-label"), "Lists", "the arrow says where it goes");
  await a.click("#list-name");
  assert.equal(await a.locator("#list-name.editing").count(), 0, "the name itself isn't a button");

  await renameList(a, "Courses");
  assert.equal(await a.locator("#list-name").innerText(), "Courses");
  assert.ok(await eventually(async () => (await b.locator("#list-name").innerText()) === "Courses"), "both phones see the new name");
  assert.equal(await b.title(), "Courses");
  assert.equal(await a.getAttribute("#undo", "aria-label"), "Undo renaming the list “Shopping list”");

  await listSettings(a);
  assert.equal(await a.getAttribute("#list-settings-close", "aria-label"), "Courses", "back to the list, by its name");
  assert.match(await a.locator("#list-size").innerText(), /^\d+ (bytes|KB) on this phone\.$/, "the room it takes here");
  assert.equal(await a.locator("#delete-here-name").innerText(), "Delete from this phone", "someone else has it: from this phone,");
  assert.equal(await a.locator("#delete-all").isVisible(), true, "or for everyone");
  await a.fill("#list-rename", "Groceries");
  assert.equal(await a.title(), "Groceries", "the list's name, too, shows as it's typed");
  assert.equal(await b.title(), "Courses", "and reaches the other phone once kept");
  await a.fill("#list-rename", "");
  assert.equal(await a.title(), "Courses", "emptied, it shows the name it had");
  await a.press("#list-rename", "Enter");
  assert.equal(await a.inputValue("#list-rename"), "Courses", "an emptied name goes back to the old one");
  await a.keyboard.press("Escape");
  await turned(a);
  assert.equal(await a.locator("#list-settings").evaluate(d => d.open), false, "Escape goes back to the list");
  assert.equal(await a.locator("#list-name").innerText(), "Courses");

  await a.click("#undo");
  assert.ok(await eventually(async () => (await b.locator("#list-name").innerText()) === "Shopping list"), "undo brings the first name back");
  await t.close();
});

test("the list's colour, chosen in its settings, tints the paper on both phones", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk");
  await blur(a);
  const page = async pg => [await pg.evaluate(() => document.documentElement.dataset.list || "white"), await paperOf(pg)];
  const [first, plain] = await page(a);
  assert.equal(first, "white", "white to start with");
  assert.ok(Math.min(...plain) > 240 && spread(plain) < 10, "plain paper, barely warm: " + plain);
  await listSettings(a);
  const swatches = a.locator("#list-colours .swatch");
  assert.deepEqual(await swatches.evaluateAll(s => s.map(x => x.getAttribute("aria-label"))), ["White", "Green", "Teal", "Blue", "Indigo", "Plum", "Rose", "Amber", "Olive"], "white, then the section colours but ink");
  assert.equal(await swatches.first().getAttribute("aria-pressed"), "true");
  await swatches.nth(2).click(); await dyed(a);
  const [list, bg] = await page(a);
  assert.equal(list, "teal");
  assert.ok(spread(bg) > 10 && bg[2] > bg[0], "the paper is dyed with it at once: " + bg);
  assert.equal(await a.locator("#list-settings").evaluate(d => d.open), true, "while its settings stay open, on the same paper");
  assert.deepEqual(await shown(a, await a.locator("#list-settings").evaluate(d => getComputedStyle(d).backgroundColor)), bg);
  assert.equal(await a.getAttribute('meta[name="theme-color"]', "content"), rgbText(bg), "the browser's bars take the paper's colour");
  await backToList(a);
  assert.ok(await eventually(async () => (await page(b))[0] === "teal"), "the other phone's paper too");
  assert.equal(await a.getAttribute("#undo", "aria-label"), "Undo changing the colour of “Shopping list”");
  await a.click("#undo");
  assert.ok(await eventually(async () => (await page(b))[0] === "white"), "undo brings white back, on both phones");
  await a.click("#redo");
  assert.ok(await eventually(async () => (await page(b))[0] === "teal"));

  // In the list's settings, what the other phone does leaves the cursor on the colours,
  // which change when the colour does.
  await listSettings(a);
  await swatches.nth(3).focus();
  await add(b, "ess", "Eggs");
  await a.locator("#list .item", { hasText: "Eggs" }).waitFor({ state: "attached" });
  assert.equal(await a.evaluate(() => document.activeElement.getAttribute("aria-label")), "Blue", "the cursor stays where it was");
  await listSettings(b);
  await b.locator("#list-colours .swatch").nth(6).click();
  assert.ok(await eventually(async () => (await swatches.nth(6).getAttribute("aria-pressed")) === "true"), "Rose, chosen on the other phone");
  await backToList(b);
  await swatches.nth(2).click(); await dyed(a);
  await backToList(a);

  // Opening the app again, the paper is tinted before anything is drawn.
  await t.A.addInitScript(() => document.addEventListener("DOMContentLoaded", () => { window.firstList = document.documentElement.dataset.list; }));
  await a.reload();
  await a.locator("#app").waitFor();
  assert.equal(await a.evaluate(() => window.firstList), "teal");
  await toLists(a);
  await a.fill("#new-list", "Market");
  await a.press("#new-list", "Enter");
  await a.locator("#app").waitFor();
  await a.reload();
  await a.locator("#app").waitFor();
  assert.equal(await a.evaluate(() => window.firstList), undefined, "a white list opened after a coloured one starts white");
  await t.close();
});

test("a section deleted on one phone while the other adds to it stays", async () => {
  const t = await pair();
  const { a, b, B } = t;
  await addSection(a, "Temp");
  assert.ok(await eventually(async () => (await names(b)).includes("Temp")));
  await offline(B, b);
  const field = section(b, "Temp").locator(".add-input");
  await field.fill("Batteries");
  await field.press("Enter");
  await deleteSection(a, "Temp");
  await online(B, b);
  assert.ok(await eventually(async () => (await texts(a, "Temp")).join() === "Batteries" && (await texts(b, "Temp")).join() === "Batteries", 10000));
  await t.close();
});

test("dragging an item onto the drop zone, under the ticked group's heading, ticks it", async () => {
  const t = await pair();
  const { a, b } = t;
  for (const w of ["Milk", "Bread", "Eggs"]) await add(a, "ess", w);
  await blur(a);
  await sleep(300);
  assert.equal(await a.locator("#basket").isVisible(), false, "nothing is ticked yet");
  await dragTo(a, item(a, "Bread"), async () => {
    const z = await a.locator("#tick-drop").boundingBox();
    return z.y + z.height / 2;
  }, { hold: true });
  const head = await a.locator(".basket-head").boundingBox(), zone = await a.locator("#tick-drop").boundingBox();
  assert.ok(head && zone.y >= head.y + head.height, "during the drag, the heading shows with the zone under it");
  assert.equal(await a.locator(".ghost.done").count(), 1, "the item shows as ticked over the zone");
  assert.equal(await a.locator("#tick-drop.over").count(), 1);
  await a.mouse.up();
  assert.ok(await eventually(async () => (await ticked(a)).includes("Bread")));
  assert.deepEqual(await texts(a, "Essentials"), ["Milk", "Eggs"]);
  assert.ok(!(await a.locator("#tick-drop").isVisible()), "the zone hides again");
  assert.ok(await eventually(async () => (await ticked(b)).includes("Bread")));
  await t.close();
});

test("an item dropped back where it started shows again", async () => {
  const t = await pair();
  const { a } = t;
  for (const w of ["Milk", "Bread", "Eggs"]) await add(a, "ess", w);
  await blur(a);
  await still(a);
  const box = await item(a, "Bread").boundingBox();
  await dragTo(a, item(a, "Bread"), box.y + 80, { hold: true }); // away, past Eggs
  const start = box.y + box.height / 2 - 12; // inside its original slot
  for (let i = 1; i <= 10; i++) { await a.mouse.move(box.x + 60, box.y + 80 + ((start - box.y - 80) * i) / 10); await sleep(20); }
  await sleep(150);
  await a.mouse.up();
  await sleep(300);
  assert.deepEqual(await texts(a, "Essentials"), ["Milk", "Bread", "Eggs"]);
  assert.equal(await a.locator(".item.placeholder").count(), 0, "no item is left as an empty slot");
  assert.ok(await item(a, "Bread").locator(".text").isVisible());
  await t.close();
});

test("unticking an item from a deleted section puts it in the first section", async () => {
  const t = await pair();
  const { a } = t;
  await addSection(a, "Fruit & Veg");
  await section(a, "Fruit & Veg").locator(".add-input").fill("Apples");
  await section(a, "Fruit & Veg").locator(".add-input").press("Enter");
  await blur(a);
  await item(a, "Apples").locator(".boxcell").click();
  await sleep(1900);
  await deleteSection(a, "Fruit & Veg");
  await a.locator('#basket-list .item:has(.words:text-is("Apples")) .boxcell').click();
  await sleep(400);
  assert.ok((await texts(a, "Essentials")).includes("Apples"));
  assert.ok(!(await names(a)).includes("Fruit & Veg"));
  await t.close();
});

test("items hold 300 characters, a few sentences", async () => {
  const t = await pair();
  const long = "Ask at the pharmacy whether the eye drops come in single doses, and if they do, take the box of twenty rather than the bottle, which only keeps a month once opened; the blue box, not the green one, with the receipt for the insurance, and ask whether the same drops come without preservative for next time, please";
  await add(t.a, "ess", long + " and more");
  const cut = long.slice(0, 300).trim(), text = item(t.a, cut).locator(".text");
  assert.equal(await text.innerText(), cut, "the first 300 characters");
  const lines = await text.evaluate(el => { const c = getComputedStyle(el); return Math.round((el.getBoundingClientRect().height - parseFloat(c.paddingTop) - parseFloat(c.paddingBottom)) / parseFloat(c.lineHeight)); });
  assert.ok(lines >= 6 && lines <= 9, "about eight lines on a phone: " + lines);
  await t.close();
});

test("leaving the Add item field adds the item, and the tap still works", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk");
  await add(a, "ess", "Bread");
  await item(a, "Bread").locator(".boxcell").click();
  await sleep(1900);

  await a.fill("#add-ess", "Lemons");
  assert.ok(await a.locator('.sec[data-sec="ess"] .add-x').isVisible(), "typing shows the cross");
  assert.ok(await a.locator('.sec[data-sec="ess"] .add-plus svg').isVisible(), "and the plus stays");
  await item(a, "Milk").locator(".boxcell").click();
  await sleep(500);
  assert.ok((await texts(a, "Essentials")).includes("Lemons"), "leaving adds the item");
  assert.ok(await item(a, "Milk").locator(".chk").isChecked(), "the tap that left the field still ticks Milk");
  assert.equal(await a.inputValue("#add-ess"), "");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).includes("Lemons")));

  await a.fill("#add-ess", "bread");
  await blur(a);
  await sleep(400);
  assert.deepEqual((await texts(a, "Essentials")).filter(x => x.toLowerCase() === "bread"), ["bread"], "a name ticked before brings that item back, as typed");
  assert.ok(!(await ticked(a)).includes("Bread"), "rather than adding a copy");

  await a.fill("#add-look", "LEMONS"); // not Milk, which was ticked a moment ago and is about to leave for the ticked group
  await blur(a);
  await sleep(400);
  const all = (await a.locator("#list .items .text").allInnerTexts()).map(x => x.toLowerCase());
  assert.equal(all.filter(x => x === "lemons").length, 1, "a duplicate adds nothing");
  assert.equal(await a.inputValue("#add-look"), "");
  await t.close();
});

test("tapping an item to edit it while typing a new one shows the new one at once, and the tapped item stays put", async () => {
  const t = await pair();
  const { a } = t;
  await add(a, "ess", "Milk");
  await add(a, "look", "Ripe avocados");
  for (const w of ["Bike lights", "Picture frame", "Doormat", "Light bulbs", "Batteries", "Hose", "Paint", "Rope"]) await add(a, "long", w);
  await blur(a);
  await still(a);
  await a.fill("#add-ess", "Lemons"); // a page longer than the screen, so it can scroll to keep things in place
  const avocados = section(a, "Look out for").locator(".items .text");
  const was = (await avocados.boundingBox()).y;
  await avocados.click();
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Lemons", 1000), "Lemons shows right away");
  assert.equal(await a.locator(".text.editing").innerText(), "Ripe avocados", "while Ripe avocados is being edited");
  assert.ok(Math.abs((await avocados.boundingBox()).y - was) < 1, "which stays where it was tapped, though Lemons landed above it");
  await a.keyboard.press("End");
  await a.keyboard.type(" (soft)");
  await a.keyboard.press("Enter");
  assert.deepEqual(await texts(a, "Look out for"), ["Ripe avocados (soft)"], "and the edit carries on as usual");
  await t.close();
});

test("the plus adds a new item and the cross throws it away, with a finger; Escape too", async () => {
  const t = await pair(ENGINE === "firefox" ? { hasTouch: true } : { hasTouch: true, isMobile: true });
  const { a, b } = t;
  const x = a.locator('.sec[data-sec="ess"] .add-x');
  assert.equal(await x.isVisible(), false, "no cross before typing");
  await a.locator("#add-ess").tap();
  await a.keyboard.type("Bananas");
  assert.ok(await x.isVisible(), "a cross once something is typed");
  assert.ok((await a.locator("#add-ess").boundingBox()).width > 200, "and the field keeps its width");
  const end = await a.locator('.sec[data-sec="ess"] .add').evaluate(el => el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight)), xb = await x.boundingBox();
  assert.ok(xb.height >= 44 && Math.abs(xb.x + xb.width - end) < 1, "at the end of the row, big enough to tap");
  await x.tap();
  assert.equal(await a.inputValue("#add-ess"), "", "the text goes");
  assert.equal(await a.evaluate(() => document.activeElement.id), "add-ess", "the cursor stays, for the next one");
  assert.equal(await x.isVisible(), false);

  await a.keyboard.type("Pears");
  await a.keyboard.press("Escape");
  assert.equal(await a.inputValue("#add-ess"), "", "Escape throws it away too");

  await a.keyboard.type("Apples");
  await a.locator('.sec[data-sec="ess"] .add-plus').tap();
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Apples"), "the plus adds it, like Enter");
  assert.equal(await a.evaluate(() => document.activeElement.id), "add-ess", "and the cursor stays for the next one");
  await a.keyboard.type("Pears");
  await a.keyboard.press("Escape");
  assert.equal(await a.inputValue("#add-ess"), "", "Escape throws it away too");
  await blur(a);
  await sleep(500);
  assert.deepEqual(await texts(a, "Essentials"), ["Apples"], "nothing else was added");
  await add(a, "ess", "Milk");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Apples,Milk"), "the other phone only ever gets those two");

  await blur(a);
  await a.locator('.sec[data-sec="look"] .add-plus').tap();
  assert.equal(await a.evaluate(() => document.activeElement.id), "add-look", "with nothing typed, the plus opens the field");
  await t.close();
});

test("text left in the field when the app closes is added next time", async () => {
  const t = await pair();
  const { A, b } = t;
  let a = t.a;
  await a.fill("#add-long", "Coffee filters");
  assert.match(await a.evaluate(() => localStorage.getItem("panier2-drafts:" + JSON.parse(localStorage.getItem("panier2")).open)), /Coffee filters/, "kept for this list");
  await A.setOffline(true);
  const next = await A.newPage();
  watch(next, t.errors);
  await a.close();
  a = next;
  await a.goto(BASE + "/");
  await a.locator("#app").waitFor();
  assert.deepEqual(await texts(a, "Long term"), ["Coffee filters"]);
  await online(A, a);
  assert.ok(await eventually(async () => (await texts(b, "Long term")).join() === "Coffee filters", 10000));
  await t.close();
});

const clearText = async pg => { await pg.keyboard.press("Control+A"); await pg.keyboard.press("Backspace"); };
const editing = pg => pg.evaluate(() => {
  const el = document.activeElement, sel = getSelection();
  return { editing: el.isContentEditable, text: el.textContent, at: sel.focusOffset };
});

test("clearing an item's text deletes it, and the tap that left it still works", async () => {
  const t = await pair();
  const { a, b } = t;
  for (const x of ["Milk", "Eggs", "Bread"]) await add(a, "ess", x);
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).length === 3));

  await item(a, "Milk").locator(".text").click();
  await clearText(a);
  await a.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Eggs,Bread"), "an emptied item is deleted");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Eggs,Bread"), "the delete reaches the other phone");
  await a.click("#undo");
  assert.deepEqual(await texts(a, "Essentials"), ["Milk", "Eggs", "Bread"], "undo brings it back");

  await item(a, "Milk").locator(".text").click();
  await clearText(a);
  await a.evaluate(() => { document.hasFocus = () => false; document.activeElement.blur(); delete document.hasFocus; });
  await sleep(200);
  assert.deepEqual(await texts(a, "Essentials"), ["Milk", "Eggs", "Bread"], "switching apps with the text cleared keeps the item");

  await item(a, "Eggs").locator(".text").click();
  await clearText(a);
  await item(a, "Bread").locator(".boxcell").click();
  await sleep(300);
  assert.ok(await item(a, "Bread").locator(".chk").isChecked(), "the tap that left it still ticks Bread");
  await sleep(1900);
  assert.deepEqual(await texts(a, "Essentials"), ["Milk"]);
  assert.deepEqual(await ticked(a), ["Bread"]);

  await add(a, "ess", "Butter");
  await item(a, "Milk").locator(".text").click();
  await clearText(a);
  await item(a, "Butter").locator(".text").click();
  assert.equal((await editing(a)).text, "Butter", "the tap that left it starts editing Butter");
  await a.keyboard.press("End");
  await a.keyboard.type(" (salted)");
  await a.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Butter (salted)"), "Milk goes once the edit ends");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Butter (salted)"));
  await t.close();
});

test("Enter in the middle of an item splits it in two", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk eggs");
  await add(a, "ess", "Bread");
  await item(a, "Milk eggs").locator(".text").click();
  await a.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await a.keyboard.press("ArrowRight");
  await a.keyboard.press("Enter");
  assert.deepEqual(await texts(a, "Essentials"), ["Milk", "eggs", "Bread"]);
  assert.deepEqual(await editing(a), { editing: true, text: "eggs", at: 0 }, "the cursor is at the start of the second part");
  await a.keyboard.type("Free-range ");
  await blur(a);
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Free-range eggs,Bread"));
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk,Free-range eggs,Bread"), "both parts reach the other phone");

  await a.click("#undo"); // the edit after splitting
  await a.click("#undo"); // the split
  assert.deepEqual(await texts(a, "Essentials"), ["Milk eggs", "Bread"], "one undo joins the parts again");

  await item(a, "Bread").locator(".text").click();
  await a.keyboard.press("End");
  await a.keyboard.press("Enter");
  assert.deepEqual(await texts(a, "Essentials"), ["Milk eggs", "Bread"], "Enter at the end only finishes editing");
  assert.equal((await editing(a)).editing, false);

  await item(a, "Milk eggs").locator(".text").click();
  await a.keyboard.press("End");
  await a.keyboard.type(" bread");
  for (let i = 0; i < 5; i++) await a.keyboard.press("ArrowLeft");
  await a.keyboard.press("Enter");
  assert.deepEqual(await texts(a, "Essentials"), ["Milk eggs", "Bread"], "a part already on the list isn't added twice");
  await t.close();
});

test("a × on a suggestion removes that item for good", async () => {
  const t = await pair();
  const { a, b } = t;
  for (const x of ["Mlik", "Milk", "Mild cheese"]) {
    await add(a, "ess", x);
    await item(a, x).locator(".boxcell").click();
  }
  await sleep(1900);
  assert.ok(await eventually(async () => (await ticked(b)).length === 3));

  await a.fill("#add-ess", "m");
  assert.equal(await a.locator("#sug-ess").isHidden(), true, "one letter suggests nothing");
  await a.fill("#add-ess", "mi");
  assert.deepEqual(await a.locator("#sug-ess .t").allInnerTexts(), ["Mild cheese", "Milk"], "two letters do");
  await a.fill("#add-ess", "mli");
  assert.deepEqual(await a.locator("#sug-ess .t").allInnerTexts(), ["Mlik"]);
  await a.locator("#sug-ess .sug-x").first().click();
  assert.equal(await a.locator("#sug-ess").isHidden(), true, "the suggestion goes");
  assert.equal(await a.evaluate(() => document.activeElement.id), "add-ess", "the cursor stays in the field");
  assert.equal(await a.inputValue("#add-ess"), "mli");
  assert.deepEqual(await ticked(a), ["Mild cheese", "Milk"]);
  assert.ok(await eventually(async () => (await ticked(b)).join() === "Mild cheese,Milk"), "it goes on the other phone too");

  await a.fill("#add-ess", "mil");
  assert.deepEqual(await a.locator("#sug-ess .t").allInnerTexts(), ["Mild cheese", "Milk"]);
  await a.keyboard.press("ArrowDown");
  await a.keyboard.press("ArrowRight");
  assert.equal(await a.getAttribute("#add-ess", "aria-activedescendant"), "sug-ess-0-x");
  await a.keyboard.press("Enter");
  assert.deepEqual(await a.locator("#sug-ess .t").allInnerTexts(), ["Milk"], "the keyboard can remove one too");

  await a.fill("#add-ess", "");
  await blur(a);
  await a.click("#undo");
  assert.deepEqual(await ticked(a), ["Mild cheese", "Milk"], "undo brings it back");
  await t.close();
});

// With a finger, a field is left only once it lifts, just before the tap itself.
test("on a touch screen, the tap that leaves an item still lands", async () => {
  const t = await pair(ENGINE === "firefox" ? { hasTouch: true } : { hasTouch: true, isMobile: true });
  const { a, b } = t;
  for (const x of ["Milk", "Eggs", "Bread", "Tea"]) await add(a, "ess", x);
  await blur(a);

  await item(a, "Eggs").locator(".text").tap();
  await clearText(a);
  await item(a, "Bread").locator(".boxcell").tap();
  await sleep(300);
  assert.ok(await item(a, "Bread").locator(".chk").isChecked(), "after clearing an item, the tap ticks Bread");
  assert.equal(await item(a, "Eggs").count(), 0);

  await item(a, "Milk").locator(".text").tap();
  await a.keyboard.press("End");
  await a.keyboard.type(" (oat)");
  await item(a, "Tea").locator(".text").tap();
  assert.equal((await editing(a)).text, "Tea", "after renaming an item, the tap edits Tea");
  await a.keyboard.press("Escape");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).includes("Milk (oat)")));
  await t.close();
});

test("Backspace at the start of an item joins it to the one above", async () => {
  const t = await pair();
  const { a, b } = t;
  const now = () => texts(a, "Essentials");
  const splitAt = async (text, n) => {
    await item(a, text).locator(".text").click();
    await a.keyboard.press("Home");
    for (let i = 0; i < n; i++) await a.keyboard.press("ArrowRight");
    await a.keyboard.press("Enter");
  };
  await add(a, "ess", "Milk eggs");
  await add(a, "ess", "Bread");
  await blur(a);

  await splitAt("Milk eggs", 5);
  assert.deepEqual(await now(), ["Milk", "eggs", "Bread"]);
  await a.keyboard.press("Backspace");
  assert.deepEqual(await now(), ["Milk eggs", "Bread"], "right after a split, Backspace undoes it");
  assert.deepEqual(await editing(a), { editing: true, text: "Milk eggs", at: 5 }, "the cursor is where the parts meet");
  await blur(a);
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk eggs,Bread"));

  await splitAt("Bread", 3);
  assert.deepEqual(await now(), ["Milk eggs", "Bre", "ad"]);
  await a.evaluate(() => document.activeElement.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true })));
  assert.deepEqual(await now(), ["Milk eggs", "Bread"], "a word split in the middle joins without a space, also from a phone keyboard");
  await blur(a);

  await item(a, "Bread").locator(".text").click();
  await clearText(a);
  await a.keyboard.press("Backspace");
  assert.deepEqual(await now(), ["Milk eggs"], "Backspace in an emptied item deletes it");
  assert.deepEqual(await editing(a), { editing: true, text: "Milk eggs", at: 9 }, "and moves to the end of the one above");
  await a.keyboard.press("Home");
  await a.keyboard.press("Backspace");
  assert.deepEqual(await now(), ["Milk eggs"], "the first item has nothing to join");
  assert.equal((await editing(a)).editing, true);
  await blur(a);

  await a.click("#undo");
  assert.deepEqual(await now(), ["Milk eggs", "Bread"], "undo brings the deleted item back");
  await t.close();
});

test("a ticked item dragged into a section goes back on the list there", async () => {
  const t = await pair();
  const { a, b } = t;
  for (const w of ["Milk", "Bread", "Eggs"]) await add(a, "ess", w);
  await blur(a);
  await item(a, "Bread").locator(".boxcell").click();
  await sleep(1900);
  assert.deepEqual(await ticked(a), ["Bread"]);
  const bread = () => a.locator('#basket-list .item:has(.words:text-is("Bread"))');
  const belowMilk = async () => { const m = await item(a, "Milk").boundingBox(); return m.y + m.height - 4; };

  await dragTo(a, bread(), belowMilk, { hold: true });
  assert.equal(await a.locator(".ghost.done").count(), 0, "over a section, it shows unticked");
  assert.equal(await a.locator("#tick-drop").isVisible(), false, "no drop zone for an item already ticked");
  await a.mouse.up();
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Bread,Eggs"), "it lands where it was dropped");
  assert.equal(await item(a, "Bread").locator(".chk").isChecked(), false);
  assert.deepEqual(await ticked(a), []);
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk,Bread,Eggs"), "the other phone sees it");

  await a.click("#undo");
  assert.ok(await eventually(async () => (await ticked(a)).join() === "Bread"), "undo ticks it again");
  await still(a);
  const home = await bread().boundingBox();
  await dragTo(a, bread(), belowMilk, { hold: true });
  for (let i = 1; i <= 10; i++) { await a.mouse.move(home.x + 60, home.y + home.height / 2); await sleep(20); }
  await sleep(150);
  assert.equal(await a.locator(".ghost.done").count(), 1, "back over the ticked group, it shows ticked");
  await a.mouse.up();
  assert.ok(await eventually(async () => (await a.locator(".item.placeholder, .ghost, .flying").count()) === 0), "nothing is left behind once it lands");
  assert.deepEqual(await ticked(a), ["Bread"], "dropped there, it stays ticked");
  assert.deepEqual(await texts(a, "Essentials"), ["Milk", "Eggs"]);
  await t.close();
});

test("ticked items slide into the ticked group, and taps land meanwhile", async () => {
  const t = await pair();
  const { a } = t;
  for (const w of ["Milk", "Bread", "Eggs"]) await add(a, "ess", w);
  await blur(a);
  await still(a);
  await item(a, "Eggs").locator(".boxcell").click();
  const milk = await item(a, "Milk").locator(".boxcell").boundingBox();
  assert.ok(await eventually(async () => (await a.locator(".flying").count()) === 1, 3000), "Eggs flies to the ticked group");
  await a.mouse.click(milk.x + milk.width / 2, milk.y + milk.height / 2);
  assert.equal(await item(a, "Milk").locator(".chk").isChecked(), true, "a tap during the motion ticks Milk");
  assert.ok(await eventually(async () => (await a.locator(".flying").count()) === 0 && (await ticked(a)).join() === "Eggs"));
  assert.ok(await eventually(async () => (await ticked(a)).join() === "Milk,Eggs", 4000));
  assert.equal(await a.locator("#basket-toggle").innerText(), "2 ticked", "the group's heading says what it holds");
  await t.close();
});

test("a tick redraws only that item, which keeps the cursor all the way to the ticked group and back", async () => {
  const t = await pair();
  const { a } = t;
  for (const w of ["Milk", "Bread"]) await add(a, "ess", w);
  await blur(a);
  await still(a);
  // Each row is marked, to tell whether it's still the same one afterwards.
  await a.evaluate(() => document.querySelectorAll("#list .item").forEach(li => { li.mark = li.textContent; }));
  const marks = () => a.evaluate(() => [...document.querySelectorAll("#list .item, #basket-list .item")].map(li => li.mark || "new"));
  const cursor = () => a.evaluate(() => { const li = document.activeElement.closest(".item"); return li && li.mark + (li.closest("#basket-list") ? ", ticked" : ""); });
  await item(a, "Milk").locator(".chk").focus();
  await a.keyboard.press("Space");
  assert.deepEqual(await marks(), ["Milk", "Bread"], "ticked, Milk stays put for a moment, and no row is redrawn");
  assert.equal(await cursor(), "Milk", "the cursor stays on Milk");
  assert.ok(await eventually(async () => (await ticked(a)).join() === "Milk"));
  await still(a);
  assert.equal(await a.locator(".flying").count(), 0, "the copy that flew is gone");
  assert.deepEqual(await marks(), ["Bread", "Milk"], "Milk's own row moved to the ticked group");
  assert.equal(await cursor(), "Milk, ticked", "and took the cursor with it");
  await a.keyboard.press("Space");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Bread,Milk"));
  await still(a);
  assert.deepEqual(await marks(), ["Bread", "Milk"], "unticked, it comes back, still the same row");
  assert.equal(await cursor(), "Milk", "with the cursor");
  await t.close();
});

test("opening the app, or coming back to it, with nothing new writes nothing", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk");
  await blur(a);
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk"));
  await sleep(800); // sent, and saved
  await t.A.addInitScript(() => {
    window.writes = 0;
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { if (k.startsWith("panier2")) window.writes++; return set.call(this, k, v); };
  });
  const caughtUp = () => a.waitForResponse(r => r.url().includes("/changes?since="));
  let pulled = caughtUp();
  await a.reload();
  await pulled;
  await sleep(800);
  assert.equal(await a.evaluate(() => window.writes), 0, "opened: it checked for news, found none, wrote nothing");
  pulled = caughtUp();
  await a.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); // back from another app
  await pulled;
  await sleep(800);
  assert.equal(await a.evaluate(() => window.writes), 0, "the same when coming back to it");
  await add(b, "ess", "Bread");
  await blur(b);
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Bread"));
  assert.ok(await eventually(() => a.evaluate(() => window.writes > 0)), "news is written down");
  await t.close();
});

test("out of sight, the app stops listening; back on screen, it catches up and listens again", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(b, "ess", "Milk");
  await blur(b);
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk"), "live while on screen");
  const sockets = [];
  a.on("websocket", ws => sockets.push(ws));
  const show = visible => a.evaluate(v => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => !v });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (v ? "visible" : "hidden") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visible);
  await show(false); // another app, or the screen locked
  await add(b, "ess", "Bread");
  await blur(b);
  await sleep(2500);
  assert.deepEqual(await texts(a, "Essentials"), ["Milk"], "nothing comes in while it's put away");
  assert.equal(sockets.length, 0, "nor does it reconnect");
  await show(true);
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Bread", 3000), "back, it catches up");
  assert.ok(await eventually(async () => sockets.length === 1), "and listens again");
  await add(b, "ess", "Eggs");
  await blur(b);
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Bread,Eggs"), "live again");
  assert.equal(await a.locator("#status").isHidden(), true, "never said to be offline");
  await t.close();
});

test("a ticked item takes longer the further it goes, but less than in proportion, and only goes as far as the screen", async () => {
  const t = await pair();
  const { a } = t;
  // The trip of the item now flying to the ticked group: its length, duration and end.
  const trip = async () => {
    assert.ok(await eventually(() => a.evaluate(() => document.getAnimations().some(x => x.id === "fly")), 4000));
    const r = await a.evaluate(() => {
      const x = document.getAnimations().find(x => x.id === "fly");
      const [, dx, dy] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(x.effect.getKeyframes()[1].transform);
      return { ms: x.effect.getTiming().duration, d: Math.hypot(+dx, +dy), end: parseFloat(x.effect.target.style.top) + +dy, screen: innerHeight, easing: x.effect.getTiming().easing };
    });
    assert.ok(await eventually(() => a.evaluate(() => !document.getAnimations().some(x => x.id === "fly")), 4000));
    return r;
  };
  for (const x of ["Milk", "Bread", "Eggs", "Butter"]) await add(a, "ess", x);
  await blur(a);
  await still(a);
  await item(a, "Milk").locator(".boxcell").click();
  const short = await trip();
  for (let i = 1; i <= 20; i++) await add(a, "long", "Thing " + i);
  await blur(a);
  await a.evaluate(() => scrollTo(0, 0));
  await still(a);
  await item(a, "Bread").locator(".boxcell").click();
  const long = await trip();
  assert.ok(long.end <= long.screen + 8, "in a long list, it goes no further than the screen's edge");
  assert.equal(long.easing, "cubic-bezier(0.4, 0, 1, 1)", "and leaves the screen without slowing down");
  assert.equal(short.easing, "cubic-bezier(0.4, 0, 0.2, 1)", "while one landing on screen slows into place");
  assert.ok(long.d > short.d && long.ms > short.ms, `a longer trip takes longer: ${short.ms} and ${long.ms} ms`);
  assert.ok(long.d / long.ms > short.d / short.ms, `but goes faster: ${(short.d / short.ms).toFixed(2)} and ${(long.d / long.ms).toFixed(2)} px/ms`);
  await t.close();
});

test("an item on the move stays in line with the list", async () => {
  const t = await pair();
  const { a } = t;
  for (const x of ["Milk", "Bread"]) await add(a, "ess", x);
  await blur(a);
  await still(a);
  const left = sel => a.evaluate(s => document.querySelector(s).getBoundingClientRect().left, sel);
  const near = (x, y, msg) => assert.ok(Math.abs(x - y) < 3, `${msg}: ${x.toFixed(1)} and ${y.toFixed(1)}`); // a 12 px shift was the trouble
  const at = await item(a, "Milk").locator(".text").evaluate(e => e.getBoundingClientRect().left);
  await item(a, "Milk").locator(".boxcell").click();
  await a.waitForSelector(".flying");
  near(await left(".flying .text"), at, "a ticked item flies in line");
  await still(a);
  await dragTo(a, item(a, "Bread"), async () => (await a.locator("#list .item").first().boundingBox()).y, { hold: true });
  near(await left(".ghost .text"), at, "so does a dragged one");
  await a.mouse.up();
  await still(a);
  await t.close();
});

test("with reduced motion asked for, nothing moves", async () => {
  const p = await alone({ reducedMotion: "reduce" });
  const a = p.page;
  const moving = () => a.evaluate(() => document.getAnimations().length);
  for (const x of ["Milk", "Bread"]) {
    await add(a, "ess", x);
    assert.equal(await moving(), 0, "adding an item");
  }
  await blur(a);
  await item(a, "Milk").locator(".boxcell").click();
  assert.equal(await moving(), 0, "ticking it");
  assert.ok(await eventually(async () => (await ticked(a)).join() === "Milk"));
  assert.equal(await moving(), 0, "and when it goes to the ticked group");
  await share(a);
  assert.equal(await moving(), 0, "a sheet");
  await unshare(a);
  await a.click("#lists-open");
  assert.equal(await a.locator("#lists").isVisible(), true, "the lists page shows at once");
  await a.locator("#sheets .sheet-open").click(); await turned(a);
  assert.equal(await a.locator("#app").isVisible(), true, "and so does the list");
  assert.equal(await moving(), 0);
  await p.close();
});

test("between the lists page, a list and their settings, the page turns quietly, for a tap and for the back gesture", async () => {
  const p = await alone();
  const a = p.page;
  await toLists(a);
  await a.evaluate(() => {
    window.turns = [];
    new MutationObserver(() => { const t = document.documentElement.dataset.turn; if (t) turns.push(t); }).observe(document.documentElement, { attributeFilter: ["data-turn"] });
  });
  const shown = () => a.evaluate(() => (document.querySelector("#app").hidden ? "lists" : "list"));
  await a.locator("#sheets .sheet-open").first().click(); await turned(a);
  assert.equal(await shown(), "list", "a tap on its sheet opens the list");
  await a.goBack(); await turned(a);
  assert.equal(await shown(), "lists", "the back gesture goes back to the lists page");
  await a.goForward(); await turned(a);
  assert.equal(await shown(), "list", "and forward into the list again");
  await toLists(a);
  assert.equal(await shown(), "lists");
  // Settings is a page too
  await a.click("#settings-open"); await turned(a);
  assert.equal(await a.locator("#settings").isVisible(), true, "Settings opens");
  await a.click("#settings-close"); await turned(a);
  assert.equal(await a.locator("#settings").isVisible(), false, "and closes");
  await a.click("#settings-open"); await turned(a);
  await a.goBack(); await turned(a);
  assert.equal(await a.locator("#settings").isVisible(), false, "the back gesture closes it too");
  assert.equal(await shown(), "lists", "onto the lists page");
  // So are a list's settings, from Settings at the top right of the list
  await a.locator("#sheets .sheet-open").first().click(); await turned(a);
  await listSettings(a);
  assert.equal(await a.locator("#list-settings").isVisible(), true, "a list's settings open");
  await a.goBack(); await turned(a);
  assert.equal(await a.locator("#list-settings").isVisible(), false, "the back gesture closes them");
  assert.equal(await shown(), "list", "onto the list, one level up");
  const can = await a.evaluate(() => !!document.startViewTransition);
  assert.deepEqual(await a.evaluate(() => turns), can ? [...Array(4).fill(["in", "out"]).flat(), "in", "in", "out"] : [], "each time, the page turns: into a list or settings, or back out");
  await p.close();
});

test("a section is renamed, recoloured and deleted in its own sheet, opened from the list's settings; a tap on its name folds it", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk");
  await blur(a);
  const ess = '.sec[data-sec="ess"]';
  const colour = (pg, sel) => pg.evaluate(s => document.querySelector(s).style.getPropertyValue("--sec"), sel);
  assert.equal(await a.locator(".sec-head svg:not(.chev)").count(), 0, "sections have no icons, only the chevron that folds them");
  await section(a, "Essentials").locator(".sec-name").click();
  assert.ok(await eventually(async () => (await a.getAttribute(ess + " .fold-sec", "aria-expanded")) === "false"), "a tap on its name folds it");
  assert.equal(await a.locator("#section-sheet").evaluate(d => d.open), false, "and opens nothing");
  assert.equal(await a.locator(".editing").count(), 0, "nor starts typing");
  await section(a, "Essentials").locator(".sec-name").click();
  assert.ok(await eventually(async () => (await a.getAttribute(ess + " .fold-sec", "aria-expanded")) === "true"), "another opens it");
  assert.equal(await a.locator(".sec-head button").count(), await a.locator(".sec-head .fold-sec").count(), "its heading holds nothing else to press");

  await listSettings(a);
  const row = a.locator("#section-rows .sec-row").first();
  assert.deepEqual(await a.locator("#section-rows .sec-row > :first-child").allInnerTexts(), ["Essentials", "Look out for", "Long term"], "its settings list the sections, in order");
  assert.equal(await row.locator(".row-d").innerText(), "Ink · 1 to tick", "each with its colour and what's left to tick");
  await editSection(a, "Essentials");
  assert.equal(await a.inputValue("#section-rename"), "Essentials", "its name at the top, where it's typed");
  assert.equal(await a.locator("#section-sheet h2").count(), 0, "and not again in a title over it");
  assert.equal(await a.getAttribute("#section-sheet", "aria-label"), "Essentials", "the sheet is named after the section");
  assert.notEqual(await a.evaluate(() => document.activeElement.id), "section-rename", "no keyboard until its name is tapped");
  assert.equal(await a.locator("#section-colours .swatch").count(), 9, "ink and eight hues");
  assert.equal(await a.getAttribute('#section-colours .swatch[aria-pressed="true"]', "aria-label"), "Ink");
  assert.equal(await a.locator("#section-colour").innerText(), "Colour: Ink", "the colour chosen, named");
  const tops = await a.locator("#section-colours .swatch").evaluateAll(els => new Set(els.map(e => Math.round(e.getBoundingClientRect().top))).size);
  assert.equal(tops, 1, "on one row");
  await a.locator('#section-colours .swatch[aria-label="Plum"]').click(); await dyed(a);
  assert.equal(await colour(a, ess), "var(--plum)", "a colour applies at once, behind it");
  assert.equal(await colour(a, ess + " .item"), "var(--plum)", "its tick boxes follow");
  assert.equal(await a.locator("#section-colour").innerText(), "Colour: Plum");
  assert.equal(await a.getAttribute('#section-colours .swatch[aria-pressed="true"]', "aria-label"), "Plum");
  const ink = (pg, sel) => pg.evaluate(s => getComputedStyle(document.querySelector(s)).color, sel);
  assert.equal(await ink(a, "#section-rename"), await ink(a, ess + " .sec-name"), "its name is written as its heading is, in its colour");
  await a.setViewportSize({ width: 320, height: 640 });
  const rows = await a.locator("#section-colours .swatch").evaluateAll(els => new Set(els.map(e => Math.round(e.getBoundingClientRect().top))).size);
  assert.equal(rows, 2, "on a narrow screen, the colours take two rows");
  assert.ok(await a.locator("#section-colours .swatch").evaluateAll(els => { const p = document.querySelector("#section-sheet").getBoundingClientRect(); return els.every(e => e.getBoundingClientRect().right <= p.right); }), "none cut off");
  await a.setViewportSize({ width: 390, height: 844 });
  await a.fill("#section-rename", "Week");
  assert.equal((await names(a))[0], "Week", "the name, like the colour, changes behind it as it's typed");
  await a.fill("#section-rename", "");
  assert.equal((await names(a))[0], "Essentials", "emptied, the heading keeps the name it had");
  assert.equal(await a.getAttribute("#section-rename", "placeholder"), "Essentials", "and the field says so");
  await a.fill("#section-rename", "Weekly");
  assert.ok(await eventually(async () => (await colour(b, ess)) === "var(--plum)"), "the other phone sees the colour");
  assert.equal((await names(b))[0], "Essentials", "and waits for the finished name");
  await a.press("#section-rename", "Escape");
  assert.equal(await a.locator("#section-sheet").evaluate(d => d.open), false, "Escape closes it");
  assert.equal((await names(a))[0], "Weekly", "keeping the name, as everything in it is kept");
  assert.equal(await row.locator(":first-child").innerText(), "Weekly", "its row too");
  assert.equal(await row.locator(".row-d").innerText(), "Plum · 1 to tick");
  assert.equal(await row.locator(":first-child").evaluate(e => getComputedStyle(e).color), await ink(a, ess + " .sec-name"), "written in its colour, as its heading");
  assert.ok(await eventually(async () => (await names(b))[0] === "Weekly"), "which reaches the other phone");
  await backToList(a);
  assert.equal(await a.getAttribute("#undo", "aria-label"), "Undo renaming section “Essentials”", "as one change");
  await a.click("#undo");
  assert.equal((await names(a))[0], "Essentials", "one Undo brings the old name back");

  await editSection(a, "Essentials");
  await a.fill("#section-rename", "");
  await a.click("#section-done");
  assert.deepEqual((await names(a))[0], "Essentials", "a name left empty goes back to what it was");
  await backToList(a);
  await editSection(a, "Essentials");
  await a.fill("#section-rename", "Weekly");
  const note = await a.locator("#section-colour").boundingBox();
  await a.mouse.move(note.x + 10, note.y + note.height / 2);
  await a.mouse.down(); // leaving the field, the tap not yet over
  assert.equal(await a.inputValue("#section-rename"), "Weekly", "leaving its field keeps the name typed");
  assert.equal((await names(a))[0], "Weekly", "showing it still, before the tap ends and the list is redrawn");
  await a.mouse.up();
  await a.click("#section-done");
  assert.ok(await eventually(async () => (await names(b))[0] === "Weekly"), "which reaches the other phone");
  await backToList(a);
  await a.click("#undo");
  assert.equal((await names(a))[0], "Essentials", "undo restores the name");
  await a.click("#undo");
  assert.equal(await colour(a, ess), "var(--ess)", "and the colour");
  assert.ok(await eventually(async () => (await colour(b, ess)) === "var(--ess)"));
  await t.close();
});

test("a quantity at the start is shown apart and ignored when matching names", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "2 milk");
  await add(a, "ess", "500g flour");
  await blur(a);
  assert.deepEqual(await a.locator('.sec[data-sec="ess"] .items .qty').allInnerTexts(), ["2", "500g"], "quantities are shown apart");
  assert.deepEqual(await texts(a, "Essentials"), ["2 milk", "500g flour"]);

  await add(a, "look", "Milk");
  await blur(a);
  assert.deepEqual(await texts(a, "Look out for"), [], "Milk is the same item as 2 milk: nothing is added");
  await add(a, "ess", "3× milk");
  await blur(a);
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "3× milk,500g flour"), "a quantity typed for an item on the list updates it");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "3× milk,500g flour"));

  await item(a, "3× milk").locator(".boxcell").click();
  await sleep(1900);
  await a.fill("#add-look", "2 mil");
  assert.deepEqual(await a.locator("#sug-look .t").allInnerTexts(), ["Milk"], "suggestions match the name, not the quantity, and show the name alone");
  await a.locator("#sug-look .sug-pick").first().click();
  assert.ok(await eventually(async () => (await texts(a, "Look out for")).join() === "2 milk"), "picked, it takes the quantity typed");

  await item(a, "2 milk").locator(".text").click();
  assert.equal((await editing(a)).text, "2 milk", "while editing, the text is plain");
  await a.keyboard.press("Escape");
  assert.equal(await item(a, "2 milk").locator(".qty").innerText(), "2", "and the quantity shows apart again after");
  await t.close();
});

test("Enter adds just what was typed; a suggestion comes back when tapped, without its old quantity", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "2 litres of milk");
  await add(a, "ess", "500 g flour");
  await add(a, "look", "2 kg de pommes");
  await blur(a);
  assert.deepEqual(await a.locator("#list .items .qty").allInnerTexts(), ["2 litres", "500 g", "2 kg"], "longer units count as quantities too, in French as well");
  for (const x of ["2 litres of milk", "500 g flour", "2 kg de pommes"]) await item(a, x).locator(".boxcell").click();
  await sleep(1900);
  assert.deepEqual(await ticked(a), ["2 kg de pommes", "500 g flour", "2 litres of milk"], "the ticked group still shows what was ticked");

  await a.fill("#add-ess", "mil");
  assert.deepEqual(await a.locator("#sug-ess .t").allInnerTexts(), ["Milk"], "suggested by name alone");
  await a.press("#add-ess", "Enter");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "mil"), "Enter adds what was typed, not the suggestion");
  assert.deepEqual(await ticked(a), ["2 kg de pommes", "500 g flour", "2 litres of milk"]);

  await add(a, "ess", "Flour");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "mil,Flour"), "typed in full, it comes back as typed");
  assert.deepEqual(await ticked(a), ["2 kg de pommes", "2 litres of milk"], "the same item, not a copy");
  assert.equal(await a.getAttribute("#undo", "aria-label"), "Undo adding “Flour”");

  await a.fill("#add-look", "pom");
  assert.deepEqual(await a.locator("#sug-look .t").allInnerTexts(), ["Pommes"]);
  await a.locator("#sug-look .sug-pick").first().click();
  assert.ok(await eventually(async () => (await texts(a, "Look out for")).join() === "Pommes"), "tapped, it comes back without its old quantity");
  assert.ok(await eventually(async () => (await texts(b, "Look out for")).join() === "Pommes"));
  await t.close();
});

test("a section folds on this phone only, to its heading and a line of what's left, opens from anywhere on it, and stays folded", async () => {
  const t = await pair();
  const { a, b } = t;
  for (const w of ["Milk", "Bread"]) await add(a, "ess", w);
  await add(a, "look", "Torch");
  await blur(a);
  const ess = a.locator('#list .sec[data-sec="ess"]'), fold = ess.locator(".fold-sec");
  assert.equal(await fold.getAttribute("aria-label"), "Essentials", "its chevron is named after it");
  assert.equal(await fold.getAttribute("aria-expanded"), "true");
  const [chev, name, box] = [await fold.boundingBox(), await ess.locator(".sec-name").boundingBox(), await item(a, "Milk").locator(".box").boundingBox()];
  assert.ok(chev.x + chev.width <= name.x + 1 && Math.abs(chev.x + chev.width / 2 - (box.x + box.width / 2)) < 2, "the chevron comes first, over the tick boxes");
  const inColour = sec => sec.evaluate(s => {
    const probe = document.createElement("span");
    probe.style.color = "var(--sec)";
    s.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c === getComputedStyle(s.querySelector(".fold-sec")).color;
  });
  assert.ok(await inColour(ess) && await inColour(a.locator('#list .sec[data-sec="look"]')), "in its section's colour");
  assert.equal(await ess.locator(".sec-left").isVisible(), false, "open, no line under its heading");
  await fold.click();
  assert.ok(await eventually(async () => !(await ess.locator(".items").isVisible()) && !(await ess.locator(".add").isVisible())), "its items and Add item row fold away");
  assert.equal(await fold.getAttribute("aria-expanded"), "false");
  assert.equal(await ess.locator(".sec-left").innerText(), "Milk, Bread", "a line under its heading says what's left");
  const [line, whole] = [await ess.locator(".sec-left").boundingBox(), await ess.boundingBox()];
  assert.ok(Math.abs(line.x - whole.x) < 1 && Math.abs(line.width - whole.width) < 1 && await ess.locator(".sec-left").evaluate(e => getComputedStyle(e).paddingLeft === "0px"), "across the whole width");
  await add(b, "ess", "Eggs");
  assert.ok(await eventually(async () => (await ess.locator(".sec-left").innerText()) === "Milk, Bread, Eggs"), "what another phone adds shows in the line");
  assert.equal(await b.locator('#list .sec[data-sec="ess"] .items').isVisible(), true, "on the other phone, it stays open");
  await a.reload();
  await a.locator("#app:not([hidden])").waitFor();
  assert.equal(await ess.locator(".items").isVisible(), false, "it stays folded when the app opens again");
  await ess.locator(".sec-name").click();
  assert.ok(await eventually(() => ess.locator(".items").isVisible()), "a tap on its name opens it");
  assert.equal(await a.locator("#section-sheet").evaluate(d => d.open), false, "rather than its sheet");
  await fold.click();
  await ess.locator(".sec-head").click({ position: { x: (await ess.locator(".sec-head").boundingBox()).width - 10, y: 20 } });
  assert.ok(await eventually(() => ess.locator(".items").isVisible()), "so does a tap beside it");
  await fold.click();
  await ess.locator(".sec-left").click();
  assert.ok(await eventually(() => ess.locator(".items").isVisible()), "and on the line");
  assert.equal(await fold.getAttribute("aria-expanded"), "true");
  await fold.click();
  await fold.click();
  assert.ok(await eventually(async () => (await fold.getAttribute("aria-expanded")) === "true"), "the chevron opens it as before, and doesn't fold it again");
  await ess.locator(".sec-name").click();
  assert.ok(await eventually(async () => (await fold.getAttribute("aria-expanded")) === "false"), "open, a tap on its name folds it, as the chevron does");
  await ess.locator(".sec-head").click({ position: { x: (await ess.locator(".sec-head").boundingBox()).width - 10, y: 20 } });
  assert.ok(await eventually(async () => (await fold.getAttribute("aria-expanded")) === "true"));
  await fold.focus();
  await a.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await fold.getAttribute("aria-expanded")) === "false"), "the chevron folds it from the keyboard too");
  await item(a, "Torch").locator(".chk").focus();
  await a.keyboard.press("Alt+ArrowUp");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Milk,Bread,Eggs,Torch"), "Alt+↑ moves an item into a folded section");
  assert.equal(await fold.getAttribute("aria-expanded"), "true", "which opens, so the item stays in view");
  assert.equal(await a.evaluate(() => document.activeElement.id), await item(a, "Torch").locator(".chk").getAttribute("id"), "and the cursor stays on it");
  await t.close();
});

test("items go into a folded section without opening it, and drags pass over it", async () => {
  const p = await alone();
  const a = p.page;
  for (const w of ["Milk", "Bread"]) await add(a, "ess", w);
  await add(a, "look", "Torch");
  await add(a, "long", "Tent");
  await blur(a);
  await item(a, "Bread").locator(".boxcell").click();
  assert.ok(await eventually(async () => (await ticked(a)).join() === "Bread"));
  const ess = a.locator('#list .sec[data-sec="ess"]'), look = a.locator('#list .sec[data-sec="look"]');
  await ess.locator(".fold-sec").click();
  await still(a);
  await a.locator("#basket-list .item").filter({ hasText: "Bread" }).locator(".boxcell").click();
  assert.ok(await eventually(async () => (await ess.locator(".sec-left").innerText()) === "Milk, Bread"), "unticked, it goes back into its folded section's line");
  assert.equal(await ess.locator(".items").isVisible(), false, "which stays folded");
  assert.ok(await eventually(async () => (await a.locator(".flying").count()) === 0));
  await ess.locator(".fold-sec").click();
  await look.locator(".fold-sec").click();
  await still(a);
  await dragTo(a, item(a, "Milk"), async () => { const r = await a.locator('#list .sec[data-sec="long"] .add').boundingBox(); return r.y + r.height / 2; });
  assert.ok(await eventually(async () => (await texts(a, "Long term")).join() === "Tent,Milk"), "dragged past a folded section, it lands in the next open one");
  assert.equal(await look.locator(".sec-left").innerText(), "Torch", "and the folded one keeps what it had");
  await look.locator(".fold-sec").focus();
  await a.keyboard.press("Alt+ArrowUp");
  assert.ok(await eventually(async () => (await a.locator("#list .sec").evaluateAll(els => els.map(e => e.dataset.sec))).join() === "look,ess,long"), "folded, Alt+↑ on its chevron moves the section");
  await p.close();
});

test("sections are reordered by dragging their names, folded meanwhile", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk");
  await add(a, "ess", "Bread");
  await add(a, "long", "Bike lights");
  await blur(a);
  await still(a);
  const box = await section(a, "Long term").locator(".sec-name").boundingBox();
  const x = box.x + 20, y = box.y + box.height / 2;
  await a.mouse.move(x, y);
  await a.mouse.down();
  await a.mouse.move(x, y - 10);
  assert.equal(await a.evaluate(() => document.documentElement.classList.contains("sorting")), true);
  assert.equal(await a.locator('#list .sec[data-sec="ess"] .items').isVisible(), false, "sections fold to their headings");
  const top = await section(a, "Essentials").boundingBox();
  for (let i = 1; i <= 10; i++) { await a.mouse.move(x, y - 10 + (top.y + 4 - (y - 10)) * i / 10); await sleep(20); }
  await sleep(100);
  await a.mouse.up();
  assert.deepEqual(await names(a), ["Long term", "Essentials", "Look out for"]);
  assert.equal(await a.locator('#list .sec[data-sec="ess"] .items').isVisible(), true, "and unfold when let go");
  assert.equal(await a.locator("#section-sheet").evaluate(d => d.open), false, "letting go opens nothing");
  assert.ok(await eventually(async () => (await names(b)).join() === "Long term,Essentials,Look out for"), "the other phone sees the new order");
  assert.ok(await eventually(async () => (await a.locator(".ghost").count()) === 0), "nothing is left behind");

  await a.click("#undo");
  assert.deepEqual(await names(a), ["Essentials", "Look out for", "Long term"], "undo puts it back");
  await section(a, "Essentials").locator(".fold-sec").focus();
  await a.keyboard.press("Alt+ArrowDown");
  assert.deepEqual(await names(a), ["Look out for", "Essentials", "Long term"], "Alt+↓ on its chevron moves a section down");
  assert.equal(await a.evaluate(() => document.activeElement.dataset.fk), "fold-ess", "keeping the focus on it");
  await t.close();
});

test("a section let go stays where it was dropped, and unfolds from there", async () => {
  const t = await pair();
  const { a } = t;
  for (const w of ["Milk", "Bread", "Eggs", "Butter", "Coffee"]) await add(a, "ess", w);
  for (const w of ["Ripe avocados", "Strawberries", "Asparagus", "Figs", "Mangoes", "Chestnuts"]) await add(a, "look", w);
  for (const w of ["Bike lights", "Picture frame", "Doormat", "Light bulbs"]) await add(a, "long", w);
  await blur(a);
  await still(a);
  const name = () => section(a, "Long term").locator(".sec-name");
  await a.evaluate(() => scrollBy(0, 400));
  const box = await name().boundingBox();
  const x = box.x + 20, y = box.y + box.height / 2;
  await a.mouse.move(x, y);
  await a.mouse.down();
  await a.mouse.move(x, y - 10);
  await still(a); // the sections glide as they fold
  const ess = await section(a, "Essentials").boundingBox(); // folded
  const to = ess.y + ess.height + 8; // just under Essentials
  for (let i = 1; i <= 10; i++) { await a.mouse.move(x, y - 10 + (to - (y - 10)) * i / 10); await sleep(20); }
  await sleep(150);
  const dropped = (await a.locator(".sec.ghost").boundingBox()).y;
  await a.mouse.up();
  assert.deepEqual(await names(a), ["Essentials", "Long term", "Look out for"]);
  const at = async () => (await section(a, "Long term").boundingBox()).y;
  assert.ok(Math.abs((await at()) - dropped) < 2, "it stays where it was let go, though Essentials unfolds above it");
  await still(a);
  assert.ok(Math.abs((await at()) - dropped) < 2, "and is still there once everything has unfolded");
  assert.ok(await eventually(async () => (await a.locator(".ghost").count()) === 0));
  await t.close();
});

test("with large text, a page's title has a row of its own, its words whole, and each list's sheet too", async () => {
  const p = await alone(), a = p.page;
  // Each word of the title on one line, and where the title sits against Settings.
  const look = (title, btn) => a.evaluate(([title, btn]) => {
    const el = document.querySelector(title), t = el.firstChild, b = document.querySelector(btn).getBoundingClientRect();
    let i = 0;
    const whole = t.data.split(" ").every(w => { const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + w.length); i += w.length + 1; return r.getClientRects().length === 1; });
    return { whole, under: el.getBoundingClientRect().top >= b.bottom - 1 };
  }, [title, btn]);
  assert.deepEqual(await look("#list-name", "#list-settings-open"), { whole: true, under: false }, "beside the arrow and Settings when there's room");
  await a.setViewportSize({ width: 195, height: 422 }); // a 390 px phone at 200 %
  assert.deepEqual(await look("#list-name", "#list-settings-open"), { whole: true, under: true }, "under them when there isn't");
  await toLists(a);
  assert.deepEqual(await look(".lists-top h1", "#settings-open"), { whole: true, under: true }, "and the same on the lists page");
  const share = () => a.evaluate(() => document.querySelector("#sheets .sheet-card").offsetWidth / document.querySelector("#sheets").offsetWidth);
  assert.equal(await share(), 1, "where each list's sheet has a row of its own");
  await a.setViewportSize({ width: 390, height: 844 });
  assert.deepEqual(await look(".lists-top h1", "#settings-open"), { whole: true, under: false });
  assert.ok(await share() < 0.5, "two to a row at the usual size");
  await p.close();
});

test("settings: appearance, keeping the list, its size, export, and about", { skip: !!LAYOUT }, async () => {
  const t = await pair();
  const { a } = t;
  await add(a, "ess", "Milk");
  await add(a, "ess", "2 eggs");
  await add(a, "look", "Ripe avocados");
  await blur(a);
  await item(a, "Milk").locator(".boxcell").click();
  await sleep(1900);
  await listSettings(a);
  const [dl] = await Promise.all([a.waitForEvent("download"), a.click("#export-list")]);
  await backToList(a);
  assert.match(dl.suggestedFilename(), /^shopping-list-\d{4}-\d{2}-\d{2}\.md$/, "the list exports from its settings, named after it");
  assert.equal(readFileSync(await dl.path(), "utf8"), [
    "# Shopping list", "", "## Essentials <!-- ink -->", "- [ ] 2 eggs", "- [x] Milk", "", "## Look out for <!-- amber -->", "- [ ] Ripe avocados", "", "## Long term <!-- indigo -->", "",
  ].join("\n"));
  assert.equal(await a.locator("#settings-open").isVisible(), false, "the app's Settings is on the lists page");
  await toLists(a);
  await a.click("#settings-open"); await turned(a);
  assert.ok(await a.locator("#settings").isVisible());

  const desk = await paperOf(a);
  assert.ok(Math.min(...desk) > 200 && Math.max(...desk) < 240, "the lists page's desk, a light warm grey, in this phone's light theme: " + desk);
  await a.locator('#settings .choices label', { hasText: "Dark" }).click();
  assert.equal(await a.evaluate(() => document.documentElement.dataset.theme), "dark");
  const night = await paperOf(a);
  assert.ok(Math.max(...night) < 30, "dark colours when Dark is chosen: " + night);
  assert.equal(await a.getAttribute('meta[name="theme-color"][media*="light"]', "content"), rgbText(night), "the browser's bars follow");
  await a.click("#settings-close"); await turned(a);
  await a.locator("#sheets .sheet-open").first().click(); await turned(a);
  await a.locator("#app").waitFor();
  const dark = await paperOf(a);
  assert.ok(Math.max(...dark) < 45 && dark.join() !== night.join(), "and the list is dark paper, lighter than the desk: " + dark);
  await a.reload();
  await a.locator("#app").waitFor();
  assert.equal(await a.evaluate(() => document.documentElement.dataset.theme), "dark", "the choice is kept on this phone");
  await toLists(a);
  await a.click("#settings-open"); await turned(a);
  assert.ok(await a.locator('input[name="theme"][value="dark"]').isChecked());

  const sheet = () => a.evaluate(() => Math.round(document.querySelector(".sheet-open").getBoundingClientRect().height));
  const roomy = await sheet();
  await a.locator("#settings .switch").click();
  assert.ok(await sheet() <= roomy - 20, "the compact layout: each list's sheet shorter, its lines closer");
  await a.click("#settings-close"); await turned(a);
  await a.locator("#sheets .sheet-open").first().click(); await turned(a);
  const row = () => a.evaluate(() => Math.round(document.querySelector("#list .item").getBoundingClientRect().height));
  assert.equal(await row(), 44, "and rows of 44 px");
  await a.reload();
  await a.locator("#app").waitFor();
  assert.equal(await row(), 44, "kept on this phone");
  await toLists(a);
  await a.click("#settings-open"); await turned(a);
  assert.ok(await a.locator("#compact-layout").isChecked());
  await a.locator("#settings .switch").click();
  await a.locator('#settings .choices label', { hasText: "Light" }).click();
  assert.equal(await a.getAttribute('meta[name="theme-color"][media*="light"]', "content"), rgbText(desk), "and back");

  assert.ok(await eventually(async () => /^1 list, \d+ (bytes|KB) on this phone\. .*browser/.test(await a.locator("#data-sum").innerText())),
    "the lists in one line: how many, the room they take here, and whether they're safe");
  assert.equal(await a.locator("#settings .row", { hasText: "Shopping list" }).count(), 0, "each list exports from its own settings, not from here");
  const rows = await a.locator("#settings .row:visible").evaluateAll(r => r.map(b => b.getBoundingClientRect().toJSON()));
  assert.ok(rows.length >= 3 && rows.every(r => Math.abs(r.width - rows[0].width) < 1 && Math.abs(r.left - rows[0].left) < 1 && r.height >= 44), "what's done now and then, in rows that line up");
  const [all] = await Promise.all([a.waitForEvent("download"), a.click("#export-all")]);
  assert.match(all.suggestedFilename(), /^panier-\d{4}-\d{2}-\d{2}\.md$/, "every list in one file");
  assert.match(readFileSync(await all.path(), "utf8"), /^# Shopping list\n/);

  assert.equal(await a.locator("#about-server").innerText(), new URL(BASE).host);
  assert.ok(await eventually(async () => (await a.locator("#about-version").innerText()) !== ""));

  await a.locator('#settings .choices label', { hasText: "Same as phone" }).click();
  assert.equal(await a.evaluate(() => document.documentElement.dataset.theme), undefined);
  await a.evaluate(() => history.back()); await turned(a); // the phone's back gesture
  assert.ok(await eventually(async () => !(await a.locator("#settings").isVisible())), "going back closes Settings");
  assert.ok(await a.locator("#lists").isVisible(), "and stays on the lists page");
  await t.close();
});

test("in French when the phone is in French", async () => {
  const t = await pair({ locale: "fr-FR" });
  const { a, b, A } = t;
  const nb = " ";
  assert.equal(await a.evaluate(() => document.documentElement.lang), "fr");
  assert.deepEqual(await names(a), ["Essentiels", "À l’occasion", "À long terme"]);
  assert.equal(await a.locator("#list-name").innerText(), "Liste de courses");
  assert.equal(await a.getAttribute("#add-ess", "placeholder"), "Ajouter un article");
  await add(a, "ess", "2 lait");
  await blur(a);
  assert.equal(await a.getAttribute("#undo", "aria-label"), `Annuler${nb}: ajouter «${nb}2 lait${nb}»`);

  await toLists(a);
  assert.equal(await a.locator(".sheet-count").innerText(), "1 à cocher");
  await a.click("#settings-open"); await turned(a);
  assert.equal(await a.locator("#settings-title").innerText(), "Paramètres");
  await a.click("#settings-close"); await turned(a);
  await a.locator("#sheets .sheet-open").click(); await turned(a);
  await a.locator("#app").waitFor();
  await listSettings(a);
  assert.equal(await a.locator("#list-settings-title").innerText(), "Paramètres de la liste");
  assert.equal(await a.locator("#set-sections-title").innerText(), "Sections");
  assert.equal(await a.locator("#section-add > :first-child").innerText(), "Ajouter une section");
  assert.equal(await a.locator("#section-rows .row-d").first().innerText(), "Encre · 1 à cocher");
  assert.equal(await a.getByRole("radio", { name: "Une semaine" }).isChecked(), true);
  await backToList(a);
  assert.equal(await a.getAttribute("#lists-open", "aria-label"), "Listes");

  assert.ok(await eventually(async () => (await texts(b, "Essentiels")).join() === "2 lait"), "sent before going offline");
  await offline(A, a);
  await add(a, "ess", "Pain");
  await blur(a);
  assert.ok(await eventually(async () => (await a.locator("#status-text").innerText()) === "Hors ligne", 5000));
  await a.click("#status-pill");
  assert.match(await a.locator("#status-detail").innerText(), /1 modification est enregistrée sur ce téléphone, à envoyer dès votre retour en ligne/);

  const shown = await a.evaluate(() => document.body.innerText + " " + [...document.querySelectorAll("[aria-label], [placeholder], [title]")]
    .map(e => ["aria-label", "placeholder", "title"].map(k => e.getAttribute(k) || "").join(" ")).join(" "));
  for (const en of ["Add item", "Add a section", "Settings", "Essentials", "Add someone", " ticked", "Undo", "Close", "Offline", "Edit "]) {
    assert.ok(!shown.includes(en), "“" + en + "” is in French");
  }
  await online(A, a);
  await item(a, "Pain").locator(".boxcell").click();
  assert.ok(await eventually(async () => /^Moi, à \d{1,2}:\d{2}$/.test(await a.locator("#basket-list .by").first().textContent())), "who ticked it, in French");

  await editSection(a, "Essentiels");
  assert.equal(await a.locator("#section-delete-what").innerText(), "Avec l’article qu’il reste à cocher");
  await a.click("#section-delete");
  assert.equal(await a.locator("#confirm-title").innerText(), `Supprimer «${nb}Essentiels${nb}»${nb}?`);
  assert.equal(await a.locator("#confirm-text").innerText(), `L’article «${nb}2 lait${nb}» sera aussi supprimé. Vous pourrez revenir en arrière.`, "not Annuler, which is Cancel here too");
  assert.equal(await a.locator("#confirm-cancel").innerText(), "Annuler");
  await a.click("#confirm-cancel");
  await t.close();
});

test("ticked items stay in view for a week, or as the list's settings say, the same on every phone; older ones are still suggested", async () => {
  const t = await pair();
  const { b } = t;
  let { a } = t;
  const ages = { Plums: 40, Kiwis: 8, Figs: 6, Dates: 0.6, Pears: 0 }; // days since ticked
  for (const w of Object.keys(ages)) await add(a, "ess", w);
  for (const w of Object.keys(ages)) await item(a, w).locator(".boxcell").click();
  await blur(a);
  assert.ok(await eventually(async () => (await ticked(a)).length === 5, 4000));
  await sleep(800); // saved
  // Ticked days ago, as if: set while the app isn't running.
  await a.close();
  a = await t.A.newPage();
  watch(a, t.errors);
  await a.goto(BASE + "/api/lists");
  await a.evaluate(ages => {
    const k = "panier2:" + JSON.parse(localStorage.getItem("panier2")).open, s = JSON.parse(localStorage.getItem(k));
    for (const f of Object.values(s.items)) if (f.text && f.text[0] in ages) f.checkedAt[0] = Date.now() - ages[f.text[0]] * 864e5 - 1000;
    localStorage.setItem(k, JSON.stringify(s));
  }, ages);
  await a.goto(BASE + "/");
  await a.locator("#app").waitFor();
  assert.deepEqual(await ticked(a), ["Pears", "Dates", "Figs"], "a week: ticked today, 14 hours ago and 6 days ago; not 8 days ago");
  assert.equal(await a.locator("#basket-toggle").innerText(), "3 ticked");
  await a.fill("#add-ess", "pl");
  assert.deepEqual(await a.locator("#sug-ess .t").allInnerTexts(), ["Plums"], "the one from 40 days ago is still suggested");
  await a.fill("#add-ess", "");
  await blur(a);

  const keep = async (pg, label) => { await listSettings(pg); await pg.getByRole("radio", { name: label }).check(); await backToList(pg); };
  const days = pg => pg.evaluate(async () => (await import("/state.js")).tickedDays());
  await listSettings(a);
  assert.equal(await a.getByRole("radio", { name: "A week" }).isChecked(), true, "a week, to start with");
  await backToList(a);
  await keep(a, "A day");
  assert.deepEqual(await ticked(a), ["Pears", "Dates"], "a day");
  assert.ok(await eventually(async () => (await days(b)) === 1), "for everyone on the list");
  await keep(a, "Always");
  assert.deepEqual(await ticked(a), ["Pears", "Dates", "Figs", "Kiwis", "Plums"], "always: everything ticked");
  const plums = await a.locator("#basket-list .item").filter({ hasText: "Plums" }).locator(".by").textContent();
  assert.ok(/^Me, /.test(plums) && /\d/.test(plums) && !/at |yesterday|day$/.test(plums), "what's older than a week is dated: " + plums);
  await keep(a, "A month");
  assert.deepEqual(await ticked(a), ["Pears", "Dates", "Figs", "Kiwis"], "a month");
  assert.ok(await eventually(async () => (await days(b)) === 30));
  await t.close();
});

test("beside each ticked item, who ticked it and when; on a list only on this phone, just when", async () => {
  const t = await pair();
  const { a, b } = t;
  await b.evaluate(async () => (await import("/store.js")).setMyName("Isabelle"));
  for (const w of ["Milk", "Bread", "Eggs"]) await add(a, "ess", w);
  await blur(a);
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).length === 3));
  await item(a, "Milk").locator(".boxcell").click();
  await item(b, "Bread").locator(".boxcell").click();
  // Eggs, ticked a day ago
  await b.evaluate(() => { window.realNow = Date.now; Date.now = () => window.realNow() - 864e5; });
  await item(b, "Eggs").locator(".boxcell").click();
  await b.evaluate(() => { Date.now = window.realNow; });
  for (const pg of [a, b]) assert.ok(await eventually(async () => (await ticked(pg)).length === 3, 8000));
  const by = pg => pg.$$eval("#basket-list .item", els => els.map(li => [li.querySelector(".text").textContent, li.querySelector(".by").textContent]));
  const at = "at \\d{1,2}:\\d{2}(\\s[AP]M)?"; // as the phone tells the time
  const like = (rows, want) => rows.length === want.length && rows.every(([w, x], i) => w === want[i][0] && new RegExp("^" + want[i][1] + "$").test(x));
  assert.ok(await eventually(async () => like(await by(a), [["Bread", "Isabelle, " + at], ["Milk", "Me, " + at], ["Eggs", "Isabelle, yesterday"]])), JSON.stringify(await by(a)));
  assert.ok(like(await by(b), [["Bread", "Me, " + at], ["Milk", at], ["Eggs", "Me, yesterday"]]), "a phone without a name: just when; " + JSON.stringify(await by(b)));
  // Read after the item's name
  const said = pg => pg.$$eval("#basket-list .chk", els => els.map(c => document.getElementById(c.getAttribute("aria-describedby")).textContent));
  assert.deepEqual(await said(a), (await by(a)).map(r => r[1]));
  // Unticked and back with undo, it's still who ticked it, when they did
  const was = (await by(a))[0][1];
  await a.locator("#basket-list .item").filter({ hasText: "Bread" }).locator(".boxcell").click();
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).includes("Bread")));
  assert.equal(await item(a, "Bread").locator(".chk").getAttribute("aria-describedby"), null, "back on the list, nothing is read after it");
  await a.click("#undo");
  assert.ok(await eventually(async () => (await by(a))[0].join() === "Bread," + was));
  assert.ok(await eventually(async () => (await by(b))[0][1] === was.replace("Isabelle", "Me")), "and the same on the other phone");
  await t.close();

  const p = await alone();
  await add(p.page, "ess", "Tea");
  await item(p.page, "Tea").locator(".boxcell").click();
  assert.ok(await eventually(async () => new RegExp("^" + at + "$").test(await p.page.locator("#basket-list .by").textContent())), "on a list only on this phone, just when");
  await p.close();
});

test("the stored list names each phone once and forgets items deleted over six months ago", async () => {
  const t = await pair();
  let { a } = t;
  await add(a, "ess", "Milk");
  await blur(a);
  assert.ok(await eventually(async () => Object.values((await stored(a)).items).some(f => f.text && f.text[0] === "Milk")), "saved shortly after");
  const st = await stored(a);
  const milk = Object.values(st.items).find(f => f.text && f.text[0] === "Milk");
  assert.equal(typeof milk.text[2], "number", "each field names its phone by number");
  assert.equal(st.devs[milk.text[2]], (await index(a)).dev);

  // An item deleted seven months ago and one a month ago, written while the app isn't running.
  await a.close();
  a = await t.A.newPage();
  watch(a, t.errors);
  await a.goto(BASE + "/api/lists"); // a plain answer from the server: the app isn't running
  await a.evaluate(() => {
    const k = "panier2:" + JSON.parse(localStorage.getItem("panier2")).open, s = JSON.parse(localStorage.getItem(k));
    const day = 864e5, gone = (text, ago) => {
      const at = Date.now() - ago;
      return { text: [text, at, 0], section: ["ess", at, 0], pos: [9, at, 0], checked: [false, at, 0], checkedAt: [0, at, 0], deleted: [true, at, 0] };
    };
    s.items.oldGone = gone("Old", 210 * day);
    s.items.newGone = gone("Recent", 30 * day);
    localStorage.setItem(k, JSON.stringify(s));
  });
  await a.goto(BASE + "/");
  await a.locator("#app").waitFor();
  assert.deepEqual(await texts(a, "Essentials"), ["Milk"]);
  await add(a, "ess", "Bread");
  await blur(a);
  assert.ok(await eventually(async () => Object.values((await stored(a)).items).some(f => f.text && f.text[0] === "Bread")));
  const now = await stored(a);
  assert.equal(now.items.oldGone, undefined, "deleted seven months ago: forgotten");
  assert.ok(now.items.newGone, "deleted a month ago: kept");
  await t.close();
});

test("a phone doesn't download its own changes again", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk");
  await blur(a);
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk"));
  await sleep(500);
  const fetched = [];
  a.on("request", r => { if (r.method() === "GET" && r.url().includes("/changes")) fetched.push(r.url()); });
  await item(a, "Milk").locator(".boxcell").click();
  await add(a, "look", "Ripe avocados");
  await blur(a);
  assert.ok(await eventually(async () => (await texts(b, "Look out for")).join() === "Ripe avocados"), "the changes reach the other phone");
  await sleep(800);
  assert.deepEqual(fetched, [], "the sending phone doesn't fetch them back");
  await add(b, "long", "Bike lights");
  await blur(b);
  assert.ok(await eventually(async () => (await texts(a, "Long term")).join() === "Bike lights"), "but still gets the other phone's");
  await t.close();
});

/* ---------- Several lists, Markdown, people, removal ---------- */

// A phone alone, with a list started from the setup code.
async function alone(options) {
  const errors = [];
  const P = await phone(errors, options);
  await P.page.goto(BASE + "/#setup=" + SETUP.toLowerCase());
  await started(P.page);
  return { ...P, errors, async close() { await P.ctx.close(); assert.deepEqual(errors, [], "no errors in the page"); } };
}
const sheets = pg => pg.locator("#sheets .sheet-name").evaluateAll(els => els.map(e => (e.firstChild ? e.firstChild.textContent : ""))); // the name, without who else has it
const counts = pg => pg.locator("#sheets .sheet-count").allInnerTexts();
async function toLists(pg) {
  await pg.click("#lists-open");
  await turned(pg);
  await pg.locator("#lists").waitFor();
}
async function newList(pg, name) {
  await pg.fill("#new-list", name);
  await pg.press("#new-list", "Enter");
  await pg.locator("#app").waitFor();
}
const live = pg => pg.locator("#live").innerText();
// Holds the question's button until it fills, as deleting what nothing brings back asks.
async function holdOk(pg, ms = 2300) {
  const box = await pg.locator("#confirm-ok").boundingBox();
  await pg.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await pg.mouse.down();
  await sleep(ms);
  await pg.mouse.up();
}
// What the server answers for a list, by its key: 200, or 410 once closed, with why.
const onServer = (pg, key) => pg.evaluate(async key => {
  const raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
  const bits = async (info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(info) }, base, n));
  const id = [...await bits("panier list id", 128)].map(b => b.toString(16).padStart(2, "0")).join("");
  const auth = btoa(String.fromCharCode(...await bits("panier auth", 256))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const res = await fetch("/api/lists/" + id + "/changes", { headers: { Authorization: "Bearer " + auth } });
  return res.status === 410 ? "gone: " + (await res.json()).why : String(res.status);
}, key);
// The phones on the list on screen, by name ("" for one without).
const members = pg => pg.evaluate(async () => (await import("/store.js")).members().map(m => (m.me ? "me" : m.name)));
async function paste(pg, text) {
  await pg.evaluate(text => {
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    // Firefox leaves out the clipboard of a paste made by a script; a real paste carries it.
    const e = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    if (!e.clipboardData || !e.clipboardData.getData("text/plain")) Object.defineProperty(e, "clipboardData", { value: dt });
    document.activeElement.dispatchEvent(e);
  }, text);
}

test("several lists: each a sheet on the lists page, made from a name, each syncing on its own", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "2 milk");
  await add(a, "ess", "Bread");
  await add(a, "look", "Ripe avocados");
  await blur(a);
  await toLists(a);
  assert.deepEqual(await sheets(a), ["Shopping list"]);
  assert.deepEqual(await counts(a), ["3 to tick"]);
  assert.deepEqual(await a.locator(".sheet-item").allInnerTexts(), ["2 milk", "Bread", "Ripe avocados"], "and the first three of them");
  assert.equal(await a.locator("#sheets .sheet-open").getAttribute("aria-label"), "Shopping list, with 1 other phone, 3 to tick");
  assert.equal(await a.locator(".sheet-with").innerText(), "with 1 other phone", "who else has it, quietly");

  await newList(a, "Hardware store");
  assert.equal(await a.locator("#list-name").innerText(), "Hardware store", "a new list opens, named");
  assert.equal(await a.locator("#list .sec-head:visible").count(), 0, "a plain sheet");
  assert.equal(await a.evaluate(() => document.activeElement.id), "add-ess", "ready to write on: the cursor is in its Add item");
  await add(a, "ess", "Screws");
  assert.equal(await a.locator(".item.flash").count(), 0, "what was just typed isn't pointed out");
  await blur(a);
  await a.goBack(); await turned(a); // the phone's back gesture
  await a.locator("#lists").waitFor();
  assert.ok(await eventually(async () => (await sheets(a)).join() === "Shopping list,Hardware store"));
  assert.deepEqual(await counts(a), ["3 to tick", "1 to tick"]);
  const [one, two] = await a.locator("#sheets .sheet-card").evaluateAll(els => els.map(el => el.getBoundingClientRect()));
  assert.ok(Math.abs(one.top - two.top) < 1 && two.left > one.right && Math.abs(one.height - two.height) < 1, "side by side, the same size");

  await sleep(500);
  assert.equal((await index(b)).lists.length, 1, "the other phone has only the list shared with it");
  assert.deepEqual(await texts(b, "Essentials"), ["2 milk", "Bread"]);
  await add(b, "ess", "Eggs");
  await blur(b);
  assert.ok(await eventually(async () => { const st = await stored(b); return !st.outbox.length && Object.values(st.items).some(f => f.text && f.text[0] === "Eggs"); }), "sent, and saved");
  await a.locator("#sheets .sheet-open").nth(1).click(); await turned(a);
  await a.locator("#app").waitFor();
  await a.goBack(); await turned(a);
  assert.ok(await eventually(async () => (await counts(a))[0] === "4 to tick"), "a list not on screen catches up as the lists page shows");

  await offline(t.A, a);
  assert.ok(await eventually(async () => (await a.locator("#status").isVisible()) && (await a.locator("#status-text").innerText()) === "Offline", 4000), "offline, the lists page says so");
  await a.fill("#new-list", "Garden");
  await a.press("#new-list", "Enter");
  assert.ok(await eventually(async () => /Couldn't reach the server/.test(await a.locator("#lists-msg").innerText())), "a list can't be made offline");
  assert.equal(await a.inputValue("#new-list"), "Garden", "and its name stays in the field, to try again");
  await a.fill("#new-list", "");
  await online(t.A, a);
  assert.ok(await eventually(async () => !(await a.locator("#status").isVisible())));

  await a.locator("#sheets .sheet-open").nth(1).click(); await turned(a);
  await a.reload();
  await a.locator("#app").waitFor();
  assert.equal(await a.locator("#list-name").innerText(), "Hardware store", "the app opens on the list last used");
  await a.goBack(); await turned(a);
  await a.locator("#lists").waitFor();
  assert.deepEqual(await sheets(a), ["Shopping list", "Hardware store"], "with the lists page under it");

  // The same phone, in another tab: a list deleted in one leaves the other too.
  const tab = await t.A.newPage();
  await tab.goto(BASE + "/");
  await toLists(tab);
  await a.locator("#sheets .sheet-open").nth(1).click(); await turned(a);
  await a.locator("#app").waitFor();
  await tab.evaluate(async lid => (await import("/store.js")).deleteHere(lid, true), (await index(a)).open);
  await a.locator("#lists").waitFor();
  assert.deepEqual(await sheets(a), ["Shopping list"], "deleted in another tab, the list on screen gives way to the lists page");
  assert.equal(await a.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("panier2:")).length), 1, "and isn't written back");
  await t.close();
});

test("a new list is a plain sheet, named first, that writes only its name and format; sections come when added", async () => {
  const errors = [];
  const { ctx, page: a } = await phone(errors);
  await a.goto(BASE + "/#setup=" + SETUP.toLowerCase());
  await a.locator("#list-name.editing").waitFor();
  assert.equal(await a.locator("#pair").evaluate(d => d.open), false, "nothing pops up over it");
  assert.equal(await a.evaluate(() => document.activeElement.id), "list-name", "the first list opens with its name to type");
  assert.equal(await a.locator("#list .sec-head:visible").count(), 0, "no section heading");
  await a.keyboard.press("Escape");
  assert.equal(await a.locator("#list-name").innerText(), "");
  assert.equal(await a.locator("#list-name").getAttribute("data-placeholder"), "Untitled list", "left without a name, it says so");
  assert.equal(await a.locator("#list-name").getAttribute("role"), null, "and its name is a heading again");
  await toLists(a);
  assert.deepEqual(await sheets(a), ["Untitled list"]);
  await a.locator("#sheets .sheet-open").click(); await turned(a);
  await renameList(a, "Hardware store");
  assert.ok(await eventually(async () => (await a.title()) === "Hardware store"), "named in its settings");
  for (const x of ["Screws", "Sandpaper"]) await add(a, "ess", x);
  const heads = () => a.locator("#list .sec-head:visible .sec-name").evaluateAll(e => e.map(x => x.textContent || x.dataset.placeholder));
  const rowNames = () => a.locator("#section-rows .sec-row > :first-child").allInnerTexts();
  await listSettings(a);
  assert.equal(await a.locator("#sections-sum").innerText(), "None yet: the list is one plain sheet.", "its settings say it has no sections");
  assert.equal(await a.locator("#section-add-what").innerText(), "First, a heading for the 2 items already here", "and that the first is a heading for the items already there");
  await a.click("#section-add");
  assert.equal(await a.locator("#section-name-label").innerText(), "A heading for the 2 items already here");
  assert.equal(await a.getAttribute("#section-sheet", "aria-label"), "Add a section", "the sheet is called after what opened it");
  assert.equal(await a.inputValue("#section-rename"), "", "named from empty, not from the list's name");
  assert.equal(await a.getAttribute("#section-rename", "placeholder"), "", "with nothing in it to pass for a name");
  assert.equal(await a.evaluate(() => document.activeElement.id), "section-rename", "with the keyboard ready");
  assert.equal(await a.locator("#section-delete").isVisible(), false, "the one section stays");
  await a.keyboard.type("Tools");
  await a.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await rowNames()).join() === "Tools"), "named, the items already there have their heading");
  assert.equal(await a.locator("#sections-sum").isVisible(), false);
  assert.equal(await a.locator("#section-add-what").innerText(), "At the end of the list");
  await a.click("#section-add");
  assert.equal(await a.locator("#section-name-label").innerText(), "Name", "the next is a new section");
  await a.keyboard.type("Garden");
  await a.keyboard.press("Enter");
  assert.deepEqual(await rowNames(), ["Tools", "Garden"]);
  assert.equal(await a.locator("#section-rows .sec-row .row-d").nth(1).innerText(), "Teal · nothing to tick");
  await backToList(a);
  const garden = await a.locator("#list > .sec").last().getAttribute("data-sec");
  await add(a, garden, "Hose");
  await blur(a);
  assert.deepEqual(await heads(), ["Tools", "Garden"], "no section is left without a name beside the others");
  await listSettings(a);
  const [dl] = await Promise.all([a.waitForEvent("download"), a.click("#export-list")]);
  await backToList(a);
  assert.equal(readFileSync(await dl.path(), "utf8"), "# Hardware store\n\n## Tools <!-- ink -->\n- [ ] Screws\n- [ ] Sandpaper\n\n## Garden <!-- teal -->\n- [ ] Hose\n");

  // A list from an older app, or from a file, can still have items without a heading beside
  // sections: they get one, which says so, and stay first.
  await a.evaluate(async () => { const s = await import("/store.js"), l = await import("/list.js"); s.change(null, [["#ess", "name", ""]]); l.repaint(); });
  assert.deepEqual(await heads(), ["Untitled section", "Garden"], "beside a section with a name, the items without one get a heading too, which says so");
  await a.focus(`.sec[data-sec="${garden}"] .fold-sec`);
  await a.keyboard.press("Alt+ArrowUp");
  assert.equal(await a.locator("#list > .sec").first().getAttribute("data-sec"), "ess", "and stay first");
  // Emptied, it goes, so nothing new is added outside a section; an item put back brings it back.
  for (const x of ["Screws", "Sandpaper"]) await item(a, x).locator(".boxcell").click();
  assert.ok(await eventually(async () => !(await a.locator("#add-ess").isVisible())), "with nothing left to tick in it, the part without a name goes");
  assert.deepEqual(await heads(), ["Garden"]);
  await a.locator("#basket-list .item").filter({ hasText: "Screws" }).locator(".boxcell").click();
  assert.ok(await eventually(async () => (await a.locator('#list .sec[data-sec="ess"] .items .text').allInnerTexts()).join() === "Screws"), "unticked, an item goes back to it");
  assert.deepEqual(await heads(), ["Untitled section", "Garden"]);
  await item(a, "Hose").locator(".chk").focus();
  await a.keyboard.press("Alt+ArrowUp");
  assert.ok(await eventually(async () => (await live(a)) === "Hose moved to Untitled section"), "moved into it with the keyboard, it's called that");
  await listSettings(a);
  assert.equal(await a.locator("#section-rows .sec-row").first().evaluate(b => b.classList.contains("unnamed") && b.firstChild.textContent), "Untitled section", "its row in the list's settings says so too, quietly");
  await editSection(a, "Untitled section");
  assert.equal(await a.getAttribute("#section-sheet", "aria-label"), "Untitled section");
  assert.equal(await a.locator("#section-name-label").innerText(), "A heading for the 2 items already here");
  assert.equal(await a.getAttribute("#section-rename", "placeholder"), "Untitled section", "saying so, quietly");
  assert.equal(await a.evaluate(() => document.activeElement.id), "section-rename", "with the keyboard ready, since that's what it's there for");
  await a.keyboard.type("Tools");
  await a.keyboard.press("Enter");
  await backToList(a);
  assert.ok(await eventually(async () => (await heads()).join() === "Tools,Garden"), "named, it's a section like the others");

  await toLists(a);
  await newList(a, "Pharmacy");
  assert.equal(await a.locator("#list .sec-head:visible").count(), 0, "a list made later starts plain too");
  assert.ok(await eventually(async () => !!(await stored(a)).items["@list"]), "saved");
  const st = await stored(a);
  assert.deepEqual(Object.keys(st.items).filter(k => !k.startsWith("@m/")), ["@list"], "it writes no section");
  assert.deepEqual(Object.keys(st.items["@list"]).sort(), ["format", "name"], "only its name and format");
  assert.equal(st.items["@list"].format[0], 2, "format 2, which an app from before waits to read");
  await ctx.close();
  assert.deepEqual(errors, []);
});

test("on a phone on its side, what's ticked lies beside the list, and an item dragged across is ticked", async () => {
  const p = await alone({ viewport: { width: 892, height: 400 } });
  const a = p.page;
  assert.equal(await a.evaluate(() => document.documentElement.dataset.layout || ""), LAYOUT, "the layout chosen, as upright");
  for (const x of ["Milk", "Bread", "Eggs"]) await add(a, "ess", x);
  await blur(a);
  await item(a, "Milk").locator(".boxcell").click();
  assert.ok(await eventually(async () => (await ticked(a)).join() === "Milk"));
  const list = await a.locator("#list").boundingBox(), basket = await a.locator("#basket").boundingBox();
  assert.ok(basket.x >= list.x + list.width && basket.y < list.y + list.height, "beside the list, not under it");

  await still(a);
  const bread = await item(a, "Bread").boundingBox();
  const from = { x: bread.x + 80, y: bread.y + bread.height / 2 }, to = { x: basket.x + 60, y: from.y + 20 };
  await a.mouse.move(from.x, from.y);
  await a.mouse.down();
  for (let i = 1; i <= 15; i++) { await a.mouse.move(from.x + ((to.x - from.x) * i) / 15, from.y + ((to.y - from.y) * i) / 15); await sleep(20); }
  await sleep(150);
  await a.mouse.up();
  assert.ok(await eventually(async () => (await ticked(a)).join() === "Bread,Milk"), "dragged across, it's ticked");
  assert.deepEqual(await texts(a, "Essentials"), ["Eggs"]);

  await share(a);
  await a.locator("#qr svg").waitFor();
  const qr = await a.locator("#qr").boundingBox(), title = await a.locator("#pair-title").boundingBox();
  assert.ok(qr.y + qr.height <= 400 && qr.x + qr.width <= title.x, "the share sheet fits, its code beside its words");
  await unshare(a);
  await toLists(a);
  assert.equal(await a.locator(".sheet-first").first().isVisible(), true, "the lists page shows each list's first things");
  assert.equal(await a.locator(".sheet-item").first().evaluate(e => e.getBoundingClientRect().height), LAYOUT ? 24 : 30, "on lines closer together when compact");
  const sheets = await a.locator("#sheets .sheet-card").evaluateAll(els => els.map(e => e.getBoundingClientRect().width));
  assert.ok(sheets[0] < 892 / 3, "with more sheets to a row");
  await a.click("#settings-open"); await turned(a);
  const you = await a.locator("#set-you").boundingBox(), name = await a.locator("#my-name").boundingBox();
  assert.ok(you.x + you.width <= name.x && Math.abs(you.y - name.y) < 40, "Settings puts each heading beside what it holds");
  await a.click("#settings-close"); await turned(a);
  await p.close();
});

test("lists are reordered by dragging; deleted only in their own settings, and, as nothing brings them back, held to delete for good", async () => {
  const p = await alone();
  const a = p.page;
  await toLists(a);
  for (const n of ["Hardware store", "Market"]) { await newList(a, n); await toLists(a); }
  assert.deepEqual(await sheets(a), ["Shopping list", "Hardware store", "Market"]);

  await a.locator("#sheets .sheet-open").nth(2).focus();
  await a.keyboard.press("Alt+ArrowUp");
  assert.deepEqual(await sheets(a), ["Shopping list", "Market", "Hardware store"], "Alt+↑ moves a list up");
  assert.equal(await a.evaluate(() => document.activeElement.innerText.split("\n")[0]), "Market", "and keeps the cursor on it");

  const top = (await a.locator("#sheets .sheet-card").first().boundingBox()).y;
  await dragTo(a, a.locator("#sheets .sheet-card").nth(2), top + 5);
  assert.deepEqual(await sheets(a), ["Hardware store", "Shopping list", "Market"], "dragged to the top");
  assert.deepEqual((await index(a)).lists.map(e => e.name || "Shopping list"), ["Hardware store", "Shopping list", "Market"], "and kept in that order");

  assert.equal(await a.locator("#remove-drop").count(), 0, "a list is deleted in its own settings, not here");
  await a.locator("#sheets .sheet-open").nth(1).focus();
  await a.keyboard.press("Delete");
  assert.equal(await a.locator("#confirm").evaluate(d => d.open), false, "nor by the Delete key");

  await a.locator("#sheets .sheet-open").nth(2).click(); await turned(a);
  const market = await openKey(a);
  await share(a);
  assert.equal(await a.locator("#members").innerText(), "Only you, so far.");
  assert.equal(await a.locator("#rekey-open").isVisible(), false, "no one to remove");
  assert.equal(await a.locator("#pair button").filter({ hasText: /Delete/ }).count(), 0, "the share sheet deletes nothing");
  await a.click("#pair-close");
  assert.equal(await a.locator("#list-settings").evaluate(d => d.open), true, "closing the share sheet goes back to the list's settings");
  assert.equal(await a.locator("#list-people").innerText(), "Only you, so far.", "who's on it shows there too");
  assert.equal(await a.locator("#delete-here-name").innerText(), "Delete the list", "nobody else has it: one way to delete it");
  assert.equal(await a.locator("#delete-here-what").innerText(), "Nobody else has it: it goes for good, from the server too");
  assert.equal(await a.locator("#delete-all").isVisible(), false, "and no one to delete it for");
  await a.click("#delete-here");
  assert.equal(await a.locator("#confirm-title").innerText(), "Delete “Market”?");
  assert.equal(await a.locator("#confirm-text").innerText(), "Nobody else has it, so it goes from this phone and from the server. Nothing can bring it back, not even its link.");
  assert.equal(await a.getByRole("button", { name: "Hold to delete", exact: true }).count(), 1, "nothing can bring it back: the button is held");
  await a.click("#confirm-cancel");
  assert.equal(await a.locator("#list-settings").evaluate(d => d.open), true, "the question asked over them, Cancel goes back to them");
  await a.click("#delete-here");
  await a.click("#confirm-ok");
  assert.equal(await a.locator("#confirm-hint").innerText(), "Keep holding until it fills.", "a tap says to hold");
  await holdOk(a, 900);
  assert.equal(await a.locator("#confirm").evaluate(d => d.open), true, "let go too soon, nothing happens");
  assert.equal(await onServer(a, market), "200");
  await holdOk(a);
  await a.locator("#lists").waitFor();
  assert.deepEqual(await sheets(a), ["Hardware store", "Shopping list"], "held until it fills, it goes, and the lists page shows");
  assert.match(await a.evaluate(() => document.activeElement.dataset.fk || ""), /^sheet-/, "the cursor on a sheet");
  assert.equal(await a.locator("#dock").isVisible(), false, "with nothing to undo");
  assert.ok(await eventually(async () => (await onServer(a, market)) === "gone: deleted"), "it's closed on the server too");
  assert.equal((await index(a)).leaving.length, 0, "with nothing left to send");

  // For those who can't hold the button, it asks twice.
  await a.locator("#sheets .sheet-open").first().click(); await turned(a);
  await listSettings(a);
  await a.click("#delete-here");
  assert.equal(await a.locator("#confirm-more").innerText(), "Can't hold the button?");
  await a.click("#confirm-more");
  assert.equal(await a.locator("#confirm-title").innerText(), "Delete “Hardware store”?", "the same question, asked once more");
  assert.equal(await a.locator("#confirm-text").innerText(), "Asked twice instead of holding the button: nothing can bring it back.");
  assert.equal(await a.locator("#confirm-ok").innerText(), "Delete", "with a plain button");
  assert.equal(await a.locator("#confirm-more").isVisible(), false);
  await a.click("#confirm-ok");
  await a.locator("#lists").waitFor();
  assert.deepEqual(await sheets(a), ["Shopping list"]);

  // From a keyboard, Space held does the same.
  await a.locator("#sheets .sheet-open").first().click(); await turned(a);
  await listSettings(a);
  await a.focus("#delete-here");
  await a.keyboard.press("Enter");
  await a.locator("#confirm").waitFor();
  await a.focus("#confirm-ok");
  await a.keyboard.down(" ");
  await sleep(2300);
  await a.keyboard.up(" ");
  await a.locator("#lists").waitFor();
  assert.deepEqual(await sheets(a), [], "Space held deletes it too");
  await p.close();
});

test("lists come in from Markdown, from plain text, and from several pasted lines", async () => {
  const errors = [];
  const { ctx, page: a } = await phone(errors);
  await a.goto(BASE + "/");
  await a.locator("#lists").waitFor();
  const md = "# Hardware store <!-- olive -->\n\n## Garden <!-- teal -->\n- [ ] Hose\n- [x] Seeds\n\n## Essentials\n- [ ] 2 bulbs\n";
  await a.setInputFiles("#import-file", { name: "hardware.md", mimeType: "text/markdown", buffer: Buffer.from(md) });
  await a.fill("#setup-code", SETUP); // the first list on a server needs its setup code
  await a.click("#setup-form button[type=submit]");
  await a.locator("#app").waitFor();
  assert.equal(await a.locator("#list-name").innerText(), "Hardware store");
  assert.equal(await a.evaluate(() => document.documentElement.dataset.list), "olive");
  assert.deepEqual(await names(a), ["Garden", "Essentials"], "its sections, and no others");
  assert.deepEqual(await texts(a, "Garden"), ["Hose"]);
  assert.deepEqual(await texts(a, "Essentials"), ["2 bulbs"]);
  assert.deepEqual(await ticked(a), [], "what was ticked before isn't shown as ticked");
  await section(a, "Garden").locator(".add-input").fill("se");
  assert.deepEqual(await section(a, "Garden").locator(".sug .t").allInnerTexts(), ["Seeds"], "but suggested");
  await section(a, "Garden").locator(".add-input").fill("");
  await blur(a);
  await listSettings(a);
  const [dl] = await Promise.all([a.waitForEvent("download"), a.click("#export-list")]);
  await backToList(a);
  assert.equal(readFileSync(await dl.path(), "utf8"), md.replace("## Essentials\n", "## Essentials <!-- rose -->\n"), "and exports as it came in, a section without a colour taking the first not used");

  await toLists(a);
  const txt = "Essentials\n- [ ] 2 eggs\n\nLook out for\n- [ ] Ripe avocados\n- [x] Milk\n";
  await a.setInputFiles("#import-file", { name: "groceries.txt", mimeType: "text/plain", buffer: Buffer.from(txt) });
  await a.locator("#app").waitFor();
  assert.equal(await a.locator("#list-name").innerText(), "", "no setup code the second time, and with no title in the file, an untitled list");
  assert.deepEqual(await names(a), ["Essentials", "Look out for"]);
  assert.deepEqual(await texts(a, "Essentials"), ["2 eggs"]);
  // Each section it reads is a new one, found here by its name.
  const sec = (await section(a, "Essentials").getAttribute("data-sec")), field = "#add-" + sec;
  await a.fill(field, "mi");
  assert.deepEqual(await a.locator("#sug-" + sec + " .t").allInnerTexts(), ["Milk"]);

  await a.fill(field, "Jam");
  await a.focus(field);
  await paste(a, "- [ ] Butter\n- [ ] 2 eggs\nCheese\n");
  assert.deepEqual(await texts(a, "Essentials"), ["2 eggs", "Butter", "Cheese"], "one item a line");
  assert.equal(await a.inputValue(field), "Jam", "and what was typed stays");
  await a.fill(field, "");
  assert.ok(await eventually(async () => (await live(a)) === "Added 2 items, 1 already on the list"));
  await blur(a);
  await a.click("#undo");
  assert.deepEqual(await texts(a, "Essentials"), ["2 eggs"], "in one step to undo");
  await ctx.close();
  assert.deepEqual(errors, []);
});

test("lists come in from Google Keep, chosen first", async () => {
  const errors = [];
  const { ctx, page: a } = await phone(errors);
  await a.goto(BASE + "/");
  await a.locator("#lists").waitFor();
  const note = (title, items, more = {}) => JSON.stringify({ color: "DEFAULT", isTrashed: false, isArchived: false, title, listContent: items.map(([text, isChecked]) => ({ text, isChecked })), userEditedTimestampUsec: 1700000000000000, ...more });
  const takeout = zip([
    { name: "Takeout/Keep/Groceries.json", data: note("Groceries", [["Milk", false], ["Eggs", true], ["2 loaves", false]], { color: "GREEN", userEditedTimestampUsec: 1760000000000000 }) },
    { name: "Takeout/Keep/Garden.json", data: note("Garden", [["Hose", false]], { isArchived: true }) },
    { name: "Takeout/Keep/Idea.json", data: JSON.stringify({ title: "Idea", textContent: "A note, not a list", isTrashed: false }) },
    { name: "Takeout/Keep/Party.json", data: note("", [["Balloons", false]], { userEditedTimestampUsec: 1750000000000000 }) },
  ]);
  await a.setInputFiles("#import-file", { name: "takeout-20261120T101010Z-001.zip", mimeType: "application/zip", buffer: takeout });
  await a.locator("#pick[open]").waitFor();
  assert.deepEqual(await a.locator("#pick-list .pick-name").allInnerTexts(), ["Groceries", "Untitled list", "Garden"], "the checklists, last edited first");
  assert.deepEqual(await a.locator("#pick-list .pick-about").allInnerTexts(), ["2 to tick · Milk, 2 loaves", "1 to tick · Balloons", "Archived · 1 to tick · Hose"]);
  assert.deepEqual(await a.locator("#pick-list .chk").evaluateAll(els => els.map(e => e.checked)), [true, true, false], "all ticked to come in but the archived one");
  await a.locator("#pick-list label", { hasText: "Balloons" }).click();
  await a.locator("#pick-list label", { hasText: "Groceries" }).click();
  assert.ok(await a.locator("#pick-ok").isDisabled(), "nothing to bring in");
  await a.locator("#pick-list label", { hasText: "Groceries" }).click();
  await a.locator("#pick-list label", { hasText: "Garden" }).click();
  await a.click("#pick-ok");
  assert.ok(await eventually(async () => !(await a.locator("#pick").isVisible())));
  await a.fill("#setup-code", SETUP); // the first list on a server needs its setup code
  await a.click("#setup-form button[type=submit]");
  assert.ok(await eventually(async () => (await sheets(a)).length === 2));
  assert.deepEqual(await sheets(a), ["Groceries", "Garden"]);
  assert.equal(await live(a), "Brought in 2 lists");
  await a.locator("#sheets .sheet-open").first().click(); await turned(a);
  assert.equal(await a.locator("#list-name").innerText(), "Groceries");
  assert.equal(await a.evaluate(() => document.documentElement.dataset.list), "green", "in Keep's colour");
  assert.deepEqual(await a.locator("#list .item .text").allInnerTexts(), ["Milk", "2 loaves"], "in one section");
  assert.deepEqual(await names(a), [""], "without a name");
  assert.deepEqual(await ticked(a), [], "what was ticked in Keep isn't shown as ticked");
  await a.fill("#add-ess", "eg");
  assert.deepEqual(await a.locator("#sug-ess .t").allInnerTexts(), ["Eggs"], "but suggested");
  await a.fill("#add-ess", "");
  await blur(a);

  await toLists(a);
  await a.setInputFiles("#import-file", { name: "Idea.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ title: "Idea", textContent: "Words" })) });
  assert.ok(await eventually(async () => (await a.locator("#lists-msg").innerText()) === "There's no list to bring in from Idea.json."), "a text note isn't a list");
  await ctx.close();
  assert.deepEqual(errors, []);
});

test("the people on a list: names on the share sheet, undo says who; three phones end up the same", async () => {
  const t = await pair();
  const { a, b, A, B } = t;
  await toLists(b);
  await b.click("#settings-open"); await turned(b);
  await b.fill("#my-name", "Alex");
  await b.press("#my-name", "Enter");
  await b.click("#settings-close"); await turned(b);
  await b.locator("#sheets .sheet-open").click(); await turned(b);
  await share(a);
  assert.ok(await eventually(async () => (await a.locator("#members").innerText()) === "On this list: you and Alex."));
  assert.ok(await a.locator("#pair-name").isVisible(), "a phone without a name is asked for one where names matter");
  await a.fill("#pair-name-input", "Sam");
  await a.press("#pair-name-input", "Enter");
  await unshare(a);
  await share(b);
  assert.equal(await b.locator("#pair-name").isVisible(), false, "and not once it has one");
  assert.ok(await eventually(async () => (await b.locator("#members").innerText()) === "On this list: you and Sam."), "the others see it");
  await unshare(b);

  const C = await phone(t.errors), c = C.page;
  await c.goto(BASE + "/#k=" + t.key);
  await c.locator("#app").waitFor();
  await share(a);
  assert.ok(await eventually(async () => (await a.locator("#members").innerText()) === "On this list: you, Alex, and 1 phone without a name."));
  await unshare(a);
  await toLists(a);
  assert.equal(await a.locator(".sheet-with").innerText(), "with Alex and 1 other", "the lists page says who else has a list, quietly");
  assert.match(await a.locator("#sheets .sheet-open").getAttribute("aria-label"), /^Shopping list, with Alex and 1 other, /);
  await a.locator("#sheets .sheet-open").click(); await turned(a);
  await a.locator("#app").waitFor();

  await add(a, "ess", "Bread");
  await blur(a);
  await item(a, "Bread").locator(".text").click();
  await a.keyboard.press("End");
  await a.keyboard.type(" (sliced)");
  await a.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).includes("Bread (sliced)")));
  await item(b, "Bread (sliced)").locator(".text").click();
  await b.keyboard.press("Control+A");
  await b.keyboard.type("Sourdough");
  await b.keyboard.press("Enter");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).includes("Sourdough")));
  await a.click("#undo");
  assert.ok(await eventually(async () => /Nothing to undo: Alex already changed it/.test(await live(a))), "undo says who changed it since");

  const phones = [[A, a], [B, b], [C.ctx, c]];
  for (const [ctx, pg] of phones) await offline(ctx, pg);
  await add(a, "ess", "Apples");
  await add(b, "ess", "Pears");
  await add(c, "look", "Figs");
  await item(c, "Sourdough").locator(".boxcell").click();
  for (const [, pg] of phones) await blur(pg);
  await sleep(1900);
  for (const [ctx, pg] of phones) await online(ctx, pg);
  const seen = async pg => [(await texts(pg, "Essentials")).slice().sort().join(), (await texts(pg, "Look out for")).join(), (await ticked(pg)).join()].join("|");
  assert.ok(await eventually(async () => {
    const all = await Promise.all(phones.map(([, pg]) => seen(pg)));
    return all.every(x => x === "Apples,Pears|Figs|Sourdough");
  }, 15000), "edited offline on three phones, the same list on each");
  await C.ctx.close();
  await t.close();
});

test("changing a list's key leaves everyone else with it closed, saying so, until they open the new link; deleting it for everyone closes it for all", async () => {
  const t = await pair();
  const { a, b } = t;
  await add(a, "ess", "Milk");
  await blur(a);
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk"));
  await share(a);
  await a.click("#rekey-open");
  await a.locator("#confirm").waitFor();
  assert.equal(await a.locator("#confirm-title").innerText(), "Remove someone from “Shopping list”?");
  await a.click("#confirm-ok");
  await a.locator("#pair").waitFor(); // then the new link, to share with those who keep it
  const fresh = await openKey(a);
  assert.notEqual(fresh, t.key);
  await unshare(a);
  assert.deepEqual(await texts(a, "Essentials"), ["Milk"], "this phone carries on with the list");
  assert.ok(await eventually(async () => (await b.locator("#status").isVisible()) && (await b.locator("#status-text").innerText()) === "New key", 8000), "the other phone is told");
  await b.click("#status-pill");
  assert.equal(await b.locator("#status-detail").innerText(), "This list moved to a new key. Ask whoever shared it for the new link. What's here stays on this phone until you delete it.", "what happened, and what to do");
  await b.click("#status-pill");
  await add(a, "ess", "Bread");
  await blur(a);
  await sleep(800);
  assert.deepEqual(await texts(b, "Essentials"), ["Milk"], "and gets nothing more, though it keeps what it had");
  assert.equal(await b.locator("#add-ess").isVisible(), false, "a closed list is only read: nothing to add");
  assert.ok(await item(b, "Milk").locator(".chk").isDisabled(), "nor to tick");
  await item(b, "Milk").locator(".text").click();
  assert.equal(await b.locator(".text.editing").count(), 0, "nor to edit");
  assert.ok(await eventually(async () => !(await b.locator("#dock").isVisible())), "nor to undo");
  assert.equal(await b.evaluate(async () => (await import("/store.js")).change("adding", [["x1", "text", "Eggs"]])), null, "nor does the store take a change");
  await blur(b);
  await b.keyboard.press("Control+z");
  assert.deepEqual(await texts(b, "Essentials"), ["Milk"], "and Ctrl+Z changes nothing");
  assert.equal(await b.evaluate(async () => (await import("/store.js")).status().waiting), 0, "nothing waits to be sent");

  await b.goto("about:blank");
  await b.goto(BASE + "/#k=" + fresh);
  await b.locator("#app").waitFor();
  assert.ok(await eventually(async () => (await texts(b, "Essentials")).join() === "Milk,Bread"), "the new link brings the list back");
  await toLists(b);
  assert.ok(await eventually(async () => (await counts(b)).join() === "New key,2 to tick"), "beside the old one");

  assert.ok(await eventually(async () => (await b.locator("#sheets .sheet-card").nth(1).locator(".sheet-with").innerText()) === "with 1 other phone"));
  await b.locator("#sheets .sheet-open").nth(1).click(); await turned(b);
  await listSettings(b);
  assert.equal(await b.locator("#delete-here-what").innerText(), "1 other phone keeps it, and can share it with you again");
  await b.click("#delete-all");
  assert.equal(await b.locator("#confirm-title").innerText(), "Delete “Shopping list” for everyone?");
  assert.equal(await b.locator("#confirm-text").innerText(), "It goes from the server, and nobody can change it any more. The others' phones keep what they have, to read or export, until they delete it. Nothing can bring it back.", "saying what the others keep, and that nothing brings it back");
  await b.click("#confirm-ok");
  assert.equal(await b.locator("#confirm").evaluate(d => d.open), true, "a tap isn't enough");
  await offline(t.B, b);
  await holdOk(b);
  assert.equal(await b.locator("#confirm-error").innerText(), "Couldn't reach the server. Check your connection and try again.", "for everyone, it needs the server");
  assert.equal(await onServer(a, fresh), "200", "and nothing changed");
  await online(t.B, b);
  await holdOk(b);
  await b.locator("#lists").waitFor();
  assert.ok(await eventually(async () => (await counts(b)).join() === "New key"), "held, it goes from this phone");
  assert.ok(await eventually(async () => (await a.locator("#status-text").innerText()) === "List deleted", 8000), "and is deleted for everyone");
  await a.click("#status-pill");
  assert.equal(await a.locator("#status-detail").innerText(), "Someone deleted this list for everyone. What's here stays on this phone, to read or export, until you delete it.");
  await listSettings(a);
  assert.equal(await a.locator("#pair-open").isVisible(), false, "a closed list isn't offered for sharing");
  assert.ok(await a.locator("#list-rename").isDisabled(), "nor renamed");
  assert.equal(await a.locator("#list-colours .swatch").count(), 0, "nor recoloured");
  assert.ok(await a.locator('input[name="ticked"]').first().isDisabled(), "nor its ticked items kept longer");
  assert.equal(await a.locator("#export-list").isVisible(), true, "but it can still be exported");
  assert.equal(await a.locator("#delete-here-name").innerText(), "Delete the list", "and deleted");
  assert.equal(await a.locator("#delete-here-what").innerText(), "What's left here goes for good");
  assert.equal(await a.locator("#delete-all").isVisible(), false, "with no one left to delete it for");
  await a.click("#delete-here");
  assert.equal(await a.locator("#confirm-text").innerText(), "It's no longer on the server. What's left here goes, and nothing can bring it back.");
  await holdOk(a);
  await a.locator("#lists").waitFor();
  assert.ok(await eventually(async () => (await sheets(a)).length === 0), "the deleted list goes from this phone");
  await t.close();
});

test("deleting a list from one phone takes that phone off it for the others, after what it hadn't sent; offline, once back", async () => {
  const t = await pair();
  const { a, b } = t;
  await a.evaluate(async () => (await import("/store.js")).setMyName("Isabelle"));
  assert.ok(await eventually(async () => (await members(b)).join() === "me,Isabelle"));
  await listSettings(b);
  assert.equal(await b.locator("#delete-here-name").innerText(), "Delete from this phone");
  assert.equal(await b.locator("#delete-here-what").innerText(), "Isabelle keeps it, and can share it with you again");
  await b.click("#delete-here");
  assert.equal(await b.locator("#confirm-title").innerText(), "Delete “Shopping list” from this phone?");
  assert.equal(await b.locator("#confirm-text").innerText(), "Isabelle keeps it, and can share it with you again. On this phone it goes now, with no Undo.");
  await b.click("#confirm-ok");
  await b.locator("#lists").waitFor();
  assert.deepEqual(await sheets(b), [], "someone else keeps it: one tap takes it off this phone");
  assert.ok(await eventually(async () => (await members(a)).join() === "me"), "and the other phone stops counting it");
  assert.equal(await onServer(a, t.key), "200", "it stays on the server, for them");

  // Back with the link, then offline: what it adds, and that it leaves, wait until it's back.
  assert.ok(await settled(b));
  await b.goto(BASE + "/#k=" + t.key);
  await b.locator("#app").waitFor();
  assert.ok(await eventually(async () => (await members(a)).length === 2), "its link puts the phone back on the list");
  await offline(t.B, b);
  await add(b, "ess", "Eggs");
  await blur(b);
  await listSettings(b);
  await b.click("#delete-here");
  await b.click("#confirm-ok");
  await b.locator("#lists").waitFor();
  assert.equal((await index(b)).leaving.length, 1, "what it has to send waits, out of sight");
  assert.ok(await settled(b));
  await t.B.setOffline(false);
  await b.reload(); // closed meanwhile: it goes as the app opens again
  await b.locator("#lists").waitFor();
  assert.ok(await eventually(async () => (await index(b)).leaving.length === 0), "then goes");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).includes("Eggs")), "what it added offline reaches the others first");
  assert.ok(await eventually(async () => (await members(a)).join() === "me"), "then that it left");
  await t.close();
});

test("deleting a list nobody else has closes it on the server, unless someone joined meanwhile", async () => {
  const t = await pair();
  const { a, b } = t;
  // b leaves, so a is alone on it; then a, offline, deletes it, as b comes back.
  await listSettings(b);
  await b.click("#delete-here");
  await b.click("#confirm-ok");
  assert.ok(await eventually(async () => (await members(a)).join() === "me"));
  await offline(t.A, a);
  await listSettings(a);
  assert.equal(await a.locator("#delete-here-what").innerText(), "Nobody else has it: it goes for good, from the server too");
  await a.click("#delete-here");
  await holdOk(a);
  await a.locator("#lists").waitFor();
  assert.equal((await index(a)).leaving.length, 1, "offline, its closing waits");
  assert.ok(await settled(b));
  await b.goto(BASE + "/#k=" + t.key);
  await b.locator("#app").waitFor();
  assert.ok(await eventually(async () => (await members(b)).length === 2), "someone joins meanwhile");
  assert.ok(await eventually(() => b.evaluate(async () => (await import("/store.js")).status().waiting === 0)), "and the server has it");
  await online(t.A, a);
  assert.ok(await eventually(async () => (await index(a)).leaving.length === 0), "back online, it goes");
  assert.equal(await a.locator("#lists-msg").innerText(), "“Shopping list” stays on the server: someone had joined it.", "and says the list was kept");
  assert.equal(await onServer(a, t.key), "200", "for them");
  assert.ok(await eventually(async () => (await members(b)).join() === "me"), "this phone only left it");
  await t.close();
});

test("one link sets up another phone with every list", async () => {
  const p = await alone();
  const a = p.page;
  await add(a, "ess", "Milk");
  await toLists(a);
  await newList(a, "Hardware store");
  await add(a, "ess", "Screws");
  await blur(a);
  await toLists(a);
  await a.click("#settings-open"); await turned(a);
  await a.click("#phone-open");
  await a.locator("#pair").waitFor();
  assert.equal(await a.locator("#pair-title").innerText(), "Set up another phone");
  assert.equal(await a.locator("#people").isVisible(), false, "no people: it's for this phone's owner");
  await a.click("#pair-close");
  assert.equal(await a.locator("#settings").evaluate(d => d.open), true, "and closes back onto Settings");
  const keys = (await index(a)).lists.map(e => e.key);
  const other = await phone(p.errors), o = other.page;
  await o.goto(BASE + "/#k=" + keys.join("."));
  await o.locator("#lists").waitFor();
  assert.ok(await eventually(async () => (await sheets(o)).join() === "Shopping list,Hardware store" && (await counts(o)).join() === "1 to tick,1 to tick"));
  await other.ctx.close();
  await p.close();
});

test("a list changed with a newer Panier is left alone", async () => {
  const t = await pair();
  const { a, b } = t;
  // A newer Panier on a third phone asks for format 99.
  await sendAs(b, t.key, [{ d: "newer", o: [["@list", "format", 99, Date.now() + 1000]] }]);
  assert.ok(await eventually(async () => (await a.locator("#status").isVisible()) && (await a.locator("#status-text").innerText()) === "Update Panier", 8000));
  assert.ok(await eventually(async () => !(await a.locator("#add-ess").isVisible())), "it is only read: nothing to add");
  assert.equal((await stored(a)).outbox.length, 0, "and nothing to send");
  await toLists(a);
  assert.deepEqual(await counts(a), ["Update Panier to open it"]);
  await t.close();
});

test("changes this app couldn't have written are passed over, and the list keeps syncing", async () => {
  const t = await pair();
  const { a, b } = t;
  const now = Date.now();
  // A broken or hostile phone with the key: a change that isn't a list of changes, one that
  // reaches for the page's objects, wrong types, and times that would stop the clock.
  await sendAs(b, t.key, [
    { d: "odd", o: "not a list" },
    { d: "odd", o: [["__proto__", "polluted", true, now], ["x1", "constructor", "?", now], ["toString", "text", "Nope", now]] },
    { d: "odd", o: [["x2", "text", { not: "text" }, now], ["x3", "text", "Late", 1e300], ["x4", "text", "Never", "soon"]] },
    { d: 42, o: [["x5", "text", "From no phone", now]] },
  ]);
  await add(b, "ess", "Bread");
  assert.ok(await eventually(async () => (await texts(a, "Essentials")).join() === "Bread"), "what came after still arrives");
  assert.equal(await a.evaluate(() => ({}).polluted), undefined, "nothing reached the page's objects");
  const st = await stored(a);
  assert.ok(Number.isSafeInteger(st.clock) && st.clock < now + 60000, "the clock still moves");
  const kept = Object.entries(st.items).filter(([id, f]) => !/^[@#]/.test(id) && !(f.text && typeof f.text[0] === "string"));
  assert.deepEqual(kept.map(([id]) => id), [], "nothing of it was kept");
  assert.deepEqual(Object.keys(st.items).filter(id => /^x\d$/.test(id)), []);
  await t.close();
});

test("opening a list leaves it still, and from the keyboard the cursor follows between the lists page and the list", async () => {
  const p = await alone();
  const a = p.page;
  for (const x of ["Milk", "Bread"]) await add(a, "ess", x);
  await blur(a);
  await toLists(a);
  const lid = (await index(a)).open;
  await a.locator("#sheets .sheet-open").focus();
  await a.keyboard.press("Enter");
  await a.locator("#app").waitFor();
  assert.equal(await a.evaluate(() => document.activeElement.id), "list-name", "the cursor moves to the list's name");
  await sleep(1500);
  assert.equal(await a.evaluate(() => [...document.querySelectorAll("#list .item")].filter(el => /lifted|pressing/.test(el.className) || el.getAnimations().length).length), 0, "nothing lifts or moves by itself");
  await a.focus("#lists-open");
  await a.keyboard.press("Enter");
  await a.locator("#lists").waitFor();
  assert.equal(await a.evaluate(() => document.activeElement.dataset.fk), "sheet-" + lid, "back on the lists page, it returns to that list's sheet");
  await a.keyboard.press("Enter");
  await a.locator("#app").waitFor();
  await a.focus("#lists-open");
  await a.keyboard.press("Enter");
  await a.locator("#lists").waitFor();
  await p.close();
});

test("on a slow phone, a step back in history that lands late undoes nothing that came after it", async () => {
  const p = await alone();
  const a = p.page;
  await add(a, "ess", "Milk");
  await blur(a);
  // Each step back lands most of a second late, as on a busy phone.
  await a.evaluate(() => { const back = history.back.bind(history); history.back = () => setTimeout(back, 800); });
  await toLists(a);
  await a.locator("#sheets .sheet-open").click(); await turned(a);
  await sleep(1500);
  assert.equal(await a.locator("#app").isVisible(), true, "the list opened at once stays open");
  await a.goBack(); await turned(a);
  await a.locator("#lists").waitFor();
  await a.click("#settings-open"); await turned(a);
  await a.click("#phone-open");
  await sleep(1500);
  assert.equal(await a.locator("#pair").isVisible(), true, "a sheet opened from another stays open");
  await a.goBack(); await turned(a);
  assert.ok(await eventually(async () => !(await a.locator("#pair").isVisible()) && (await a.locator("#settings").isVisible())), "back closes it, onto Settings");
  await a.goBack(); await turned(a);
  assert.ok(await eventually(async () => !(await a.locator("#settings").isVisible()) && (await a.locator("#lists").isVisible())), "and back again, onto the lists page");
  await a.locator("#sheets .sheet-open").click(); await turned(a);
  await share(a);
  await a.click("#pair-close");
  await backToList(a);
  await toLists(a);
  await sleep(2500);
  assert.equal(await a.locator("#lists").isVisible(), true, "three steps back, one after the other, land on the lists page");
  assert.ok(await eventually(() => a.evaluate(() => JSON.stringify(history.state) === "{}")), "and history follows, one step after the other");
  await p.close();
});
