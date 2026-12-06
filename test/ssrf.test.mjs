/**
 * Brake · GET /validate?url= refuses URLs that would make the Worker fetch
 * somewhere it shouldn't (SSRF), and still fetches a public card.
 * No network: globalThis.fetch is replaced per test.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { call, buildServerCard } from "./_helpers.mjs";
import worker from "../src/index.js";
import { rejectReason, fetchCard, ownCardPath, MAX_BYTES, UPSTREAM_FAILED, SafeFetchError } from "../src/safe-fetch.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fetch that records every call; a refused URL must leave it at zero. */
function forbidFetch() {
  const calls = [];
  globalThis.fetch = async (u) => {
    calls.push(String(u));
    throw new Error(`fetch must not be called (got ${u})`);
  };
  return calls;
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
  "non-default port": "https://example.com:8443/card.json",
  "two trailing dots on localhost": "https://localhost../card.json",
  "single-label name": "https://metadata/computeMetadata/v1/",
  "*.local": "https://printer.local/card.json",
  "*.home.arpa": "https://router.home.arpa/card.json",
  "this service's own host": "https://context.faf.one/validate?url=https://example.com/c",
  "the faf.one zone": "https://faf.one/card.json",
  "IPv4 6to4 relay 192.88.99.1": "https://192.88.99.1/card.json",
  "6to4 wrapping metadata": "https://[2002:a9fe:a9fe::]/",
  "6to4 wrapping loopback": "https://[2002:7f00:1::]/",
  "local-use NAT64 to loopback": "https://[64:ff9b:1::7f00:1]/",
  "IPv4-translated loopback": "https://[::ffff:0:127.0.0.1]/",
  "Teredo": "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
  "IPv6 discard 100::1": "https://[100::1]/",
  "IPv6 documentation 3fff::1": "https://[3fff::1]/",
  "IPv6 benchmarking 2001:2::1": "https://[2001:2::1]/",
  "IPv6 ORCHID 2001:10::1": "https://[2001:10::1]/",
  "IPv6 ORCHIDv2 2001:20::1": "https://[2001:20::1]/",
  "this service's own host, any other path": "https://context.faf.one/validate?url=x",
};

for (const [name, target] of Object.entries(REFUSED)) {
  test(`Brake · GET /validate refuses ${name}, without fetching`, async () => {
    const calls = forbidFetch();
    const reason = rejectReason(target);
    assert.ok(reason, `rejectReason should refuse ${target}`);
    const { status, body } = await getValidate(target);
    assert.equal(status, 400);
    assert.equal(body.error, `${target}: ${reason}`);
    assert.equal(calls.length, 0, "nothing is fetched");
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

/** fetchCard's rejection, for checking the precise reason behind the shared message. */
async function failure(target) {
  try {
    await fetchCard(target);
  } catch (e) {
    assert.ok(e instanceof SafeFetchError);
    return e;
  }
  assert.fail("fetchCard should have failed");
}

test("Brake · a redirect to a private address is refused at that hop", async () => {
  const start = "https://cards.example.com/card";
  const calls = fakeFetch({ [start]: () => redirect("https://169.254.169.254/latest/meta-data/") });
  const { status, body } = await getValidate(start);
  assert.equal(status, 400);
  assert.equal(body.error, `${start}: ${UPSTREAM_FAILED}`);
  assert.equal(calls.length, 1, "the private hop is never fetched");
  assert.match((await failure(start)).detail, /^redirect refused: private or reserved IPv4/);
});

test("Brake · a redirect to http: is refused at that hop", async () => {
  const start = "https://cards.example.com/card";
  const calls = fakeFetch({ [start]: () => redirect("http://cards.example.com/card") });
  assert.match((await failure(start)).detail, /^redirect refused: only https/);
  assert.equal(calls.length, 1);
});

test("Brake · every failure after the first request reads the same to the caller", async () => {
  const t = "https://cards.example.com/card";
  const cases = {
    "could not fetch": () => { throw new Error("boom"); },
    "fetch returned 403": () => new Response("no", { status: 403 }),
    "fetch returned 404": () => new Response("no", { status: 404 }),
    "response is not valid JSON": () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    "response is not valid JSON": () => new Response("{nope", { status: 200, headers: { "content-type": "application/json" } }),
    "without a Location": () => new Response(null, { status: 302 }),
  };
  for (const [detail, make] of Object.entries(cases)) {
    fakeFetch({ [t]: make });
    const { status, body } = await getValidate(t);
    assert.equal(status, 400, detail);
    assert.equal(body.error, `${t}: ${UPSTREAM_FAILED}`, detail);
    fakeFetch({ [t]: make });
    assert.match((await failure(t)).detail, new RegExp(detail), detail);
  }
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
  assert.match((await failure(urls[0])).detail, /more than 2 redirects/);
});

test("Brake · a card served as text/plain, octet-stream or with no content-type is accepted", async () => {
  const target = "https://raw.githubusercontent.com/acme/acme-mcp/main/server-card.json";
  for (const ct of ["text/plain; charset=utf-8", "application/octet-stream", null]) {
    fakeFetch({
      [target]: () => new Response(JSON.stringify(card()), { status: 200, headers: ct ? { "content-type": ct } : {} }),
    });
    const { status, body } = await getValidate(target);
    assert.equal(status, 200, String(ct));
    assert.equal(body.conformant, true, String(ct));
  }
});

test("Brake · an HTML page is refused: it is not valid JSON", async () => {
  const target = "https://cards.example.com/card";
  fakeFetch({ [target]: () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }) });
  const { status, body } = await getValidate(target);
  assert.equal(status, 400);
  assert.equal(body.error, `${target}: ${UPSTREAM_FAILED}`);
  assert.match((await failure(target)).detail, /not valid JSON/);
});

test("Brake · the page's own-card link validates this Worker's card in process, without fetching", async () => {
  for (const path of ["/mcp/server-card", "/.well-known/mcp/server-card"]) {
    const calls = forbidFetch();
    const { status, body } = await getValidate(`https://context.faf.one${path}`);
    assert.equal(status, 200, path);
    assert.equal(body.conformant, true, JSON.stringify(body.errors));
    assert.equal(calls.length, 0, "nothing is fetched");
  }
});

test("Brake · ownCardPath matches only this origin (scheme, host, port) and the two card paths", () => {
  const self = "https://context.faf.one/validate?url=x";
  assert.equal(ownCardPath("https://context.faf.one/mcp/server-card", self), true);
  assert.equal(ownCardPath("https://CONTEXT.faf.one./.well-known/mcp/server-card", self), true);
  assert.equal(ownCardPath("https://context.faf.one/mcp/server-card/", self), true, "one trailing slash");
  assert.equal(ownCardPath("https://context.faf.one:443/mcp/server-card", self), true, "443 is the default");
  assert.equal(ownCardPath("http://context.faf.one/mcp/server-card", self), false);
  assert.equal(ownCardPath("https://context.faf.one:8443/mcp/server-card", self), false);
  assert.equal(ownCardPath("https://u@context.faf.one/mcp/server-card", self), false);
  assert.equal(ownCardPath("https://other.faf.one/mcp/server-card", self), false);
  assert.equal(ownCardPath("https://context.faf.one/mcp/server-card/x", self), false);
  assert.equal(ownCardPath("https://context.faf.one/mcp/server-card//", self), false);
  assert.equal(ownCardPath("not a url", self), false);
  const local = "http://localhost:8787/validate?url=x";
  assert.equal(ownCardPath("http://localhost:8787/mcp/server-card", local), true, "wrangler dev");
  assert.equal(ownCardPath("http://localhost:9999/mcp/server-card", local), false, "another port");
});

test("Brake · under wrangler dev the own-card link validates in process, without fetching", async () => {
  const calls = forbidFetch();
  const own = encodeURIComponent("http://localhost:8787/mcp/server-card");
  const res = await worker.fetch(new Request(`http://localhost:8787/validate?url=${own}`), {}, {});
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.conformant, true, JSON.stringify(body.errors));
  assert.equal(calls.length, 0);
});

test("Brake · a trailing slash on the own-card URL still validates in process", async () => {
  const calls = forbidFetch();
  const { status, body } = await getValidate("https://context.faf.one/mcp/server-card/");
  assert.equal(status, 200);
  assert.equal(body.conformant, true);
  assert.equal(calls.length, 0);
});

test("Brake · the request's own host is refused even off faf.one (previews, forks)", () => {
  const self = "card-ref.acme.workers.dev";
  assert.match(rejectReason(`https://${self}/anything`, self), /own domain/);
  assert.match(rejectReason(`https://${self.toUpperCase()}./x`, self), /own domain/);
  assert.equal(rejectReason("https://cards.example.com/card", self), null);
});

test("Brake · a body over 256 KB is refused, declared or streamed", async () => {
  const target = "https://cards.example.com/card";
  const big = "x".repeat(MAX_BYTES + 1);
  fakeFetch({ [target]: () => new Response(big, { status: 200, headers: { "content-type": "application/json" } }) });
  assert.match((await failure(target)).detail, /larger than/);

  fakeFetch({
    [target]: () => new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": String(MAX_BYTES + 1) } }),
  });
  assert.match((await failure(target)).detail, /larger than/);
});

test("Brake · a fetch that hangs is aborted (timeout)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.fetch = (_u, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const p = fetchCard("https://slow.example.com/card");
  t.mock.timers.tick(5000);
  await assert.rejects(p, (e) => e.detail === "timed out after 5s");
});

test("Brake · a body that stalls after the headers is stopped by the timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Headers at once, one byte, then nothing; the body ignores the fetch signal.
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode("{"));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const p = fetchCard("https://drip.example.com/card");
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(5000);
  await assert.rejects(p, (e) => e.detail === "timed out after 5s");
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
