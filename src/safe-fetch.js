/**
 * Guarded fetch for GET /validate?url=: the caller names the URL, so every
 * hop is checked before the Worker requests it.
 *
 * Rules: https only, no credentials in the URL, no localhost / *.localhost /
 * *.internal names, no IP literal in a private, loopback, link-local,
 * metadata, shared or reserved range (IPv4 and IPv6, including IPv4 carried
 * inside IPv6). Redirects are followed by hand, at most 2, each hop checked
 * against the same rules. 5 s timeout for the whole chain, JSON content-type
 * required, body capped at 256 KB.
 *
 * A hostname is checked as written; DNS answers are not (a Worker can't
 * resolve names itself), so a public name that resolves to a private address
 * is out of reach of this check.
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
  const embeddedV4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return blockedV4(embeddedV4()); // ::ffff:a.b.c.d
  if (g.slice(0, 6).every((x) => x === 0)) return true; // ::a.b.c.d (deprecated compatible)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return blockedV4(embeddedV4()); // NAT64
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (incl. fd00:ec2::254 metadata)
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

/** Check one URL against the rules. Returns null when allowed, else the reason. */
export function rejectReason(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return "not a valid URL";
  }
  if (u.protocol !== "https:") return "only https: URLs are fetched";
  if (u.username || u.password) return "credentials in the URL are not allowed";
  let host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return "no host";
  if (host === "localhost" || host.endsWith(".localhost")) return "localhost is not allowed";
  if (host === "internal" || host.endsWith(".internal")) return "internal hostnames are not allowed";
  if (host.startsWith("[") && host.endsWith("]")) {
    return blockedV6(host.slice(1, -1)) ? "private or reserved IPv6 address" : null;
  }
  if (isV4Literal(host)) return blockedV4(host) ? "private or reserved IPv4 address" : null;
  return null;
}

function isJsonType(ct) {
  const t = (ct || "").split(";")[0].trim().toLowerCase();
  return /^application\/([a-z0-9.+-]*\+)?json$/.test(t);
}

async function readCapped(res) {
  const declared = Number(res.headers.get("content-length"));
  if (declared > MAX_BYTES) throw new SafeFetchError(`response larger than ${MAX_BYTES} bytes`);
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new SafeFetchError(`response larger than ${MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export class SafeFetchError extends Error {}

/**
 * Fetch a Server Card from a caller-supplied URL under the rules above.
 * Resolves to the parsed JSON; throws SafeFetchError with a plain reason.
 */
export async function fetchCard(raw, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let target = raw;
    for (let hop = 0; ; hop++) {
      const reason = rejectReason(target);
      if (reason) throw new SafeFetchError(hop ? `redirect refused: ${reason}` : reason);
      let res;
      try {
        res = await fetchImpl(target, {
          redirect: "manual",
          signal: controller.signal,
          headers: { accept: "application/mcp-server-card+json, application/json" },
        });
      } catch {
        throw new SafeFetchError(controller.signal.aborted ? `timed out after ${TIMEOUT_MS / 1000}s` : "could not fetch");
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new SafeFetchError(`redirect ${res.status} without a Location`);
        if (hop >= MAX_REDIRECTS) throw new SafeFetchError(`more than ${MAX_REDIRECTS} redirects`);
        target = new URL(loc, target).toString();
        continue;
      }
      if (!res.ok) throw new SafeFetchError(`fetch returned ${res.status}`);
      if (!isJsonType(res.headers.get("content-type"))) {
        throw new SafeFetchError("response is not JSON (content-type)");
      }
      let text;
      try {
        text = await readCapped(res);
      } catch (e) {
        if (e instanceof SafeFetchError) throw e;
        throw new SafeFetchError(controller.signal.aborted ? `timed out after ${TIMEOUT_MS / 1000}s` : "could not read the response");
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new SafeFetchError("response is not valid JSON");
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
