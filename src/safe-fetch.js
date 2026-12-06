/**
 * Guarded fetch for GET /validate?url=: the caller names the URL, so every
 * hop is checked before the Worker requests it.
 *
 * Rules: https on the default port only, no credentials in the URL, no
 * single-label names, no localhost / *.localhost / *.internal / *.local /
 * *.home.arpa names, nothing on faf.one (this Worker's zone) or on the host
 * the request came in on (the caller passes it; its own card is validated in
 * process instead, see ownCardPath), no IPv4
 * literal in a private, loopback, link-local, metadata, shared or reserved
 * range, and no IPv6 literal outside global unicast (2000::/3, minus 6to4,
 * Teredo and documentation, which can carry or stand for other addresses).
 * Redirects are followed by hand, at most 2, each hop checked against the
 * same rules. 5 s timeout for the whole chain, body read included; body
 * capped at 256 KB and must parse as JSON. The content-type is not checked:
 * raw GitHub files, gists and object stores serve JSON as text/plain or
 * application/octet-stream, and JSON.parse is the real test.
 *
 * Every failure after the first request is reported to the caller as one
 * message (UPSTREAM_FAILED), so the reply doesn't say whether a host answered
 * or how. Response time still differs (a timeout takes 5 s, a refused
 * connection doesn't). The detailed reason stays on the error as `detail`.
 *
 * A hostname is checked as written; DNS answers are not (a Worker can't
 * resolve names itself). A public name that resolves to a private address
 * passes this check, and Cloudflare refuses the connection: measured on the
 * live Worker 2026-12-05, 127.0.0.1.nip.io, localtest.me (127.0.0.1) and
 * 10.0.0.1.nip.io each came back "fetch returned 530".
 */

export const MAX_REDIRECTS = 2;
export const TIMEOUT_MS = 5000;
export const MAX_BYTES = 256 * 1024;

// [first, last] address pairs, inclusive, as 32-bit numbers.
const BLOCKED_V4 = [
  ["0.0.0.0", "0.255.255.255"], // "this network"
  ["10.0.0.0", "10.255.255.255"], // private
  ["100.64.0.0", "100.127.255.255"], // shared (CGNAT); includes 100.100.100.200 metadata
  ["127.0.0.0", "127.255.255.255"], // loopback
  ["169.254.0.0", "169.254.255.255"], // link-local; includes 169.254.169.254 metadata
  ["172.16.0.0", "172.31.255.255"], // private
  ["192.0.0.0", "192.0.0.255"], // IETF protocol assignments
  ["192.0.2.0", "192.0.2.255"], // documentation
  ["192.88.99.0", "192.88.99.255"], // 6to4 relay anycast
  ["192.168.0.0", "192.168.255.255"], // private
  ["198.18.0.0", "198.19.255.255"], // benchmarking
  ["198.51.100.0", "198.51.100.255"], // documentation
  ["203.0.113.0", "203.0.113.255"], // documentation
  ["224.0.0.0", "255.255.255.255"], // multicast, reserved, broadcast
].map(([a, b]) => [v4ToInt(a), v4ToInt(b)]);

function v4ToInt(s) {
  return s.split(".").reduce((n, p) => n * 256 + Number(p), 0);
}

function isV4Literal(h) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) && h.split(".").every((p) => Number(p) <= 255);
}

function blockedV4(h) {
  const n = v4ToInt(h);
  return BLOCKED_V4.some(([a, b]) => n >= a && n <= b);
}

/** Expand an IPv6 literal (no brackets) to 8 numbers, or null if malformed. */
function v6Groups(h) {
  let s = h.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // A trailing dotted IPv4 (::ffff:1.2.3.4) becomes two hex groups.
  const m = s.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (m) {
    if (!isV4Literal(m[2])) return null;
    const n = v4ToInt(m[2]);
    s = `${m[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const parts = [...head, ...Array(fill).fill("0"), ...tail];
  if (parts.length !== 8 || !parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => parseInt(p, 16));
}

function blockedV6(h) {
  const g = v6Groups(h);
  if (!g) return true; // unparseable: refuse
  // Only global unicast, 2000::/3. That alone refuses ::, ::1, ::ffff:a.b.c.d,
  // ::a.b.c.d, 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64), 100::/64, fc00::/7
  // (incl. fd00:ec2::254 metadata), fe80::/10, fec0::/10 and ff00::/8.
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2002) return true; // 6to4: carries an IPv4 address
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if ((g[0] & 0xfff0) === 0x3ff0) return true; // 3fff::/20 documentation
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return true; // 2001:2::/48 benchmarking
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true; // 2001:10::/28 ORCHID
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return true; // 2001:20::/28 ORCHIDv2
  return false;
}

/** Check one URL against the rules. Returns null when allowed, else the reason. */
export function rejectReason(raw, selfHost = "") {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return "not a valid URL";
  }
  if (u.protocol !== "https:") return "only https: URLs are fetched";
  if (u.username || u.password) return "credentials in the URL are not allowed";
  if (u.port) return "only the default https port is allowed";
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return "no host";
  if (host === "localhost" || host.endsWith(".localhost")) return "localhost is not allowed";
  const under = (zone) => host === zone || host.endsWith(`.${zone}`);
  if (["internal", "local", "home.arpa"].some(under)) return "internal hostnames are not allowed";
  if (under("faf.one")) return "this service's own domain is not fetched";
  const self = selfHost.toLowerCase().replace(/\.+$/, "");
  if (self && host === self) return "this service's own domain is not fetched";
  if (host.startsWith("[") && host.endsWith("]")) {
    return blockedV6(host.slice(1, -1)) ? "private or reserved IPv6 address" : null;
  }
  if (isV4Literal(host)) return blockedV4(host) ? "private or reserved IPv4 address" : null;
  if (!host.includes(".")) return "single-label hostnames are not allowed";
  return null;
}

/**
 * True when `raw` names this Worker's own card at the origin the request came
 * in on (`self`, the request URL): same scheme, host and port, so it also
 * works under `wrangler dev` (http://localhost:8787). One trailing slash is
 * allowed on the path.
 */
export function ownCardPath(raw, self) {
  let u, s;
  try {
    u = new URL(raw);
    s = new URL(self);
  } catch {
    return false;
  }
  const host = (h) => h.toLowerCase().replace(/\.+$/, "");
  const path = u.pathname.replace(/\/$/, "");
  return (
    u.protocol === s.protocol &&
    u.port === s.port &&
    !u.username &&
    !u.password &&
    host(u.hostname) === host(s.hostname) &&
    (path === "/mcp/server-card" || path === "/.well-known/mcp/server-card")
  );
}

async function readCapped(res, signal) {
  const declared = Number(res.headers.get("content-length"));
  if (declared > MAX_BYTES) {
    discard(res);
    throw upstream(`response larger than ${MAX_BYTES} bytes`);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  // The timer must stop a body that stalls or drips, whether or not the
  // runtime ties the body stream to the fetch signal.
  const onAbort = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", onAbort, { once: true });
  const stop = aborted(signal);
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stop]);
      // Cancelling on abort can end the read as "done"; that is a timeout.
      if (signal.aborted) throw upstream(`timed out after ${TIMEOUT_MS / 1000}s`);
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw upstream(`response larger than ${MAX_BYTES} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** What the caller sees for any failure after the first request is sent. */
export const UPSTREAM_FAILED = "could not fetch a JSON Server Card from that URL";

/**
 * `message` is what the endpoint returns; `detail` is the precise reason.
 * Refusals before any request keep their reason as the message; failures
 * after it share UPSTREAM_FAILED.
 */
export class SafeFetchError extends Error {
  constructor(message, detail = message) {
    super(message);
    this.detail = detail;
  }
}

const upstream = (detail) => new SafeFetchError(UPSTREAM_FAILED, detail);

function aborted(signal) {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(upstream(`timed out after ${TIMEOUT_MS / 1000}s`));
    signal.addEventListener("abort", () => reject(upstream(`timed out after ${TIMEOUT_MS / 1000}s`)), { once: true });
  });
}

function discard(res) {
  res.body?.cancel().catch(() => {});
}

/**
 * Fetch a Server Card from a caller-supplied URL under the rules above.
 * Resolves to the parsed JSON; throws SafeFetchError with a plain reason.
 */
export async function fetchCard(raw, fetchImpl = fetch, selfHost = "") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const timedOut = () => upstream(`timed out after ${TIMEOUT_MS / 1000}s`);
  try {
    let target = raw;
    for (let hop = 0; ; hop++) {
      const reason = rejectReason(target, selfHost);
      if (reason) throw hop ? upstream(`redirect refused: ${reason}`) : new SafeFetchError(reason);
      // Fetch exactly the URL that was checked.
      const href = new URL(target).href;
      let res;
      try {
        res = await fetchImpl(href, {
          redirect: "manual",
          signal: controller.signal,
          headers: { accept: "application/mcp-server-card+json, application/json" },
        });
      } catch {
        throw controller.signal.aborted ? timedOut() : upstream("could not fetch");
      }
      if (res.status >= 300 && res.status < 400) {
        discard(res);
        const loc = res.headers.get("location");
        if (!loc) throw upstream(`redirect ${res.status} without a Location`);
        if (hop >= MAX_REDIRECTS) throw upstream(`more than ${MAX_REDIRECTS} redirects`);
        try {
          target = new URL(loc, href).toString();
        } catch {
          throw upstream("redirect to an invalid URL");
        }
        continue;
      }
      if (!res.ok) {
        discard(res);
        throw upstream(`fetch returned ${res.status}`);
      }
      let text;
      try {
        text = await readCapped(res, controller.signal);
      } catch (e) {
        if (e instanceof SafeFetchError) throw e;
        throw controller.signal.aborted ? timedOut() : upstream("could not read the response");
      }
      try {
        return JSON.parse(text);
      } catch {
        throw upstream("response is not valid JSON");
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
