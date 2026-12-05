/**
 * Brake · GET /validate?url= refuses URLs that would make the Worker fetch
 * somewhere it shouldn't (SSRF), and still fetches a public card.
 * No network: globalThis.fetch is replaced per test.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { call, buildServerCard } from "./_helpers.mjs";
import { rejectReason, fetchCard, MAX_BYTES } from "../src/safe-fetch.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fetch that fails the test if the Worker ever calls it. */
function forbidFetch() {
  globalThis.fetch = async (u) => {
    throw new Error(`fetch must not be called (got ${u})`);
  };
}

/** A fetch that answers from a map of url → Response factory, recording calls. */
function fakeFetch(routes) {
  const calls = [];
  globalThis.fetch = async (u, init) => {
    calls.push({ url: String(u), init });
    const make = routes[String(u)];
    if (!make) throw new Error(`unexpected fetch ${u}`);
    return make(init);
  };
  return calls;
}

const card = () => buildServerCard("context.faf.one");
const jsonRes = (body, ct = "application/json") =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": ct } });
const redirect = (to, status = 302) => new Response(null, { status, headers: { location: to } });

async function getValidate(target) {
  const res = await call(`/validate?url=${encodeURIComponent(target)}`);
  return { status: res.status, body: await res.json() };
}

const REFUSED = {
  "http: (not https)": "http://example.com/card.json",
  "file: scheme": "file:///etc/passwd",
  "credentials in URL": "https://user:pass@example.com/card.json",
  "username only": "https://user@example.com/card.json",
  "localhost": "https://localhost/card.json",
  "localhost with trailing dot": "https://localhost./card.json",
  "*.localhost": "https://api.localhost/card.json",
  "*.internal": "https://metadata.google.internal/computeMetadata/v1/",
  "IPv4 loopback": "https://127.0.0.1/card.json",
  "IPv4 loopback, decimal form": "https://2130706433/card.json",
  "IPv4 loopback, hex form": "https://0x7f000001/card.json",
  "IPv4 10/8": "https://10.1.2.3/card.json",
  "IPv4 172.16/12": "https://172.20.0.1/card.json",
  "IPv4 192.168/16": "https://192.168.1.1/card.json",
  "IPv4 link-local": "https://169.254.10.10/card.json",
  "cloud metadata 169.254.169.254": "https://169.254.169.254/latest/meta-data/",
  "Alibaba metadata 100.100.100.200": "https://100.100.100.200/latest/meta-data/",
  "IPv4 0.0.0.0": "https://0.0.0.0/card.json",
  "IPv6 loopback": "https://[::1]/card.json",
  "IPv6 unspecified": "https://[::]/card.json",
  "IPv6 unique local": "https://[fd00::1]/card.json",
  "AWS IPv6 metadata fd00:ec2::254": "https://[fd00:ec2::254]/latest/meta-data/",
  "IPv6 link-local": "https://[fe80::1]/card.json",
  "IPv4-mapped IPv6 loopback": "https://[::ffff:127.0.0.1]/card.json",
  "IPv4-mapped IPv6 metadata": "https://[::ffff:169.254.169.254]/latest/meta-data/",
  "NAT64 to private": "https://[64:ff9b::10.0.0.1]/card.json",
  "not a URL": "not a url",
};

for (const [name, target] of Object.entries(REFUSED)) {
  test(`Brake · GET /validate refuses ${name}, without fetching`, async () => {
    forbidFetch();
    const { status, body } = await getValidate(target);
    assert.equal(status, 400);
    assert.match(body.error, /:/);
    assert.ok(rejectReason(target), `rejectReason should refuse ${target}`);
  });
}

test("Brake · a public IPv4 and IPv6 literal pass the host check", () => {
  assert.equal(rejectReason("https://93.184.215.14/card.json"), null);
  assert.equal(rejectReason("https://[2606:4700::1111]/card.json"), null);
});

test("Brake · a valid public card URL is fetched and validated", async () => {
  const target = "https://cards.example.com/.well-known/mcp/server-card";
  const calls = fakeFetch({ [target]: () => jsonRes(card(), "application/mcp-server-card+json") });
  const { status, body } = await getValidate(target);
  assert.equal(status, 200);
  assert.equal(body.conformant, true, JSON.stringify(body.errors));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "manual");
  assert.ok(calls[0].init.signal, "an AbortSignal is passed");
});

test("Brake · a redirect to a private address is refused at that hop", async () => {
  const start = "https://cards.example.com/card";
  const calls = fakeFetch({ [start]: () => redirect("https://169.254.169.254/latest/meta-data/") });
  const { status, body } = await getValidate(start);
  assert.equal(status, 400);
  assert.match(body.error, /redirect refused/);
  assert.equal(calls.length, 1, "the private hop is never fetched");
});

test("Brake · up to 2 public redirects are followed", async () => {
  const a = "https://a.example.com/card";
  const b = "https://b.example.com/card";
  const c = "https://c.example.com/card";
  const calls = fakeFetch({ [a]: () => redirect(b), [b]: () => redirect(c, 301), [c]: () => jsonRes(card()) });
  const { status, body } = await getValidate(a);
  assert.equal(status, 200);
  assert.equal(body.conformant, true);
  assert.equal(calls.length, 3);
});

test("Brake · a third redirect is refused", async () => {
  const urls = ["a", "b", "c", "d"].map((x) => `https://${x}.example.com/card`);
  fakeFetch({
    [urls[0]]: () => redirect(urls[1]),
    [urls[1]]: () => redirect(urls[2]),
    [urls[2]]: () => redirect(urls[3]),
    [urls[3]]: () => jsonRes(card()),
  });
  const { status, body } = await getValidate(urls[0]);
  assert.equal(status, 400);
  assert.match(body.error, /more than 2 redirects/);
});

test("Brake · a non-JSON content-type is refused", async () => {
  const target = "https://cards.example.com/card";
  fakeFetch({ [target]: () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }) });
  const { status, body } = await getValidate(target);
  assert.equal(status, 400);
  assert.match(body.error, /not JSON/);
});

test("Brake · a body over 256 KB is refused, declared or streamed", async () => {
  const target = "https://cards.example.com/card";
  const big = "x".repeat(MAX_BYTES + 1);
  fakeFetch({ [target]: () => new Response(big, { status: 200, headers: { "content-type": "application/json" } }) });
  const streamed = await getValidate(target);
  assert.equal(streamed.status, 400);
  assert.match(streamed.body.error, /larger than/);

  fakeFetch({
    [target]: () => new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": String(MAX_BYTES + 1) } }),
  });
  const declared = await getValidate(target);
  assert.equal(declared.status, 400);
  assert.match(declared.body.error, /larger than/);
});

test("Brake · a fetch that hangs is aborted (timeout)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.fetch = (_u, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const p = fetchCard("https://slow.example.com/card");
  t.mock.timers.tick(5000);
  await assert.rejects(p, /timed out after 5s/);
});

test("Brake · POST /validate (card in the body) is unchanged and never fetches", async () => {
  forbidFetch();
  const res = await call("/validate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(card()),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).conformant, true);
});
