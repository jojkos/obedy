import { readMenuCached } from "./vision.js";
import { loadJson, saveJson } from "./store.js";

// Scrapery jednotlivých restaurací. Každý vrací { days: [{ date, items }], note?, image? }.
// Položka: { category: "polévka" | "hlavní" | "ostatní", name, price (Kč | null), note? }

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const DAY_INDEX = { monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4, saturday: 5, sunday: 6 };

// Stažené stránky si chvíli pamatujeme, ať záloha přes AI (pageWithAi) nestahuje web podruhé –
// některé weby (Šindelář) při víc dotazech vrací 429.
const pages = new Map();
async function fetchText(url) {
  const hit = pages.get(url);
  if (hit && Date.now() - hit.at < 60000) return hit.text;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  pages.set(url, { at: Date.now(), text });
  return text;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(\w+);/g, (m, n) => ENTITIES[n] ?? m);
}
const strip = s => decode(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

function htmlToLines(s) {
  s = s.replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, "");
  return decode(s.replace(/<[^>]+>/g, "\n")).split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean);
}

// "Kulajda 1 3 7" / "Halušky 1,3,7" → "Kulajda" (čísla alergenů na konci)
const cleanName = s => s.replace(/\s+/g, " ").trim().replace(/(\s+\d{1,2}[a-z]?(\s*[,\s]\s*\d{1,2}[a-z]?)*)\s*$/, "").replace(/[ ,]+$/, "");
const isoDate = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const parsePrice = s => { const m = /(\d+)\s*Kč/.exec(s || ""); return m ? +m[1] : null; };
function mondayOf(today) {
  const d = new Date(today + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d;
}
function weekDate(today, dayIndex) {
  const d = mondayOf(today);
  d.setUTCDate(d.getUTCDate() + dayIndex);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- K2 Gastro (čisté HTML)
async function k2() {
  const s = await fetchText("https://www.k2gastro.cz/tydenni-menu/");
  const days = [];
  const blocks = s.split(/<h3[^>]*>/).slice(1);
  for (const b of blocks) {
    const dm = /^\s*\S+\s+(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/.exec(b);
    if (!dm) continue;
    const items = [];
    for (const r of b.matchAll(/MenuOrder">(\d+)<\/div>\s*<div class="MenuName">([\s\S]*?)<\/div>[\s\S]*?MenuPrice">([^<]*)</g)) {
      items.push({
        category: r[1] === "0" ? "polévka" : "hlavní",
        name: cleanName(strip(r[2].replace(/<small>[\s\S]*?<\/small>/g, ""))),
        price: parsePrice(r[3]),
        note: r[1] === "0" ? "k hlavnímu jídlu zdarma" : null,
      });
    }
    if (items.length) days.push({ date: isoDate(dm[3], dm[2], dm[1]), items });
  }
  return { days };
}

// ---------------------------------------------------------------- Bistro Šindelář (Elementor, parsujeme řádky textu)
// Formát webu se mění („Pondělí 2.11.2026“ × „Pondělí“ + „09. 11. 2026“, „Polévky“ × „Polévka:“),
// proto parser hledá vzory, ne přesné texty. Když stejně nic nenajde, menu přečte AI (viz scrapeOne).
const CZ_DAY = /^(pondělí|úterý|středa|čtvrtek|pátek|sobota|neděle):?$/i;
async function sindelar() {
  const lines = htmlToLines(await fetchText("https://bistrosindelar.cz/"));
  const days = new Map();
  let day = null, cat = "hlavní", weight = null;
  for (const l of lines) {
    let m;
    if ((m = /^(?:\p{L}+,?\s+)?(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/u.exec(l))) {
      const date = isoDate(m[3], m[2], m[1]);
      // stejný den bývá na stránce dvakrát („Dnes jsme si pro vás připravili“ + týdenní menu) → stačí první
      day = days.has(date) ? null : { date, items: [] };
      if (day) days.set(date, day);
      cat = "hlavní"; weight = null;
    } else if (!day) continue;
    else if (/^polévk[ay]:?$/i.test(l)) cat = "polévka";
    else if (/^(hlavní jídl[ao]|menu):?$/i.test(l)) cat = "hlavní";
    else if (/^\d+(,\d+)? ?(l|g|ks)$/.test(l)) weight = l;
    else if (/^\d+\.$/.test(l) || CZ_DAY.test(l)) continue;
    else if ((m = /^(\d+) Kč$/.exec(l))) { if (day.items.length) day.items.at(-1).price = +m[1]; }
    else if (/^[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ .]{6,}$/.test(l)) day = null; // další sekce webu (TÝDENNÍ MENU, CATERING…)
    else { day.items.push({ category: cat, name: cleanName(l), price: null, note: weight }); weight = null; }
  }
  return { days: [...days.values()].filter(d => d.items.length).sort((a, b) => a.date.localeCompare(b.date)) };
}

// ---------------------------------------------------------------- U Badinů (ChoiceQR – data v __NEXT_DATA__)
async function badin(today) {
  const nextData = async url => {
    const s = await fetchText(url);
    const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(s);
    if (!m) throw new Error("chybí __NEXT_DATA__");
    return JSON.parse(m[1]).props.app;
  };
  const home = await nextData("https://ubadinu.cz/");
  const sec = home.sections.find(x => /^týdenní menu/i.test(x.name.trim()));
  if (!sec) throw new Error("sekce Týdenní menu nenalezena");
  const app = await nextData(`https://ubadinu.cz/${sec.hurl}`);
  const year = today.slice(0, 4);
  const catDate = {};
  for (const c of app.categories) {
    const m = /(\d{1,2})\.\s*(\d{1,2})\./.exec(c.name);
    if (m) catDate[c._id] = isoDate(year, m[2], m[1]);
  }
  const byDate = {};
  for (const it of app.menu) {
    const date = catDate[it.category];
    if (!date) continue;
    const soup = /^polévka/i.test(it.name);
    const price = it.price ? Math.round(it.price / 100) : null;
    (byDate[date] ??= []).push({
      category: soup ? "polévka" : "hlavní",
      name: it.description.replace(/\s+/g, " ").trim(),
      price,
      included: soup && !price ? "v ceně menu" : undefined,
      note: it.weight && !soup ? `${it.weight} g` : null,
    });
  }
  return {
    days: Object.entries(byDate).sort().map(([date, items]) => ({ date, items })),
    note: sec.name.replace(/\s+/g, " ").trim(),
  };
}

// ---------------------------------------------------------------- Sargam 2 (HTML po dnech v týdnu, bez data)
async function sargam(today) {
  const s = await fetchText("https://sargamrestaurace.cz/Sargam2/DMenuItems");
  const days = [];
  const parts = s.split(/<div class="category" id="(\w+)">/);
  for (let i = 1; i < parts.length; i += 2) {
    const idx = DAY_INDEX[parts[i].toLowerCase()];
    if (idx === undefined) continue;
    const items = [];
    const re = /<div class="dish-number[^"]*">([\s\S]*?)<\/div>\s*<div class="dish-name">([\s\S]*?)<\/div>\s*<div class="dish-number[^"]*">([\s\S]*?)<\/div>[\s\S]*?<div class="dish-info">([\s\S]*?)<\/div>/g;
    for (const m of parts[i + 1].matchAll(re)) {
      const name = strip(m[2]);
      if (!name) continue;
      const info = strip(m[4]);
      const weight = strip(m[1]);
      const buffet = /all you can eat|buffet|bufet/i.test(name);
      items.push({
        category: /soup|polévka|polevka/i.test(name) ? "polévka" : buffet ? "ostatní" : "hlavní",
        name: name.charAt(0).toUpperCase() + name.slice(1),
        price: parsePrice(strip(m[3])),
        note: [info, weight && /\d/.test(weight) ? (/\D$/.test(weight) ? weight : `${weight} g`) : null].filter(Boolean).join(" · ") || null,
      });
    }
    if (items.length) days.push({ date: weekDate(today, idx), items });
  }
  return { days, note: "Denní menu 11–15 h. Dny jsou na webu bez data – předpokládáme aktuální týden." };
}

// ---------------------------------------------------------------- Golden Nepal (týdenní menu jako obrázek → Gemini)
// Web (Webnode) mění formát i název obrázku s menu (jpeg → png/webp, „GNDM…“ → „Daily Buffet Menu-7“)
// a vedle denního menu visí i „Special Menu“. Proto posíláme všechny obrázky s menu a ten správný
// vybere Gemini (viz hint ve vision.js). Stejný obrázek nahraný víckrát („Menu“, „Menu-7“) jen jednou.
const MENU_IMAGE = /menu|denn|daily|buffet|bufet|GNDM/i;
const SIDE_MENU = /special|speci[aá]l|a la carte|n[aá]poj|drink|wine|v[ií]no/i;
async function goldenNepal(today) {
  const s = decode(await fetchText("https://www.mount-everest.cz/menu-golden-nepal/")).replace(/\\\//g, "/");
  const newest = new Map(); // název bez „-7“ → { id, url }
  // jen originály …/<id>-<hash>/<název>.<přípona>, ne náhledy …/<id>-<hash>/700/<název>
  for (const m of s.matchAll(/https:\/\/[\w.-]+\.clvaw-cdnwnd\.com\/\w+\/(\d+)-[\da-f]+\/([^/"'?\s]+)\.(?:jpe?g|png|webp)/gi)) {
    const name = decodeURIComponent(m[2]);
    if (!MENU_IMAGE.test(name)) continue;
    const key = name.replace(/-\d+$/, "").toLowerCase();
    // vyšší id = novější nahrání; webp verze má id o 1 vyšší než originál, takže vyhraje (je menší)
    if (!newest.has(key) || +m[1] > newest.get(key).id) newest.set(key, { id: +m[1], url: m[0], side: SIDE_MENU.test(name) });
  }
  const images = [...newest.values()].sort((a, b) => a.side - b.side || b.id - a.id).slice(0, 3).map(x => x.url);
  if (!images.length) throw new Error("obrázek s menu nenalezen");
  return withVision("golden-nepal", images, today);
}

// ---------------------------------------------------------------- Facebook (příspěvky stránky)
// Facebook vrací obsah stránky (včetně příspěvků) jen crawlerům, proto UA Googlebota.
// Vrací příspěvky od nejnovějšího: { id, time, text, images: Map(media_id → popisek fotky od Facebooku) }.
async function facebookPosts(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "Googlebot/2.1 (+http://www.google.com/bot.html)", "Accept-Language": "cs-CZ,cs;q=0.9" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Facebook HTTP ${res.status}`);
  const s = await res.text();
  // profilovky (stránka, komentující) se v HTML objevují jako media_id u každého příspěvku – nejsou menu
  const avatars = new Set([...s.matchAll(/"profile_picture":\{"uri":"[^"]*?media_id=(\d+)/g)].map(m => m[1]));
  // popisky fotek od Facebooku: „Může jít o obrázek text“ (menu, ceník) × „… dort“ (fotka jídla)
  const captions = {};
  for (const m of s.matchAll(/"id":"(\d+)","__isMedia":"Photo"[^{}]*?"accessibility_caption":"((?:[^"\\]|\\.)*)"/g)) captions[m[1]] ??= JSON.parse(`"${m[2]}"`);
  // HTML obsahuje pro každý příspěvek: "post_id" → "creation_time" → fotky (media_id) → "message"
  const posts = new Map();
  const chunks = s.split('"post_id":"').slice(1);
  for (const c of chunks) {
    const id = c.slice(0, c.indexOf('"'));
    const p = posts.get(id) ?? { id, time: 0, text: "", images: new Map() };
    const t = /"creation_time":(\d+)/.exec(c.slice(0, 3000));
    if (t && !p.time) p.time = +t[1] * 1000;
    const m = /"message":\{[^{}]*?"text":"((?:[^"\\]|\\.)*)"/.exec(c);
    if (m && !p.text) p.text = JSON.parse(`"${m[1]}"`);
    for (const im of c.matchAll(/media_id=(\d+)/g)) if (!avatars.has(im[1])) p.images.set(im[1], captions[im[1]] || "");
    posts.set(id, p);
  }
  return [...posts.values()].sort((a, b) => b.time - a.time);
}

const fbImage = id => `https://lookaside.fbsbx.com/lookaside/crawler/media/?media_id=${id}`;
const MENU_WORDS = /menu|nabídk|nabízíme|vaříme|polévk/i;
const MAX_IMAGES = 6;
// Které fotky stojí za to poslat Gemini: 0 = je na nich text (menu, ceník), 1 = bez popisu, null = fotka jídla/interiéru
const photoRank = caption => /\btext\b/i.test(caption) ? 0 : !caption || /není k dispozici|no photo description/i.test(caption) ? 1 : null;

// Všechny příspěvky za poslední týden → Gemini z nich vytáhne menu po dnech. Je jedno, jestli
// hospoda dává týdenní menu, denní menu, nebo mezi tím jiné příspěvky – rozhodne to Gemini.
// Výsledek se cachuje podle textů a fotek, takže Gemini se ptá jen při novém příspěvku.
async function facebookMenu(sourceId, url, today) {
  const posts = (await facebookPosts(url)).filter(p => (p.text || p.images.size) && Date.now() - p.time < 7 * 864e5);
  if (!posts.length) return { days: [], note: "Na Facebooku za poslední týden není žádný příspěvek." };
  // fotek bývá hodně (jídlo, interiér) → jen ty, na kterých může být menu; s textem a novější mají přednost
  const imageIds = posts.flatMap(p => [...p.images].map(([id, caption]) => ({ id, rank: photoRank(caption), time: p.time })))
    .filter(x => x.rank !== null).sort((a, b) => a.rank - b.rank || b.time - a.time).map(x => x.id)
    .filter((id, i, all) => all.indexOf(id) === i).slice(0, MAX_IMAGES);
  const when = t => new Date(t).toLocaleString("cs-CZ", { timeZone: "Europe/Prague", weekday: "long", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
  const text = posts.map(p => {
    const nums = [...p.images.keys()].map(id => imageIds.indexOf(id) + 1).filter(Boolean);
    return `### Příspěvek zveřejněný ${when(p.time)}${nums.length ? ` (přiložené obrázky č. ${nums.join(", ")})` : ""}\n${p.text || "(bez textu)"}`;
  }).join("\n\n");
  const r = await withVision(sourceId, imageIds.map(fbImage), today, text);
  const menuPost = posts.find(p => MENU_WORDS.test(p.text));
  // …/people/AnZi-Brno/<id>/ → …/<id>/posts/<post>/
  r.menuUrl = menuPost ? `${url.replace(/people\/[^/]+\//, "")}posts/${menuPost.id}/` : url;
  return r;
}

// ---------------------------------------------------------------- AnZi (týdenní menu jako fotka na Facebooku)
const anzi = today => facebookMenu("anzi", "https://www.facebook.com/people/AnZi-Brno/61574938844352/", today);

// ---------------------------------------------------------------- Matyho chálka (denní menu v textu příspěvku na Facebooku)
// Web má jen obecné info o bistru. Každé ráno příspěvek „Dobré ráno / Dnes vám nabízíme: …“.
const matyhoChalka = today => facebookMenu("matyho-chalka", "https://www.facebook.com/matyhochalka/", today);

// Obrázky (případně text příspěvku) přečte Gemini (s trvalou cache); když to nejde (chybí klíč, kvóta…), vrátíme aspoň obrázky.
async function withVision(sourceId, images, today, text) {
  try {
    const v = await readMenuCached(sourceId, images, today, text);
    if (!v.is_menu) return { days: [], images, note: text ? "V příspěvcích za poslední týden není polední menu." : "Na obrázcích není polední menu." };
    for (const d of v.days) {
      // den s placeným bufetem („Bufet – jez kolik můžeš 185“) → jídla bez ceny jsou v bufetu,
      // i když to Gemini do poznámky nenapíše (někdy ano, někdy ne)
      const buffet = (d.items || []).some(i => i.price && /bufet|buffet/i.test(i.name) && !/non-?buff?et/i.test(i.name));
      for (const i of d.items || []) {
        if (i.price) continue;
        if (/bufet/i.test(i.note || "")) i.note = i.note.replace(/\s*[·,;-]?\s*v bufetu\s*[·,;-]?\s*/i, (m, at, all) => at && at + m.length < all.length ? ", " : "") || null;
        else if (!buffet) continue;
        i.included = "v bufetu";
      }
    }
    return { days: v.days.filter(d => d.items?.length), note: v.note, images };
  } catch (e) {
    return { days: [], images, visionError: e.message };
  }
}

// Záloha pro HTML weby: celý text stránky dostane Gemini (s cache podle textu, takže jen při změně stránky).
async function pageWithAi(src, today) {
  try {
    const text = htmlToLines(await fetchText(src.url)).join("\n").slice(0, 40000);
    console.warn(`${src.id}: parser nenašel menu na tento týden, čtu stránku přes AI (${text.length} znaků: ${text.slice(0, 300).replaceAll("\n", " | ")})`);
    const v = await readMenuCached(src.id, [], today, text, "page", src.name);
    return { days: v.is_menu ? v.days.filter(d => d.items?.length) : [], note: v.note, via: "ai" };
  } catch (e) {
    return { days: [], visionError: e.message };
  }
}

// Pěší vzdálenost od Plynárenské 1 (spočítáno jednou přes OSM/Valhalla, adresy se nemění).
export const ORIGIN = "Plynárenská 1, Brno";
export const ORIGIN_GEO = "49.1969507,16.6263491";

export const SOURCES = [
  { id: "k2", name: "K2 Gastro", url: "https://www.k2gastro.cz/tydenni-menu/", kind: "html", walk: { m: 466, min: 6, geo: "49.1992001,16.6250040" }, hours: { menu: ["10:00", "13:30"] }, address: "Cejl 62", fn: k2 },
  { id: "sindelar", name: "Bistro Šindelář", url: "https://bistrosindelar.cz/", kind: "html", walk: { m: 396, min: 5, geo: "49.1990786,16.6242568" }, hours: { menu: ["10:00", "13:00"] }, address: "Cejl 78/60", fn: sindelar },
  { id: "badin", name: "Pivnice U Badinů", url: "https://ubadinu.cz/", kind: "json", walk: { m: 583, min: 7, geo: "49.1991887,16.6314270" }, hours: { open: ["11:00", "23:00"] }, address: "Tomáškova 2", fn: badin },
  { id: "sargam", name: "Sargam 2", url: "https://sargamrestaurace.cz/Sargam2/DMenuItems", kind: "html", walk: { m: 958, min: 12, geo: "49.1913428,16.6220990" }, hours: { menu: ["11:00", "15:00"] }, address: "Křenová, Trnitá", fn: sargam },
  { id: "golden-nepal", name: "Golden Nepal", url: "https://www.mount-everest.cz/menu-golden-nepal/", kind: "obrázek + AI", walk: { m: 774, min: 9, geo: "49.1931662,16.6197318" }, hours: { menu: ["11:00", "16:00"] }, address: "Špitálka, Trnitá", fn: goldenNepal },
  { id: "anzi", name: "AnZi Brno", url: "https://www.facebook.com/people/AnZi-Brno/61574938844352/", kind: "facebook + AI", hours: { menu: ["10:30", "14:30"] }, address: "Špitálka 124/37", walk: { m: 763, min: 9, geo: "49.1919202,16.6210723" }, fn: anzi },
  { id: "matyho-chalka", name: "Matyho chálka", url: "https://www.facebook.com/matyhochalka/", kind: "facebook + AI", hours: { open: ["07:30", "15:00"] }, address: "Zábrdovická 10a", walk: { m: 984, min: 12, geo: "49.2015963,16.6307827" }, fn: matyhoChalka },
];

export const pragueToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Prague" });
export const sourceMeta = () => SOURCES.map(({ fn, ...src }) => src);

// Stáhne jednu hospodu. Úspěšné menu se uloží (jen když se změnilo); když web selže
// nebo nic nevrátí, použije se poslední uložená verze – data tak nezmizí.
export async function scrapeOne(id, today = pragueToday()) {
  const { fn, ...src } = SOURCES.find(s => s.id === id);
  const path = `menus/${id}.json`;
  let fresh;
  try {
    fresh = await fn(today).catch(e => ({ days: [], error: `Nepodařilo se načíst (${e.message})` }));
    // weby občas obsahují staré šablony (K2 má v HTML menu z roku 2021)
    fresh.days = fresh.days.filter(d => Math.abs(new Date(d.date) - new Date(today)) < 10 * 864e5);
    // parser nenašel nic na tento týden (web změnil vzhled, vyskakovací okno…) → menu z textu stránky přečte AI
    // (při HTTP chybě webu – 429, 500… – AI nepomůže a další stažení by to jen zhoršilo)
    if (src.kind === "html" && !/HTTP \d/.test(fresh.error || "") && !fresh.days.some(d => d.date >= weekDate(today, 0))) {
      const ai = await pageWithAi(src, today);
      if (ai.days.some(d => d.date >= weekDate(today, 0))) fresh = ai;
      // ani AI nepomohla (chybí klíč, kvóta…) → chyba, ať se to neukáže jako „menu není“ a CDN to drží jen krátce
      else if (ai.visionError && !fresh.days.length) fresh.visionError = ai.visionError;
    }
    // „salát,rajče“ / „česnek ,máslo“ → „salát, rajče“ / „česnek, máslo“ (jinak se řádek nedá zalomit); „0,5 l“ zůstane
    const commas = s => s.replace(/\s+,/g, ",").replace(/,(?=[^\s\d,])/g, ", ");
    for (const d of fresh.days) for (const i of d.items) {
      i.name = commas(i.name);
      if (i.note) i.note = commas(i.note);
    }
  } catch (e) {
    fresh = { days: [], error: `Nepodařilo se načíst (${e.message})` };
  }

  const last = await loadJson(path);
  if (fresh.days.length) {
    const { error, visionError, ...good } = fresh;
    if (JSON.stringify(last?.data) !== JSON.stringify(good)) await saveJson(path, { saved: new Date().toISOString(), data: good });
    return { ...src, ...fresh };
  }
  // nic čerstvého → poslední uložené menu, pokud je z tohoto týdne
  const recent = last?.data?.days?.filter(d => Math.abs(new Date(d.date) - new Date(today)) < 7 * 864e5);
  // staleReason = proč se čerstvé menu nepodařilo (jinak by se chyba ztratila)
  if (recent?.length) return { ...src, ...last.data, days: recent, stale: last.saved, staleReason: fresh.error || fresh.visionError || "na webu není menu na tento týden" };
  return { ...src, ...fresh };
}

export async function scrapeAll(today = pragueToday()) {
  const restaurants = await Promise.all(SOURCES.map(s => scrapeOne(s.id, today)));
  return { today, origin: ORIGIN, originGeo: ORIGIN_GEO, updated: new Date().toISOString(), restaurants };
}
