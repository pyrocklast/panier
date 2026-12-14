// The list on screen: its sections and items, and everything done to them.

import * as store from "./store.js";
import { t, plural, q, when } from "./i18n.js";
import { pastedItems } from "./md.js";
import { state, readOnly, listName, listColor, tickedDays, draftsKey } from "./state.js";
import { implied, COLORS, PALETTE, LIST_COLORS, MAX_ITEM, MAX_SECTION, LIST, BEFORE_MS, fold, splitQty, nameKey, bare, retext, fromHint, clean, between, layout } from "./model.js";
import { $, h, icon, fillText, addRow, emptyField, announce, activeFk, buzz, setRows, reduceMotion } from "./dom.js";
import { whenTapEnds, bindPress, beginDrag } from "./press.js";
import { float, landAll, snapshot, glide, fly, shift, shuffle, foldAway, foldOver, dye, MOTION } from "./motion.js";
import { editInPlace, palette } from "./edit.js";
import { noteUndo, paintDock, paintStatus } from "./bar.js";
import { openSheet, confirmSheet } from "./sheets.js";

const SETTLE_MS = 1500;

let items = [];
let sections = []; // the sections on screen, in order
let sectionInfo = new Map(); // every section ever seen, for names and colours
const settling = new Set();
let settleTimer = null, renderPending = false;
let flashId = null, flashQuiet = false; // the item to bring into view at the next redraw, tinted unless quiet
const ui = { sugSec: null, sug: [], sugIndex: -1, sugCol: 0, basketOpen: true, folded: new Set() }; // folded: sections folded on this phone
let wasReadOnly = false; // as the list on screen was last drawn

const find = id => items.find(i => i.id === id);
// A section by name; the one without a name, alone at the top, goes by the list's, and
// beside others says it has none.
const nameOf = id => { const s = sectionInfo.get(id); return s ? s.name || (sections.length > 1 ? t("Untitled section") : listName()) : t("this section"); };
const colorOf = id => (sectionInfo.has(id) ? sectionInfo.get(id).color : "muted");
const isShown = id => sections.some(s => s.id === id);
const inList = i => !i.checked || settling.has(i.id);
const shown = sec => items.filter(i => i.section === sec && inList(i)).sort((a, b) => a.pos - b.pos || (a.id < b.id ? -1 : 1));
const maxPos = sec => shown(sec).reduce((m, i) => Math.max(m, i.pos), 0);
// Since when ticked items stay in view, as the list's settings say: a day, a week, a
// month, or always.
const since = () => { const d = tickedDays(); return d ? Date.now() - d * 864e5 : -Infinity; };
const onScreen = i => inList(i) || i.checkedAt >= since();

function computeSections() {
  const typing = Object.entries(shells).filter(([, sh]) => sh.input.value.trim()).map(([id]) => id);
  const l = layout(store.sections(), items, typing, inList);
  sectionInfo = l.all;
  // Once sections have names, the one without has a place only while it holds something
  // to tick, under a heading like theirs, to be named: nothing new goes outside a section.
  const holds = id => typing.includes(id) || items.some(i => i.section === id && inList(i));
  sections = l.shown.some(s => s.name) ? l.shown.filter(s => s.name || holds(s.id)) : l.shown;
}

/* ---------- Changes ---------- */

// act records one undoable step and redraws. With note, the undo button shows that name
// for a few seconds: what a tap on it would bring back.
function act(label, ops, opts = {}) {
  const fk = opts.focusKey || activeFk();
  if (!store.change(label, ops)) return false;
  noteUndo(opts.note);
  items = store.items();
  if (opts.leaving) whenTapEnds(leftPaint);
  else paint(fk, opts.animate, !!opts.focusKey);
  return true;
}
// The redraw after leaving a field shows what was added at once, and leaves alone what
// that tap started: an item being edited isn't touched, and what the cursor went to stays
// put on screen, even when the new item lands above it. A drag is left to finish first.
function leftPaint() {
  if (state.drag) { renderPending = true; return; }
  const held = document.activeElement !== document.body && document.activeElement;
  const before = held && held.getBoundingClientRect().top;
  paint(null, false);
  if (held && held.isConnected) window.scrollBy(0, held.getBoundingClientRect().top - before);
}
// paint redraws, keeping the cursor where it was: on the redrawn copy of the focused
// element, or on fk when the action asked to move it. If you've moved the cursor
// yourself in the meantime, it stays where you put it.
// With animate, things glide from where they were (see Motion); snap is where they
// were, when the caller has already taken it.
function paint(fk, animate, move = false, snap = null) {
  landAll(); // anything still flying lands first
  const was = document.activeElement;
  if (animate !== false && !reduceMotion.matches && !state.drag) snap = snap || snapshot();
  render();
  if (fk) {
    const t = document.querySelector('[data-fk="' + fk + '"]');
    const now = document.activeElement;
    const untouched = now === was || !now || now === document.body;
    // A row that changed place lost the cursor on the way; it gets it back.
    if (t && t !== now && untouched && (move || !was || !was.isConnected || was === t)) t.focus({ preventScroll: true });
  }
  if (snap) glide(snap);
}
// Takes in what the store holds now, including the other phones' changes.
function sync() {
  renderPending = false;
  items = store.items();
  for (const id of [...settling]) { const it = find(id); if (!it || !it.checked) settling.delete(id); }
}
// Changes from the other phones wait while you are editing or dragging, and appear
// without motion, so nothing slides away just as you reach for it.
export function refreshFromStore() {
  if (state.view !== "list") return;
  if (state.editing || state.drag) { renderPending = true; return; }
  sync();
  paint(activeFk(), false);
}
// Undo reverses only what is still as you left it: if someone has changed it since, it
// says who, by the name they gave, if any.
function step(fn, done, nothing) {
  const r = fn();
  if (!r) return;
  noteUndo(null);
  announce(r.done ? t(done, { x: r.label }) : t(nothing, { x: (r.by && store.memberName(r.by)) || t("someone else") }));
  refreshFromStore();
  scheduleSettle();
}
export const undo = () => { if (!readOnly()) step(store.undo, "Undid {x}", "Nothing to undo: {x} already changed it"); };
export const redo = () => { if (!readOnly()) step(store.redo, "Redid {x}", "Nothing to redo: {x} already changed it"); };

// Ticked items stay put briefly, then all move to the ticked group together.
function scheduleSettle() {
  clearTimeout(settleTimer);
  if (!settling.size) return;
  settleTimer = setTimeout(() => {
    if (state.editing || state.drag) return scheduleSettle();
    settling.clear();
    paint(activeFk());
  }, SETTLE_MS);
}

// A row can outlive its item for a moment: deleted on another phone while this one was
// editing. Whatever is done to it then does nothing.
function toggle(id, checked) {
  const it = find(id);
  if (readOnly() || !it) return;
  const fromList = !it.checked;
  const wasSettling = settling.has(id);
  if (checked) {
    if (fromList) settling.add(id);
    buzz(12);
    announce(t("{x} ticked", { x: it.text }));
    act(t("ticking {x}", { x: q(it.text) }), [[id, "checked", true], [id, "checkedAt", Date.now()]], { animate: false });
  } else {
    settling.delete(id);
    const ops = [[id, "checked", false]]; // when it was ticked, and who by, stay for undo
    if (!wasSettling) {
      // Back in its section, if it still has one; the one without a name counts, and shows again.
      const own = sectionInfo.get(it.section), sec = own && (isShown(it.section) || !own.name) && !own.deleted ? it.section : sections[0].id;
      ops.push([id, "section", sec], [id, "pos", maxPos(sec) + 1]);
    }
    announce(t("{x} back on the list", { x: it.text }));
    act(t("unticking {x}", { x: q(it.text) }), ops, { animate: !wasSettling });
  }
  scheduleSettle();
}
function loadDrafts() {
  try { return JSON.parse(localStorage.getItem(draftsKey())) || {}; } catch (_) { return {}; }
}
function saveDraft(sec, text) {
  const d = loadDrafts();
  if (text) d[sec] = text; else delete d[sec];
  try { if (Object.keys(d).length) localStorage.setItem(draftsKey(), JSON.stringify(d)); else localStorage.removeItem(draftsKey()); } catch (_) {}
}
function clearAdd(sec) {
  emptyField(shells[sec].input);
  saveDraft(sec, "");
  if (ui.sugSec === sec) closeSug(); // not another field's, typed into just after leaving this one
}
// Puts an item ticked before back on the list as text, into sec: picked from its
// suggestion, or, when added, typed in full. When it was ticked doesn't matter once it's
// back, so it isn't written: the change stays under 256 bytes (see store.js).
function revive(id, sec, text, opts = {}, added = false) {
  clearAdd(sec);
  text = clean(text);
  settling.delete(id);
  flashId = id;
  announce(added ? t("Added {x}", { x: text }) : t("{x} back on the list", { x: text }));
  act(added ? t("adding {x}", { x: q(text) }) : t("putting back {x}", { x: q(text) }),
    [[id, "text", text], [id, "section", sec], [id, "pos", maxPos(sec) + 1], [id, "checked", false]], opts);
}
// submitAdd adds what was typed into a section's "Add item" field: on Enter, or, with
// leaving, when you leave the field or reopen the app with text still in it. It adds
// just what was typed: a suggestion comes back only when tapped, or picked with the
// arrow keys.
function submitAdd(sec, leaving = false) {
  const opts = leaving ? { leaving: true } : {};
  const text = clean(shells[sec].input.value);
  const pick = !leaving && ui.sugSec === sec && ui.sugIndex >= 0 && ui.sug[ui.sugIndex];
  if (pick) return ui.sugCol ? forget(pick.id, sec, true) : revive(pick.id, sec, fromHint(pick.text, text));
  if (!text) { clearAdd(sec); return; }
  const same = items.filter(i => nameKey(i.text) === nameKey(text));
  const ex = same.find(inList) || same[0];
  // The same name ticked before: that item comes back, as typed, rather than a copy.
  if (ex && ex.checked && !settling.has(ex.id)) return revive(ex.id, sec, text, opts, true);
  clearAdd(sec);
  if (ex) { // already on the list: highlighted, with the quantity just typed, if any
    flashId = ex.id;
    const now = retext(ex.text, text);
    announce(now !== ex.text ? t("{x} is already on the list, now {y}", { x: ex.text, y: now }) : t("{x} is already on the list", { x: ex.text }));
    if (now !== ex.text) act(t("changing {x}", { x: q(ex.text) }), [[ex.id, "text", now]], opts);
    else if (leaving) whenTapEnds(leftPaint);
    else paint(null, false);
    return;
  }
  const id = store.newId();
  flashId = id;
  flashQuiet = true; // just typed, right above the field: it needs no pointing out
  announce(t("Added {x}", { x: text }));
  // A new item is unticked without saying so; "deleted: false" is what lets undo remove it.
  act(t("adding {x}", { x: q(text) }), [[id, "text", text], [id, "section", sec], [id, "pos", maxPos(sec) + 1], [id, "deleted", false]], opts);
}
// Several lines pasted into an Add item field: one item each, in that section, in one
// step to undo. Names already on the list stay as they are; those ticked before come back.
// Lines ticked in Markdown ("- [x]") are kept as ticked before, to be suggested.
function addMany(sec, pasted) {
  closeSug(); // what was typed before stays in the field
  const ops = [], seen = new Set(), old = Date.now() - BEFORE_MS;
  let added = 0, had = 0, pos = maxPos(sec);
  for (const p of pasted) {
    const text = clean(p.text), k = nameKey(text);
    if (!text || seen.has(k)) continue;
    seen.add(k);
    const same = items.filter(i => nameKey(i.text) === k);
    const ex = same.find(inList) || same[0];
    if (ex && (inList(ex) || p.checked)) { had++; continue; }
    const id = ex ? ex.id : store.newId();
    ops.push([id, "text", text], [id, "section", sec], [id, "pos", ++pos], ex ? [id, "checked", false] : [id, "deleted", false]);
    if (p.checked) ops.push([id, "checked", true], [id, "checkedAt", old]);
    added++;
  }
  const already = had ? plural(had, "{n} already on the list", "{n} already on the list") : "";
  if (!added) { announce(already); paint(null, false); return; }
  announce(plural(added, "Added {n} item", "Added {n} items") + (already ? ", " + already : ""));
  act(plural(added, "adding {n} item", "adding {n} items"), ops);
}
function del(id, opts) {
  const it = find(id);
  if (readOnly() || !it) return;
  settling.delete(id);
  announce(t("Deleted {x}", { x: it.text }));
  act(t("deleting {x}", { x: q(it.text) }), [[id, "deleted", true]], { ...opts, note: it.text });
}
function nudge(id, dir) {
  const it = find(id);
  if (readOnly() || !it) return;
  const list = shown(it.section);
  const other = list[list.indexOf(it) + dir];
  if (other) {
    act(t("moving {x}", { x: q(it.text) }), [[id, "pos", other.pos], [other.id, "pos", it.pos]], { focusKey: "chk-" + id });
    return;
  }
  const next = sections[sections.findIndex(s => s.id === it.section) + dir];
  if (!next) return;
  setFold(next.id, false); // it opens, so the item and the cursor stay in view
  const l = shown(next.id);
  const pos = dir > 0 ? (l.length ? l[0].pos - 1 : 1) : maxPos(next.id) + 1;
  announce(t("{x} moved to {y}", { x: it.text, y: nameOf(next.id) }));
  act(t("moving {x}", { x: q(it.text) }), [[id, "section", next.id], [id, "pos", pos]], { focusKey: "chk-" + id });
}

// A new section goes at the end of the list, in the first colour not used yet.
const freeColor = () => { const used = new Set(sections.map(s => s.color)); return PALETTE.find(c => !used.has(c)) || PALETTE[sectionInfo.size % PALETTE.length]; };
function makeSection(id, name, color) {
  const key = "#" + id, pos = sections.reduce((m, s) => Math.max(m, s.pos), 0) + 1;
  announce(t("Added section {x}", { x: name }));
  act(t("adding section {x}", { x: q(name) }), [[key, "name", name], [key, "pos", pos], [key, "color", color], [key, "deleted", false]], { animate: false });
}
// A list without a heading: its one section has no name.
const plainList = () => sections.length === 1 && !sections[0].name;
function renameSection(id, name) {
  const info = sectionInfo.get(id);
  announce(t("Renamed section to {x}", { x: name }));
  act(t("renaming section {x}", { x: q(info.name || t("Untitled section")) }), [["#" + id, "name", name, implied(id, "name")]], { leaving: true });
}
// A section can be deleted while another stays; what's still to tick in it goes with it.
const toTick = id => items.filter(i => i.section === id && !i.checked);

/* ---------- A name as it's typed ---------- */

// A name being typed, in a section's sheet or the list's settings, shows at once where the
// name is, before it's kept as one change: key is LIST or a section's "#id", text null once
// it's kept, or while the field is empty, which shows the name it had.
let naming = null;
const shownName = (key, name) => (naming && naming.key === key ? naming.text : name);
export function previewName(key, text) {
  naming = text ? { key, text } : null;
  if (key === LIST) {
    const name = shownName(LIST, store.listName() || "");
    if (state.editing !== LIST) $("#list-name").textContent = name;
    document.title = name || "Panier";
  } else {
    const sh = shells[key.slice(1)], info = sectionInfo.get(key.slice(1));
    if (sh && info) sh.name.textContent = shownName(key, info.name);
  }
}

/* ---------- Sections, in the list's settings ---------- */

// The list's settings list its sections, in order, each in its colour, with its colour's
// name and how many are left to tick in it, opening its sheet; then Add a section. A plain
// list says so, and its first section is the heading for the items already there, so no
// section is ever left without a name beside others. The rows are kept from one paint to
// the next, so what the other phones do leaves the cursor where it is.
const colourName = c => t((COLORS.find(([k]) => k === c) || [, "Ink"])[1]);
const secRows = new Map();
export function paintSectionRows(opening) {
  if (!opening && !$("#list-settings").open) return;
  const ul = $("#section-rows"), plain = plainList();
  $("#set-sections").hidden = readOnly();
  $("#sections-sum").hidden = !plain;
  $("#sections-sum").textContent = t("None yet: the list is one plain sheet.");
  const here = plain ? toTick(sections[0].id).length : 0;
  $("#section-add-what").textContent = !plain ? t("At the end of the list")
    : here ? plural(here, "First, a heading for the item already here", "First, a heading for the {n} items already here")
    : t("Headings to group items, each in its colour");
  const shown = plain ? [] : sections, focused = ul.contains(document.activeElement) ? [...ul.children].indexOf(document.activeElement.closest("li")) : -1;
  let lost = false;
  for (const [id, li] of secRows) {
    if (shown.some(s => s.id === id)) continue;
    if (li.contains(document.activeElement)) lost = true;
    li.remove(); secRows.delete(id);
  }
  shown.forEach((s, i) => {
    let li = secRows.get(s.id);
    if (!li) {
      const b = h("button", { type: "button", class: "row sec-row" }, h("span"), h("span", { class: "row-d" }));
      b.addEventListener("click", () => openSection(s.id));
      secRows.set(s.id, li = h("li", {}, b));
    }
    const b = li.firstChild, left = toTick(s.id).length;
    if (b.dataset.color !== s.color) b.dataset.color = s.color;
    b.classList.toggle("unnamed", !s.name);
    b.firstChild.textContent = s.name || t("Untitled section");
    b.lastChild.textContent = colourName(s.color) + " · " + (left ? plural(left, "{n} to tick", "{n} to tick") : t("nothing to tick"));
    if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i]);
  });
  // A row gone from under the cursor hands it to the one now in its place, or Add.
  if (lost) ul.children[Math.min(focused, ul.children.length - 1)].firstChild.focus();
}

/* ---------- A section's own sheet ---------- */

// A section's row, in the list's settings, opens its sheet over them: its name at the top,
// written as its heading is and typed there, its colours with the chosen one named, and
// deleting it. Both apply at once, there and on the list: a colour as it's tapped, the name
// as it's typed, kept as one change as you leave its field, with Enter, Done, or closing the
// sheet, Escape included; Undo is the way back. The keyboard comes up only when its field
// is tapped, unless the section has no name yet. Another phone's changes show in it as they
// come; deleted there, or the list closed, it closes.
// Add a section opens it for one not made yet, keyboard up: it's made, at the end of the
// list, as its name is kept, and the sheet carries on with it; left without a name, nothing
// is made. On a plain list, it opens the one section there is, to give its items a heading.
const NEW = "+"; // the sheet's section, before it's made
let sheetSec = null, newColor = null;
export function openSection(id) {
  if (readOnly() || !sectionInfo.has(id)) return;
  sheetSec = id;
  const field = $("#section-rename");
  field.value = sectionInfo.get(id).name || "";
  paintSection();
  openSheet($("#section-sheet"));
  if (!sectionInfo.get(id).name) field.focus();
}
export function newSection() {
  if (readOnly()) return;
  if (plainList()) return openSection(sections[0].id);
  sheetSec = NEW;
  newColor = freeColor();
  $("#section-rename").value = "";
  paintSection();
  openSheet($("#section-sheet"));
  $("#section-rename").focus();
}
function paintSection() {
  const dlg = $("#section-sheet"), id = sheetSec, info = id === NEW ? { name: "", color: newColor } : id && sectionInfo.get(id);
  if (!dlg.open && !id) return;
  if (!info || readOnly()) { if (dlg.open) dlg.close(); return; }
  // Opened by Add a section, it's called that, and its colours are this section's.
  const adding = id === NEW || plainList(), field = $("#section-rename");
  const called = info.name || (adding ? t("this section") : t("Untitled section"));
  dlg.setAttribute("aria-label", info.name || (adding ? t("Add a section") : called));
  dlg.style.setProperty("--sec", "var(--" + info.color + ")");
  dlg.dataset.color = info.color;
  if (document.activeElement !== field) field.value = info.name || "";
  field.placeholder = adding ? "" : called; // emptied, it says the name it keeps
  // Without a name, beside nothing else, the section is the heading for the items already there.
  const here = id === NEW || info.name ? 0 : toTick(id).length;
  $("#section-name-label").textContent = here ? plural(here, "A heading for the item already here", "A heading for the {n} items already here") : t("Name");
  // The colours are drawn again only when what they show changes, so the cursor stays on them.
  const colours = $("#section-colours"), drawn = called + "\n" + info.color;
  if (colours.dataset.drawn !== drawn) {
    colours.dataset.drawn = drawn;
    colours.replaceChildren(palette(called, COLORS, info.color, id === NEW ? c => { newColor = c; paintSection(); } : (c, label) => recolour(id, c, label)));
  }
  $("#section-colour").textContent = t("Colour: {x}", { x: colourName(info.color) });
  const n = id === NEW ? 0 : toTick(id).length;
  $("#section-delete").closest("li").hidden = id === NEW || sections.length < 2; // the last one stays
  $("#section-delete-what").textContent = n ? plural(n, "With {n} item still to tick", "With {n} items still to tick") : t("Undo brings it back");
}
// The name typed shows as it's typed, and is kept, as one change, as its field is left;
// left empty, it goes back to what it was. The name kept shows at once, in the heading
// and the field, though the redraw that writes it from the list waits for the tap to end.
function keepName() {
  const field = $("#section-rename"), id = sheetSec, info = id && sectionInfo.get(id);
  if (id === NEW) {
    const name = clean(field.value, MAX_SECTION);
    if (name) makeSection(sheetSec = store.newId(), name, newColor);
    return;
  }
  if (!info) return;
  const typed = clean(field.value, MAX_SECTION), kept = typed || info.name;
  if (kept !== info.name) renameSection(id, kept);
  previewName("#" + id, kept || null);
  naming = null;
  field.value = kept || "";
}
$("#section-rename").addEventListener("input", e => {
  if (sectionInfo.has(sheetSec)) previewName("#" + sheetSec, clean(e.target.value, MAX_SECTION) || null);
});
$("#section-rename").addEventListener("change", keepName);
$("#section-rename").addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); keepName(); $("#section-sheet").close(); }
});
$("#section-done").addEventListener("click", () => $("#section-sheet").close());
$("#section-sheet").addEventListener("close", () => { keepName(); sheetSec = null; });
// With items still to tick, it asks first, over its sheet, saying what goes with it.
$("#section-delete").addEventListener("click", () => {
  const id = sheetSec, left = toTick(id);
  const go = () => { $("#confirm").close(); $("#section-sheet").close(); deleteSection(id); };
  if (!left.length) return go();
  confirmSheet({
    title: t("Delete {x}?", { x: q(nameOf(id)) }),
    text: left.length === 1 ? t("{x} goes with it. Undo brings both back.", { x: q(left[0].text) })
      : t("Its {n} items still to tick go with it. Undo brings them all back.", { n: left.length }),
    ok: t("Delete"),
    run: go,
  });
});
// Its items still to tick go with it, in the same change, so one Undo brings them all
// back; the cursor goes to the section that takes its place.
function deleteSection(id) {
  const name = nameOf(id), at = sections.findIndex(s => s.id === id), next = sections[at + 1] || sections[at - 1];
  announce(t("Deleted section {x}", { x: name }));
  act(t("deleting section {x}", { x: q(name) }), [...toTick(id).map(i => [i.id, "deleted", true]), ["#" + id, "deleted", true, false]],
    { note: name, focusKey: next && "fold-" + next.id });
}

/* ---------- Editing ---------- */

// Editing in place, here: the row is rewritten at the next redraw, and what the other
// phones changed meanwhile shows once the text is left as it was.
const edit = (span, o) => editInPlace(span, {
  ...o,
  onDone: () => { if (o.onDone) o.onDone(); if (rows.has(o.key)) rows.get(o.key).shown = null; },
  onUnchanged: () => { if (renderPending) whenTapEnds(refreshFromStore); },
});
function editItem(span, id, x, y, caret) {
  if (readOnly() || !find(id)) return;
  const orig = find(id).text;
  const row = span.closest(".item");
  edit(span, {
    key: id, row, orig, max: MAX_ITEM, x, y, caret, fill: fillText,
    onDelete: () => del(id), deleteLabel: t("Delete {x}", { x: orig }),
    onSplit: (first, second, glue) => splitItem(id, first, second, glue),
    canJoin: text => !!joinTarget(id, text),
    onJoin: text => joinItem(id, text),
    // Hidden at once but redrawn after the tap, so nothing moves under your finger.
    onEmpty: () => { row.style.visibility = "hidden"; del(id, { leaving: true }); },
    onSave: text => {
      const dup = items.find(i => i.id !== id && nameKey(i.text) === nameKey(text));
      if (dup && onScreen(dup)) {
        flashId = dup.id;
        announce(t("{x} is already on the list", { x: dup.text }));
        whenTapEnds(leftPaint);
        return false;
      }
      const ops = [[id, "text", text]];
      if (dup) ops.push([dup.id, "deleted", true]);
      announce(t("Renamed to {x}", { x: text }));
      act(t("renaming {x}", { x: q(orig) }), ops, { leaving: true });
    },
  });
}

// Enter inside an item's text splits it in two: the first part stays, the second becomes
// the next item, ready to edit. As when adding or renaming, a part that's already on the
// list isn't added twice, and one ticked before comes back.
let lastSplit = null; // so Backspace can join the two parts back exactly
function splitItem(id, first, second, glue) {
  const it = find(id);
  const dupOf = text => items.find(i => i.id !== id && nameKey(i.text) === nameKey(text));
  const sib = shown(it.section), k = sib.indexOf(it);
  const pos = between(it.pos, k >= 0 && sib[k + 1] ? sib[k + 1].pos : null);
  const ops = [];
  let next = null; // the item to carry on editing
  let msg = t("Split into {x} and {y}", { x: first, y: second });
  const d1 = dupOf(first), kept = !(d1 && onScreen(d1));
  if (!kept) { ops.push([id, "deleted", true]); flashId = d1.id; }
  else { ops.push([id, "text", first]); if (d1) ops.push([d1.id, "deleted", true]); }
  const here = nid => [[nid, "section", it.section], [nid, "pos", pos], [nid, "checked", it.checked], [nid, "checkedAt", it.checkedAt]];
  const d2 = dupOf(second);
  if (nameKey(second) === nameKey(first)) { /* "milk milk": one is enough */ }
  else if (d2 && inList(d2)) { flashId = d2.id; msg = t("{x} is already on the list", { x: d2.text }); }
  else if (d2) { ops.push([d2.id, "text", second], ...here(d2.id)); next = d2.id; } // ticked before: back as typed
  else {
    next = store.newId();
    ops.push([next, "text", second], ...here(next), [next, "deleted", false]);
    if (kept) lastSplit = { a: id, b: next, glue };
  }
  if (next && settling.has(id)) settling.add(next);
  announce(msg);
  // Nothing to save when the second part was already on the list: just redraw.
  if (!act(t("splitting {x}", { x: q(it.text) }), ops, { animate: false })) paint(activeFk(), false);
  const span = next && document.getElementById("txt-" + next);
  if (span) editItem(span, next, null, null, 0);
}

// Backspace at the very start of an item joins it onto the item above, the reverse of
// Enter; an empty item is simply deleted. The cursor lands where the two meet.
function joinTarget(id, text) {
  const it = find(id), sib = shown(it.section), k = sib.indexOf(it);
  const prev = k > 0 ? sib[k - 1] : null;
  return prev && prev.text.length + 1 + text.length <= MAX_ITEM ? prev : null;
}
function joinItem(id, text) {
  const it = find(id), prev = joinTarget(id, text);
  const glue = !text ? "" : lastSplit && lastSplit.a === prev.id && lastSplit.b === id ? lastSplit.glue : " ";
  lastSplit = null;
  const joined = prev.text + glue + text;
  announce(text ? t("Joined into {x}", { x: joined }) : t("Deleted {x}", { x: it.text }));
  act(text ? t("joining {x} and {y}", { x: q(prev.text), y: q(text) }) : t("deleting {x}", { x: q(it.text) }),
    [[prev.id, "text", joined], [id, "deleted", true]], { animate: false });
  const span = document.getElementById("txt-" + prev.id);
  if (span) editItem(span, prev.id, null, null, prev.text.length + glue.length);
}

// A new list without a name is named first, where its name goes, as a section's is
// renamed, its colour chosen under it; named with Enter, the cursor goes on to its first
// Add item, ready to write on. Later, it's renamed in its settings.
export function editName() {
  const span = $("#list-name");
  if (readOnly()) return;
  span.dataset.placeholder = t("Name this list");
  edit(span, {
    key: LIST, row: span.closest(".list-top"), orig: store.listName() || "", max: MAX_SECTION,
    below: palette(listName(), LIST_COLORS, listColor(), recolourList),
    onSave: (name, entered) => {
      renameList(name);
      if (entered && sections.length) $("#add-" + sections[0].id).focus();
    },
    onDone: () => { span.dataset.placeholder = t("Untitled list"); },
  });
}
// The list's own settings, from its settings page or as it's named.
export function renameList(name) {
  const was = store.listName() || "";
  if (!name || name === was) return;
  announce(t("Renamed the list to {x}", { x: name }));
  act(t("renaming the list {x}", { x: q(was || listName()) }), [[LIST, "name", name, ""]], { leaving: true });
}
export function recolourList(c, label) {
  announce(t("{x} is now {y}", { x: listName(), y: t(label).toLowerCase() }));
  dye(() => act(t("changing the colour of {x}", { x: q(listName()) }), [[LIST, "color", c, ""]], { animate: false }));
}
export const setTicked = days => act(null, [[LIST, "ticked", days, 7]], { animate: false });
function recolour(id, color, label) {
  announce(t("{x} is now {y}", { x: nameOf(id), y: t(label).toLowerCase() }));
  dye(() => act(t("changing the colour of {x}", { x: q(nameOf(id)) }), [["#" + id, "color", color, implied(id, "color")]], { animate: false }));
}

/* ---------- Suggestions from everything ticked before ---------- */

function suggestions(text) {
  const n = nameKey(text);
  if (n.length < 2) return []; // from two letters
  const scored = [];
  for (const it of items) {
    if (!it.checked || settling.has(it.id)) continue;
    const t = nameKey(it.text);
    const at = t.indexOf(n);
    if (at < 0) continue;
    const wordStart = at === 0 || /[\s(,'-]/.test(t[at - 1]);
    scored.push({ it, score: at === 0 ? 0 : wordStart ? 1 : 2 });
  }
  scored.sort((a, b) => a.score - b.score || b.it.checkedAt - a.it.checkedAt);
  // Shown by name only, so one name is suggested once, even if it was ticked twice.
  const seen = new Set(), out = [];
  for (const { it } of scored) {
    const k = nameKey(it.text);
    if (seen.has(k)) continue;
    seen.add(k);
    if (out.push(it) === 5) break;
  }
  return out;
}
function highlight(text, query) {
  const nfc = text.normalize("NFC");
  const f = fold(nfc), nq = fold(query).trim();
  const at = nq ? f.indexOf(nq) : -1;
  if (f.length !== nfc.length || at < 0) return text;
  const frag = document.createDocumentFragment();
  frag.append(nfc.slice(0, at), h("mark", {}, nfc.slice(at, at + nq.length)), nfc.slice(at + nq.length));
  return frag;
}
// Each suggestion is a row of two cells: the item, which brings it back, and a × that
// removes it for good. With the keyboard, arrows move between them and Enter picks.
// Suggestions show the name alone: the quantity ticked last time stays behind.
const sugCellId = (sec, i, col) => "sug-" + sec + "-" + i + (col ? "-x" : "");
function paintSug(sec, list) {
  const sh = shells[sec], query = splitQty(sh.input.value).name;
  const active = ui.sugSec === sec ? ui.sugIndex : -1;
  const keep = e => e.preventDefault(); // the cursor stays in the field
  sh.sug.replaceChildren(...list.map((it, i) => h("div", { role: "row", class: "sugopt" + (i === active ? " active" : ""), onpointerdown: keep, onmousedown: keep },
    h("span", {
      role: "gridcell", class: "sug-pick", id: sugCellId(sec, i, 0), "aria-selected": String(i === active && !ui.sugCol),
      onclick: () => revive(it.id, sec, fromHint(it.text, sh.input.value)),
    }, icon("back"), h("span", { class: "t" }, highlight(bare(it.text), query))),
    h("span", { role: "gridcell", class: "sug-x-cell", id: sugCellId(sec, i, 1), "aria-selected": String(i === active && !!ui.sugCol) },
      h("button", { type: "button", class: "sug-x", tabindex: "-1", "aria-label": t("Remove {x} from suggestions", { x: bare(it.text) }), onclick: () => forget(it.id, sec) }, icon("cross"))))));
  sh.sug.hidden = !list.length;
  sh.input.setAttribute("aria-expanded", String(list.length > 0));
  if (list.length && active >= 0) sh.input.setAttribute("aria-activedescendant", sugCellId(sec, active, ui.sugCol));
  else sh.input.removeAttribute("aria-activedescendant");
}
// As you type, suggestions come and go above the field, which glides to make room for them.
function updateSug(sec) {
  if (ui.sugSec && ui.sugSec !== sec) paintSug(ui.sugSec, []);
  const list = suggestions(shells[sec].input.value), more = list.length !== shells[sec].sug.children.length;
  ui.sugSec = list.length ? sec : null;
  ui.sug = list;
  ui.sugIndex = -1;
  ui.sugCol = 0;
  if (more) shift(() => paintSug(sec, list));
  else paintSug(sec, list);
}
export function closeSug() {
  if (ui.sugSec) paintSug(ui.sugSec, []);
  ui.sugSec = null; ui.sug = []; ui.sugIndex = -1; ui.sugCol = 0;
}
// The × on a suggestion deletes that item, so a typo such as "Mlik" stops coming back.
function forget(id, sec, keyboard = false) {
  const it = find(id), was = ui.sugIndex, name = bare(it.text);
  announce(t("Removed {x} from suggestions", { x: name }));
  act(t("removing {x} from suggestions", { x: q(name) }), [[id, "deleted", true]], { animate: false, note: name });
  updateSug(sec);
  if (keyboard && ui.sug.length) {
    ui.sugIndex = Math.min(was, ui.sug.length - 1);
    ui.sugCol = 1;
    paintSug(sec, ui.sug);
  }
}

/* ---------- Sections, kept between renders so a focused field keeps its keyboard ---------- */

const shells = {};
function buildShell(id) {
  const ul = h("ul", { class: "items", id: "items-" + id, "data-sec": id });
  const input = h("input", {
    type: "text", class: "add-input", id: "add-" + id, placeholder: t("Add item"),
    maxlength: String(MAX_ITEM), enterkeyhint: "enter", autocomplete: "off", autocapitalize: "sentences", spellcheck: "false",
    role: "combobox", "aria-autocomplete": "list", "aria-haspopup": "grid", "aria-expanded": "false", "aria-controls": "sug-" + id,
    dataset: { fk: "add-" + id },
  });
  const form = h("form", { class: "add", autocomplete: "off" },
    h("label", { class: "add-plus", for: "add-" + id, "aria-hidden": "true" }, icon("plus")), input,
    h("button", { type: "button", class: "bin add-x", tabindex: "-1", "aria-label": t("Clear") }, icon("cross")));
  // Adding keeps the cursor here for the next item; Escape closes the suggestions first.
  addRow(form, input, {
    add: () => { submitAdd(id); input.focus(); },
    clear: () => clearAdd(id),
    escape: () => (ui.sugSec === id ? closeSug() : clearAdd(id)),
  });
  const sug = h("div", { class: "sug", id: "sug-" + id, role: "grid", "aria-label": t("Ticked before"), hidden: true });
  // A tap on a section's name folds it, as its chevron does, on this phone only, so a
  // stray tap changes nothing in the list. It's renamed, recoloured or deleted in the
  // list's settings.
  const name = h("span", { class: "sec-name", id: "h-" + id, dataset: { placeholder: t("Untitled section") } });
  // Folded, on this phone, a section shows its heading and, under it, what's left in it.
  // The chevron, first, where the tick boxes are, in the section's colour, folds and
  // unfolds it, and from a keyboard, Alt+↑ and Alt+↓ on it move the section. Open, a tap
  // on its name folds it; folded, a press anywhere on it opens it.
  const chev = icon("chev");
  chev.classList.add("chev");
  const fold = h("button", { type: "button", class: "fold-sec", "aria-controls": "items-" + id, dataset: { fk: "fold-" + id } }, chev);
  fold.addEventListener("click", () => {
    if (state.suppressClick) { state.suppressClick = false; return; }
    foldSection(id, !ui.folded.has(id));
  });
  fold.addEventListener("keydown", e => {
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); moveSection(id, e.key === "ArrowUp" ? -1 : 1); }
  });
  const left = h("p", { class: "sec-left" });
  const head = h("h2", { class: "sec-head" }, fold, name);
  const el = h("section", { class: "sec", "data-sec": id, "aria-labelledby": "h-" + id }, head, left, ul, sug, form);
  el.addEventListener("click", e => {
    const folded = ui.folded.has(id);
    if (e.target.closest(".fold-sec") || (!folded && !e.target.closest(".sec-name"))) return;
    if (state.suppressClick) { state.suppressClick = false; return; } // the end of a drag
    foldSection(id, !folded);
  });
  bindPress(head, { look: el, can: () => !readOnly() && sections.length > 1 && !!sectionInfo.get(id).name, start: (offY, y) => startSectionDrag(id, y) });
  input.addEventListener("input", () => {
    saveDraft(id, input.value.trim() ? input.value : "");
    updateSug(id);
  });
  input.addEventListener("focus", () => updateSug(id));
  input.addEventListener("paste", e => {
    const pasted = pastedItems(e.clipboardData ? e.clipboardData.getData("text/plain") : "");
    if (!pasted || !pasted.length) return;
    e.preventDefault();
    addMany(id, pasted);
    input.focus();
  });
  input.addEventListener("blur", () => {
    if (ui.sugSec === id) closeSug();
    // Leaving the field adds the item, but not when the whole app loses focus (a
    // notification, another app): the text is kept and you carry on typing.
    setTimeout(() => {
      if (document.hasFocus() && document.activeElement !== input && shells[id] === sh) submitAdd(id, true);
    }, 0);
  });
  input.addEventListener("keydown", e => {
    if (ui.sugSec !== id || !ui.sug.length) return;
    const n = ui.sug.length, i = ui.sugIndex;
    if (e.key === "ArrowDown") ui.sugIndex = (i + 1) % n;
    else if (e.key === "ArrowUp") ui.sugIndex = i <= 0 ? n - 1 : i - 1;
    else if (i >= 0 && (e.key === "ArrowRight" || e.key === "ArrowLeft")) ui.sugCol = e.key === "ArrowRight" ? 1 : 0;
    else if (i >= 0 && e.key === "Delete" && e.shiftKey) { e.preventDefault(); forget(ui.sug[i].id, id, true); return; }
    else return;
    e.preventDefault();
    paintSug(id, ui.sug);
  });
  const sh = { el, ul, input, form, sug, name, fold, left };
  return sh;
}
function syncShells() {
  const list = $("#list");
  for (const id of Object.keys(shells)) {
    if (!isShown(id)) { shells[id].el.remove(); delete shells[id]; }
  }
  sections.forEach((s, i) => {
    const sh = shells[s.id] || (shells[s.id] = buildShell(s.id));
    sh.el.style.setProperty("--sec", "var(--" + s.color + ")");
    if (sh.el.dataset.color !== s.color) sh.el.dataset.color = s.color;
    const shown = shownName("#" + s.id, s.name);
    if (sh.name.textContent !== shown) sh.name.textContent = shown;
    // A section without a name, alone, shows no heading: its items sit under the list's
    // name. Beside others, it has one like theirs, which says so, to be named; it stays first.
    const plain = !s.name && sections.length === 1, called = s.name || t("Untitled section");
    sh.el.classList.toggle("unnamed", !s.name);
    sh.el.classList.toggle("plain", plain);
    const folded = !plain && ui.folded.has(s.id);
    sh.el.classList.toggle("folded", folded);
    sh.fold.setAttribute("aria-expanded", String(!folded));
    sh.fold.setAttribute("aria-label", called);
    if (!plain) sh.el.setAttribute("aria-labelledby", "h-" + s.id); else sh.el.removeAttribute("aria-labelledby");
    sh.input.setAttribute("aria-label", s.name ? t("Add item to {x}", { x: s.name }) : t("Add item"));
    if (list.children[i] !== sh.el) list.insertBefore(sh.el, list.children[i] || null);
  });
}

/* ---------- Items ---------- */

// Each item keeps its row from one redraw to the next: only what changed is written,
// and only rows that changed place are moved, so a tap doesn't rebuild the whole list
// and the cursor stays where it is. A row is built anew only for its tint, which plays
// once, when the row appears.
const rows = new Map(); // item id → { li, chk, text, by, shown: the text written in it }
function rowOf(it, tint, by = "") {
  let r = rows.get(it.id);
  if (r && state.editing === it.id) return r.li; // being edited: left just as it is
  if (!r || tint) rows.set(it.id, (r = itemEl(it.id)));
  const cls = "item" + (it.checked ? " done" : "") + (tint ? " flash" : ""), sec = "var(--" + colorOf(it.section) + ")";
  if (r.li.className !== cls) r.li.className = cls; // also clears what a drag or a press left
  if (r.li.style.length !== 1 || r.li.style.getPropertyValue("--sec") !== sec) r.li.style.cssText = "--sec:" + sec;
  if (r.chk.checked !== it.checked) r.chk.checked = it.checked;
  const ro = readOnly();
  if (r.chk.disabled !== ro) r.chk.disabled = ro;
  if (r.shown !== it.text || r.ro !== ro) {
    r.shown = it.text;
    r.ro = ro;
    fillText(r.text, it.text);
    r.chk.setAttribute("aria-label", it.text);
    r.text.setAttribute("aria-label", ro ? it.text : t("Edit {x}", { x: it.text }));
  }
  // Who ticked it, read after its name. Back on the list, the words stay, unseen, so they
  // fade as it goes (motion.js).
  const read = by ? r.by.id : null;
  if (by && r.by.textContent !== by) r.by.textContent = by;
  if (r.chk.getAttribute("aria-describedby") !== read) read ? r.chk.setAttribute("aria-describedby", read) : r.chk.removeAttribute("aria-describedby");
  return r.li;
}

// A row's parts and what they do; rowOf fills in the item's text, colour and tick, and who ticked it.
function itemEl(id) {
  const li = h("li", { "data-id": id });
  const chk = h("input", { type: "checkbox", class: "chk", id: "chk-" + id, dataset: { fk: "chk-" + id } });
  chk.addEventListener("change", () => toggle(id, chk.checked));
  chk.addEventListener("keydown", e => {
    const it = find(id);
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown") && it && inList(it)) { e.preventDefault(); nudge(id, e.key === "ArrowUp" ? -1 : 1); }
    else if (e.key === "Delete") { e.preventDefault(); del(id); }
  });
  const cell = h("label", { class: "boxcell", for: "chk-" + id },
    chk, h("span", { class: "box", "aria-hidden": "true" }), h("span", { class: "grip", "aria-hidden": "true" }));
  cell.addEventListener("click", e => { if (state.suppressClick) { e.preventDefault(); state.suppressClick = false; } });
  const text = h("span", { class: "text", id: "txt-" + id, role: "button", tabindex: "0", dataset: { fk: "txt-" + id } });
  text.addEventListener("click", e => {
    if (state.suppressClick) { state.suppressClick = false; return; }
    if (state.editing !== id) editItem(text, id, e.clientX, e.clientY);
  });
  text.addEventListener("keydown", e => {
    if (state.editing === id) return;
    if (e.key === "Enter" || e.key === " " || e.key === "F2") { e.preventDefault(); editItem(text, id); }
    else if (e.key === "Delete") { e.preventDefault(); del(id); }
  });
  const by = h("span", { class: "by", id: "by-" + id });
  li.append(cell, text, by);
  bindPress(li, { can: () => !readOnly() && !!li.closest("#list .items, #basket-list"), start: (offY, y, offX, x) => startDrag(li, id, offY, y, offX, x) });
  return { li, chk, text, by, shown: null };
}

/* ---------- Dragging items and sections ---------- */

// Letting go: the drag ends, and how the page looked is kept, so things glide from there
// and the ghost from where it was let go.
function letGo() {
  const { ghost } = state.drag;
  const snap = reduceMotion.matches ? null : snapshot();
  if (snap) snap.ghost = { li: ghost, rect: ghost.getBoundingClientRect(), part: null };
  else ghost.remove();
  document.documentElement.classList.remove("dragging", "drag-ticked", "sorting");
  $("#tick-drop").classList.remove("over");
  state.drag = null;
  return snap;
}

function startDrag(li, id, offY, y, offX, x) {
  landAll();
  li.style.opacity = "";
  const ghost = float(li.cloneNode(true), li.getBoundingClientRect(), "ghost", y - offY);
  li.classList.add("placeholder");
  // A ticked item can go back into a section; over the ticked group, it returns to its place there.
  const ticked = li.parentElement.id === "basket-list";
  shift(() => { // which shows the ticked group, to drop on: what follows glides down to make room
    document.documentElement.classList.add("dragging");
    document.documentElement.classList.toggle("drag-ticked", ticked);
  });
  const home = { ul: li.parentElement, next: li.nextElementSibling, sec: li.style.getPropertyValue("--sec") };
  // On a wide screen, the ticked group lies beside the list (app.css): the item then
  // follows the finger sideways too, and goes there to be ticked.
  const beside = $("#basket").getBoundingClientRect().left >= $("#list").getBoundingClientRect().right;
  beginDrag({ id, li, ghost, offY, y, ...(beside ? { offX, x } : {}), beside, toTick: null, ticked, home, place, end: endDrag });
}

function setSec(sec) {
  state.drag.li.style.setProperty("--sec", sec);
  state.drag.ghost.style.setProperty("--sec", sec);
}
function place(y, x) {
  // Over the ticked group, from its heading down, or beside the list on a wide screen: the
  // item will be ticked, or stay ticked.
  const b = $("#basket").getBoundingClientRect();
  // Folded sections are passed over; with every one folded, a ticked item stays ticked.
  const secs = [...document.querySelectorAll("#list .sec:not(.folded)")];
  const toTick = !secs.length || (state.drag.beside ? x > b.left - 8 : y > b.top - 8);
  if (toTick !== state.drag.toTick) {
    if (toTick && state.drag.toTick === false) buzz(8);
    state.drag.toTick = toTick;
    state.drag.ghost.classList.toggle("done", toTick);
    state.drag.ghost.querySelector(".chk").checked = toTick;
    if (!state.drag.ticked) {
      state.drag.li.classList.toggle("away", toTick); // its slot empties, nothing moves
      $("#tick-drop").classList.toggle("over", toTick);
    } else if (toTick) {
      shift(() => state.drag.home.ul.insertBefore(state.drag.li, state.drag.home.next));
      setSec(state.drag.home.sec);
    }
  }
  if (toTick) return;
  let target = secs[secs.length - 1];
  for (const s of secs) { if (y < s.getBoundingClientRect().bottom) { target = s; break; } }
  const ul = target.querySelector("ul.items");
  let before = null;
  for (const n of ul.children) {
    if (n === state.drag.li) continue;
    const r = n.getBoundingClientRect();
    if (y < r.top + r.height / 2) { before = n; break; }
  }
  if (state.drag.li.parentElement === ul && state.drag.li.nextElementSibling === before) return;
  shift(() => ul.insertBefore(state.drag.li, before)); // what's in the way glides aside
  setSec("var(--" + colorOf(ul.dataset.sec) + ")");
}
function endDrag() {
  const { li, id, toTick, ticked } = state.drag;
  const snap = letGo();
  if (snap) snap.items.set(id, snap.ghost); // the item glides from where it was let go
  const it = find(id);
  if (toTick && !ticked) {
    settling.delete(id);
    buzz(12);
    announce(t("{x} ticked", { x: it.text }));
    store.change(t("ticking {x}", { x: q(it.text) }), [[id, "checked", true], [id, "checkedAt", Date.now()]]);
  } else if (!toTick) {
    const ul = li.parentElement, sec = ul.dataset.sec;
    const sibs = [...ul.children], i = sibs.indexOf(li);
    const prev = sibs[i - 1] && find(sibs[i - 1].dataset.id);
    const next = sibs[i + 1] && find(sibs[i + 1].dataset.id);
    const ops = [[id, "section", sec], [id, "pos", between(prev && prev.pos, next && next.pos)]];
    if (it.checked) { // dragged out of the ticked group, or just ticked: back on the list
      settling.delete(id);
      ops.push([id, "checked", false]);
      announce(t("{x} back on the list", { x: it.text }));
    } else if (it.section !== sec) announce(t("{x} moved to {y}", { x: it.text, y: nameOf(sec) }));
    store.change(t(it.checked ? "unticking {x}" : "moving {x}", { x: q(it.text) }), ops);
  }
  // Also when nothing changed, such as an item dropped where it started: it comes back into view.
  sync();
  paint(activeFk(), !!snap, false, snap);
  scheduleSettle();
}

/* Reordering sections */

// Sections are reordered folded down to their headings, so even long ones are easy to
// move. Each gets a new position in the new order, all in one step.
const orderOps = order => order.map((id, k) => ["#" + id, "pos", k + 1, implied(id, "pos")]);
function startSectionDrag(id, y) {
  landAll();
  const el = shells[id].el;
  const before = el.getBoundingClientRect().top;
  // Every section folds to its heading: what each held fades where it was, as the
  // headings glide together, the one held staying under your finger.
  shuffle("#list > .sec", () => {
    document.documentElement.classList.add("sorting");
    window.scrollBy(0, el.getBoundingClientRect().top - before);
  }, { fold: true });
  const r = el.getBoundingClientRect(), offY = Math.min(Math.max(y - r.top, 0), r.height);
  const copy = el.cloneNode(true);
  copy.replaceChildren(copy.querySelector(".sec-head"));
  const ghost = float(copy, r, "ghost", y - offY);
  el.classList.add("placeholder");
  beginDrag({ id, el, ghost, offY, y, place: placeSection, end: endSectionDrag });
}
function placeSection(y) {
  const list = $("#list");
  let before = null;
  for (const c of list.children) {
    if (c === state.drag.el || c.classList.contains("unnamed")) continue; // the section without a name stays first
    const r = c.getBoundingClientRect();
    if (y < r.top + r.height / 2) { before = c; break; }
  }
  if (state.drag.el.nextElementSibling !== before) shuffle("#list > .sec", () => list.insertBefore(state.drag.el, before));
}
// Let go, the section stays where it was dropped, as far as the page allows: the sections
// above it unfold at once, upwards, out of the way, and it unfolds downwards with those
// below it.
function endSectionDrag() {
  const { id, el, ghost } = state.drag;
  const order = [...$("#list").children].map(c => c.dataset.sec);
  const dropped = ghost.getBoundingClientRect().top;
  const snap = letGo(); // folded: the sections unfold from here
  el.classList.remove("placeholder");
  if (store.change(t("moving section {x}", { x: q(nameOf(id)) }), orderOps(order))) announce(t("Moved section {x}", { x: nameOf(id) }));
  sync();
  render();
  const head = el.querySelector(".sec-head"), page = document.documentElement;
  window.scrollBy(0, head.getBoundingClientRect().top - dropped);
  if (snap) {
    for (const p of snap.parts.keys()) if (p.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) snap.parts.delete(p);
    // The page keeps its full length while the sections below unfold, so it can stay scrolled.
    page.style.minHeight = page.scrollHeight + "px";
    setTimeout(() => { page.style.minHeight = ""; }, MOTION.duration + 100);
    const to = head.getBoundingClientRect(); // where it ends up, measured before anything glides
    glide(snap);
    fly(snap.ghost, to, head);
  }
  scheduleSettle();
}
// With a keyboard: Alt+↑ or Alt+↓ on a section's name.
function moveSection(id, dir) {
  if (readOnly()) return;
  const order = sections.map(s => s.id), i = order.indexOf(id), j = i + dir;
  if (j < 0 || j >= order.length || !sections[i].name || !sections[j].name) return; // the section without a name stays first
  [order[i], order[j]] = [order[j], order[i]];
  announce(t(dir < 0 ? "{x} moved up" : "{x} moved down", { x: nameOf(id) }));
  act(t("moving section {x}", { x: q(nameOf(id)) }), orderOps(order), { focusKey: "fold-" + id });
}

/* ---------- Render ---------- */

function render() {
  if (state.view !== "list" || !store.current()) return; // the lists page shows; the list draws when it's back
  const name = shownName(LIST, store.listName() || ""), title = $("#list-name"); // without one, it says so (app.css)
  if (state.editing !== LIST && title.textContent !== name) title.textContent = name;
  document.title = name || "Panier";
  wasReadOnly = readOnly();
  $("#app").classList.toggle("readonly", wasReadOnly);
  window.panierList(listColor());
  computeSections();
  syncShells();
  paintSection();
  paintSectionRows();
  // What the other phones changed is tinted where it is, without scrolling to it.
  const tint = store.takeFresh();
  if (flashId && !flashQuiet) tint.add(flashId);
  flashQuiet = false;
  const kept = new Set();
  const fill = (ul, list, note) => { for (const i of list) kept.add(i.id); setRows(ul, list.map(i => rowOf(i, tint.has(i.id), note && note(i)))); };
  for (const s of sections) {
    const sh = shells[s.id], list = shown(s.id);
    fill(sh.ul, list);
    const left = sh.el.classList.contains("folded") ? list.map(i => i.text).join(", ") : "";
    if (sh.left.textContent !== left) sh.left.textContent = left;
  }
  const from = since();
  const basket = items.filter(i => i.checked && !settling.has(i.id) && i.checkedAt >= from).sort((a, b) => b.checkedAt - a.checkedAt);
  $("#basket").classList.toggle("empty", basket.length === 0);
  // "3 ticked": true while the list is in use and after, unlike a basket; newest first
  $("#basket-count").textContent = plural(basket.length, "{n} ticked", "{n} ticked");
  $("#basket-toggle").setAttribute("aria-expanded", String(ui.basketOpen));
  // Beside each, who ticked it and when: "Isabelle, at 12:45", "Me, yesterday"; on a list
  // only on this phone, just when.
  const people = new Map(store.members().map(m => [m.dev, m])), shared = people.size > 1;
  const byOf = i => {
    const m = people.get(i.by), who = !m ? "" : m.me ? (shared ? t("Me") : "") : m.name;
    return who ? who + ", " + when(i.checkedAt) : when(i.checkedAt);
  };
  const bl = $("#basket-list");
  fill(bl, basket, byOf);
  for (const id of rows.keys()) if (!kept.has(id)) rows.delete(id);
  bl.hidden = !ui.basketOpen;
  paintDock();
  paintStatus();

  if (flashId) {
    const li = rows.has(flashId) && rows.get(flashId).li;
    flashId = null;
    if (li) {
      const rect = li.getBoundingClientRect();
      if (!state.pointerDown && (rect.top < 0 || rect.bottom > innerHeight - 80)) {
        window.scrollBy({ top: rect.top - innerHeight / 3, behavior: reduceMotion.matches ? "auto" : "smooth" });
      }
    }
  }
}

$("#list-name").dataset.placeholder = t("Untitled list");

// Adding a section moves the cursor to its Add item field.

// The ticked group folds away, its rows fading as it closes and what follows moving up;
// unfolding, it opens as the list glides, its rows fading in.
$("#basket-toggle").addEventListener("click", () => {
  ui.basketOpen = !ui.basketOpen;
  store.setFolded(state.lid, { folded: !ui.basketOpen });
  const bl = $("#basket-list");
  for (const a of bl.getAnimations()) a.cancel(); // folding a moment ago: it opens from where it is
  if (ui.basketOpen) paint(null);
  else foldAway(bl, () => paint(null, false));
});

// A section folds as the ticked group does: closing over its rows, then its line of
// what's left fades in (app.css); unfolding, it opens as the list glides.
function foldSection(id, folded) {
  const sh = shells[id];
  for (const a of sh.el.getAnimations()) a.cancel(); // folding or opening a moment ago: it turns from where it is
  setFold(id, folded);
  if (folded) foldOver(sh.el, [sh.ul, sh.form], () => paint(null, false));
  else paint(null);
}
// A section folded or not, kept with the list on this phone; sections since deleted are
// left out.
function setFold(id, folded) {
  if (ui.folded.has(id) === folded) return;
  if (folded) ui.folded.add(id); else ui.folded.delete(id);
  store.setFolded(state.lid, { foldedSections: [...ui.folded].filter(isShown) });
}

/* ---------- For app.js ---------- */

// Another list takes the screen: nothing of the last one stays.
export function reset() {
  closeSug();
  landAll(true);
  clearTimeout(settleTimer);
  for (const id of Object.keys(shells)) { shells[id].el.remove(); delete shells[id]; }
  rows.clear();
  settling.clear();
  items = [];
  sections = [];
  sectionInfo = new Map();
  flashId = null;
  lastSplit = null;
  noteUndo(null);
}
// Draws the list the store has just opened, lid, folded as it was left on this phone.
export function show(lid) {
  const e = store.entryOf(lid);
  ui.basketOpen = !(e && e.folded);
  ui.folded = new Set(e && e.foldedSections);
  items = store.items();
  render();
  // Text left in an "Add item" field when the app was closed becomes an item now.
  if (!readOnly()) for (const [sec, text] of Object.entries(loadDrafts())) {
    const target = shells[sec] ? sec : sections[0].id;
    shells[target].input.value = text;
    submitAdd(target, true);
  }
  try { localStorage.removeItem(draftsKey()); } catch (_) {}
}
// Back on screen: redrawn, as what shows depends on the time, unless something's under way.
export const repaint = () => { if (!state.editing && !state.drag) paint(activeFk(), false); };
// Closed while on screen: it now reads only.
export const readOnlyChanged = () => readOnly() !== wasReadOnly;
// Whether something is being typed here, which an update waits for.
export const typing = () => Object.values(shells).some(sh => sh.input.value.trim());
