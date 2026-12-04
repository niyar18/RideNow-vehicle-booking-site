// Read-only smoke check for a local or public deployment; does not submit to Google.
import assert from "node:assert/strict";
const base = new URL(process.env.SITEMAP_TEST_ORIGIN ?? "http://127.0.0.1:3967");
const canonicalOrigin = "https://www.jaatri.in";
const paths = [
  "/", "/book", "/fleet", "/explore", "/safety", "/faq", "/contact", "/terms", "/privacy",
  "/cookies", "/payment-terms", "/partner-terms", "/cancellation-refund", "/grievance",
];
async function get(pathname) {
  const response = await fetch(new URL(pathname, base), { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, 200, pathname + " should be public and not redirect");
  return response;
}
const [sitemap, robots] = await Promise.all([get("/sitemap.xml"), get("/robots.txt")]);
assert.match(sitemap.headers.get("content-type"), /xml/i);
const xml = await sitemap.text();
assert.doesNotMatch(xml, /<lastmod>/);
const found = Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/g), (m) => m[1]);
assert.deepEqual(found, paths.map((path) => new URL(path, canonicalOrigin).href));
const text = await robots.text();
assert.ok(text.split(/\r?\n/).includes("Sitemap: https://www.jaatri.in/sitemap.xml"));
for (const path of ["/admin", "/checkout", "/ride/", "/api/"]) {
  assert.ok(text.split(/\r?\n/).includes("Disallow: " + path));
}
for (let i = 0; i < paths.length; i += 4) {
  await Promise.all(paths.slice(i, i + 4).map(async (path) => {
    const response = await get(path);
    const html = await response.text();
    const canonical = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i)?.[1];
    assert.ok(canonical, path + " missing canonical");
    assert.equal(new URL(canonical).href, new URL(path, canonicalOrigin).href);
    assert.doesNotMatch(html, /<meta\s+name="robots"[^>]*content="[^"]*\bnoindex\b/i);
  }));
}
console.log("Verified 14 public sitemap URLs, self-canonicals, robots sitemap link and private-route exclusions.");

function description(html) {
  return html.match(/<meta\s+name="description"\s+content="([^"]+)"/i)?.[1];
}
const targets = ["/", "/book", "/fleet", "/explore", "/safety", "/faq", "/contact"];
const snippets = new Set();
for (const path of targets) {
  const html = await (await get(path)).text();
  const snippet = description(html);
  assert.ok(snippet && snippet.length >= 50, path + " missing a descriptive snippet");
  assert.ok(!snippets.has(snippet), path + " reuses another page description");
  snippets.add(snippet);
  if (path === "/") {
    assert.match(html, /<title>Jaatri[^<]+Assam<\/title>/i);
    const json = Array.from(html.matchAll(/<script type="application\/ld\+json">([^<]+)<\/script>/g), (m) => JSON.parse(m[1]));
    const websites = json.flatMap((m) => m["@graph"] ?? [m]).filter((m) => m["@type"] === "WebSite");
    assert.equal(websites.length, 1);
    assert.equal(websites[0].name, "Jaatri");
    assert.equal(websites[0].url, canonicalOrigin + "/");
  } else {
    assert.doesNotMatch(html, /"@type":"WebSite"/);
  }
}
for (const path of ["/track/seo-fixture-no-live-ride", "/group/join"]) {
  const html = await (await get(path)).text();
  assert.match(html, /<meta\s+name="robots"[^>]*content="[^"]*\bnoindex\b/i);
}
console.log("Verified local search titles and unique descriptions, one homepage WebSite entity, and noindex on shared trip/join pages.");

for (const path of ["/jaatri-seo-missing-page", "/partner-terms-retired/old"]) {
  const response = await fetch(new URL(path, base), { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, 404, path + " should not redirect to the homepage");
  assert.equal(response.headers.get("location"), null);
}
for (const path of ["/checkout", "/partners/dashboard", "/ride/seo-fixture-no-live-ride"]) {
  const response = await fetch(new URL(path, base), { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, 307, path + " should still require sign-in");
  assert.equal(new URL(response.headers.get("location"), base).pathname, "/");
}
console.log("Verified missing pages return 404 without changing protected-page redirects.");
