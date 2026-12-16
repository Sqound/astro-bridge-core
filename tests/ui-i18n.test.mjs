import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../wifi_bridge/static/i18n.js", import.meta.url), "utf8");
const catalogSource = tag => readFileSync(new URL(`../wifi_bridge/static/i18n-${tag}.js`, import.meta.url), "utf8");
const TAGS = ["fr", "ja", "de", "es", "it", "pt-BR", "zh-Hans", "zh-Hant", "ru"];
// Runs the shell script, then the language files a page would load.
function load(saved = null, { readyState = "complete", catalogs = TAGS } = {}) {
  const written = [];
  const context = {
    window: {}, localStorage: { getItem: () => saved },
    document: { documentElement: { dataset: {} }, addEventListener() {}, readyState,
      querySelector: () => ({ content: "a".repeat(64) }), write: value => written.push(value) }
  };
  vm.runInNewContext(source, context);
  context.BridgeI18n = context.window.BridgeI18n;
  for (const tag of catalogs) vm.runInNewContext(catalogSource(tag), context);
  return { i18n: context.window.BridgeI18n, root: context.document.documentElement, written };
}

test("A page loads English plus only the chosen language, at parse time", () => {
  const { i18n, written } = load("fr", { readyState: "loading", catalogs: [] });
  assert.deepEqual(written, ['<script src="/i18n-fr.js?v=' + "a".repeat(64) + '"><\/script>']);
  assert.deepEqual(Object.keys(i18n.catalogs), ["en"]);
  assert.equal(load(null, { readyState: "loading", catalogs: [] }).written.length, 0);
  assert.ok(source.length < 400000, "the shell script carries one language only");
});

test("English is the actual default and unsupported storage values are ignored", () => {
  for (const saved of [null, "xx", "../../fr"]) {
    const { i18n, root } = load(saved);
    assert.equal(i18n.locale, "en");
    assert.equal(root.lang, "en");
    assert.equal(i18n.t("Instrument connections"), "Instrument connections");
  }
});

test("French catalog interpolates named values and all ten choices have truthful coverage", () => {
  const { i18n } = load("fr");
  assert.equal(i18n.t("Wi-Fi adapter {letter}", { letter: "B" }), "Adaptateur Wi\u2011Fi B");
  // Plural variants come from {count}: French says 1 connecté, 0 connecté, 2 connectés.
  assert.equal(i18n.t("{count} connected", { count: 1 }), "1 connecté");
  assert.equal(i18n.t("{count} connected", { count: 2 }), "2 connectés");
  assert.equal(i18n.t("Connected to {name}", { name: "<custom telescope>" }), "Connecté à <custom telescope>");
  assert.equal(i18n.locales.length, 10);
  const expected=i18n.locales.filter(locale=>new Set(Object.keys(JSON.parse(readFileSync(new URL(`../locales/${locale.tag}.json`,import.meta.url),"utf8"))).map(key=>key.replace(/#(zero|one|two|few|many|other)$/,""))).size===Object.keys(i18n.catalogs.en).length).map(locale=>locale.tag);
  assert.equal(expected.length,10);
  assert.deepEqual(i18n.locales.filter(locale=>locale.complete).map(locale=>locale.tag),expected);
  for (const locale of i18n.locales.filter(locale => !locale.complete)) {
    const partial = load(locale.tag);
    assert.equal(partial.i18n.locale, locale.tag);
    assert.equal(partial.root.lang, "en");
    assert.equal(partial.i18n.t("Instrument connections"), "Instrument connections");
  }
});

test("HTML and client keys, interpolation and literal addresses match across ten locales", () => {
  const { i18n } = load();
  const html = readFileSync(new URL("../wifi_bridge/static/index.html", import.meta.url), "utf8");
  const decode = value => value.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">");
  const keys = [...html.matchAll(/data-i18n(?:-aria-label|-placeholder)?="([^"]*)"/g)].map(match => decode(match[1]));
  for (const file of ["app.js", "cameras.js", "session-cards.js", "session-page.js", "spaces.js", "theme.js", "events.js", "pwa.js", "secure.js"]) {
    const script = readFileSync(new URL("../wifi_bridge/static/" + file, import.meta.url), "utf8");
    keys.push(...[...script.matchAll(/\bt\("([^"\n]+)"/g)].map(match => match[1]));
  }
  for (const key of keys) assert.ok(Object.hasOwn(i18n.catalogs.en, key), "Missing English key: " + key);
  const placeholders = text => [...text.matchAll(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g)].map(match => match[1]).sort();
  for (const [key, english] of Object.entries(i18n.catalogs.en)) {
    for(const locale of i18n.locales.filter(locale=>locale.complete)){
      const value=i18n.catalogs[locale.tag][key];assert.equal(typeof value,"string",locale.tag+": "+key);
      assert.deepEqual(placeholders(value),placeholders(english),locale.tag+": "+key);
      for(const literal of key.match(/https?:\/\/[A-Za-z0-9./:_-]+|(?:[0-9]{1,3}\.){3}[0-9]{1,3}|\.local\b|\/api\/v[0-9]+(?:\/[A-Za-z0-9_-]+)*|\/interfaces\b/g)||[])assert.ok(value.includes(literal),locale.tag+": address/URL changed: "+key);
    }
  }
});
