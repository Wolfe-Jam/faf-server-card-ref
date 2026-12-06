/**
 * faf-server-card-ref — a Cloudflare Worker that is, in one file:
 *   1. an AI Catalog (discovery entrypoint, v0.9) at /.well-known/ai-catalog.json
 *      and /.well-known/mcp/catalog.json
 *   2. a conformant MCP Server Card at /mcp/server-card (the reserved default,
 *      post experimental-ext-server-card#22) + /.well-known/mcp/server-card (back-compat)
 *   3. a live minimal MCP endpoint at /mcp
 * — the card + the runtime both carry FAF context in the reverse-DNS `_meta` slot.
 *
 * A reference artifact ("show the flow, don't pitch"): with receipts you can curl,
 * FAF context rides MCP's discovery + protocol layers as a well-behaved `_meta`
 * extension. The card is validated against MCP's own published schema (npm test).
 */

import { AI_CATALOG_MEDIA_TYPE,
  buildServerCard,
  buildCatalog,
  fafContext,
  SERVER_NAME,
  SERVER_TITLE,
  CARD_MEDIA_TYPE,
} from "./card.js";
import { PROJECT_FAF } from "./projectfaf.js";
import validate from "./validator.cjs"; // ajv standalone (precompiled, no runtime eval)
import { fetchCard, ownCardPath, SafeFetchError, UPSTREAM_FAILED } from "./safe-fetch.js";

const FAF_MEDIA_TYPE = "application/vnd.faf+yaml";

/** A path starting with one "/" resolved against the request; anything else as given. */
function relativeTo(target, url) {
  return target.startsWith("/") && !target.startsWith("//") ? new URL(target, url).href : target;
}

/** Validate a card against MCP's published schema → {conformant, errors}. */
function validationResult(card) {
  const ok = validate(card);
  return {
    conformant: !!ok,
    errors: ok
      ? []
      : (validate.errors || []).map((e) => ({
          path: e.instancePath || "/",
          message: e.message,
        })),
  };
}

// Only what /mcp genuinely answers (honest-first). 2025-11-25 = the initialize handshake;
// 2026-07-28 = per-request `_meta`, with server/discover and ping.
const LEGACY_SUPPORTED = ["2025-11-25"];
const MODERN_SUPPORTED = ["2026-07-28"];
const ALL_SUPPORTED = [...MODERN_SUPPORTED, ...LEGACY_SUPPORTED];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

// One CORS set for the card and /mcp. ext-server-card discovery.md § CORS Requirements:
// GET with Content-Type + If-None-Match allowed, ETag exposed (browser clients revalidate).
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, if-none-match, mcp-protocol-version, mcp-method, mcp-name, accept",
  "access-control-expose-headers": "etag, mcp-session-id",
};

function json(body, init = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    ...init,
    headers: { ...JSON_HEADERS, ...cors, ...(init.headers || {}) },
  });
}

/** Server Card response — served with the `application/mcp-server-card+json`
 *  media type the spec reserves, echoed in Content-Type per content negotiation. */
async function cardResponse(request, host, nowISO) {
  const card = buildServerCard(host, nowISO);
  // `_meta["one.faf/context"].generated_at` is request time by design (the freshness
  // rider), so the bytes differ every time. The ETag is WEAK and hashes the card
  // without it: same card = same validator, and If-None-Match uses weak comparison.
  const stable = structuredClone(card);
  delete stable?._meta?.["one.faf/context"]?.generated_at;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(stable)));
  const etag = `W/"${[...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("")}"`;
  const headers = { "cache-control": "public, max-age=300", etag, ...cors };
  const match = request.headers.get("if-none-match");
  if (match && match.split(",").some((t) => t.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""))) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(JSON.stringify(card, null, 2), {
    headers: { "content-type": `${CARD_MEDIA_TYPE}; charset=utf-8`, ...headers },
  });
}

function rpcResult(id, result) {
  return json({ jsonrpc: "2.0", id, result });
}
function rpcError(id, code, message, status = 200, data) {
  return json({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }, { status });
}

/**
 * A 2026-07-28 request (per-request `_meta`), per streamable-http § Protocol Version Header
 * and § Server Validation: headers must be present and match the body (400, -32020),
 * the version must be one we support (400, -32022), unknown methods get 404 (-32601).
 */
function modernRequest(request, id, method, params, host, nowISO) {
  const bodyVersion = params?._meta?.[META_VERSION];
  const headerVersion = request.headers.get("mcp-protocol-version");
  const headerMethod = request.headers.get("mcp-method");
  if (!headerVersion || !headerMethod) {
    return rpcError(id ?? null, -32020, `Header mismatch: ${!headerVersion ? "MCP-Protocol-Version" : "Mcp-Method"} header is missing`, 400);
  }
  if (headerVersion !== bodyVersion) {
    return rpcError(id ?? null, -32020, `Header mismatch: MCP-Protocol-Version header value '${headerVersion}' does not match body value '${bodyVersion}'`, 400);
  }
  if (headerMethod !== method) {
    return rpcError(id ?? null, -32020, `Header mismatch: Mcp-Method header value '${headerMethod}' does not match body value '${method}'`, 400);
  }
  if (!MODERN_SUPPORTED.includes(bodyVersion)) {
    return rpcError(id ?? null, -32022, "Unsupported protocol version", 400, { supported: ALL_SUPPORTED, requested: bodyVersion });
  }
  switch (method) {
    case "server/discover":
      return rpcResult(id, {
        resultType: "complete",
        supportedVersions: ALL_SUPPORTED,
        capabilities: {},
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: SERVER_NAME, version: "1.0.0", title: SERVER_TITLE },
          // Same FAF context the card carries — discovery and protocol agree (#23).
          [SERVER_NAME]: fafContext(host, nowISO),
        },
      });
    case "ping":
      return rpcResult(id, { resultType: "complete" });
    default:
      return rpcError(id ?? null, -32601, `Method not found: ${method}`, 404);
  }
}

export default {
  async fetch(request, env, _ctx) {
    const url = new URL(request.url);
    const nowISO = new Date().toISOString();

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    // 1. The Catalog — discovery entrypoint. Points at the card's URL. The AI Catalog
    //    well-known path, with its media type; the #22 path stays as it was.
    if (url.pathname === "/.well-known/ai-catalog.json") {
      return json(buildCatalog(url.host), {
        headers: { "content-type": `${AI_CATALOG_MEDIA_TYPE}; charset=utf-8`, "cache-control": "public, max-age=300" },
      });
    }
    if (url.pathname === "/.well-known/mcp/catalog.json") {
      return json(buildCatalog(url.host), {
        headers: { "cache-control": "public, max-age=300" },
      });
    }

    // 1b. The .faf context artifact the card's `_meta.faf` points to (self-hosted).
    if (
      url.pathname === "/.well-known/project.faf" ||
      url.pathname === "/project.faf"
    ) {
      return new Response(PROJECT_FAF, {
        headers: {
          "content-type": `${FAF_MEDIA_TYPE}; charset=utf-8`,
          "cache-control": "public, max-age=300",
          ...cors,
        },
      });
    }

    // 2. The Server Card — reserved default `<mcp-url>/server-card`, plus the
    //    legacy `.well-known` path for back-compat (#22 moved it off .well-known).
    if (
      url.pathname === "/mcp/server-card" ||
      url.pathname === "/.well-known/mcp/server-card"
    ) {
      return cardResponse(request, url.host, nowISO);
    }

    // 3. Minimal live MCP endpoint (protocol layer) — keeps the card truthful.
    if (url.pathname === "/mcp" && request.method === "POST") {
      let msg;
      try {
        msg = await request.json();
      } catch {
        return rpcError(null, -32700, "Parse error");
      }
      const { id, method, params } = msg || {};
      if (method !== "initialize" && params?._meta?.[META_VERSION] !== undefined) {
        return modernRequest(request, id, method, params, url.host, nowISO);
      }

      switch (method) {
        case "initialize": {
          const asked = params?.protocolVersion;
          const protocolVersion = LEGACY_SUPPORTED.includes(asked)
            ? asked
            : LEGACY_SUPPORTED[0];
          return rpcResult(id, {
            protocolVersion,
            capabilities: {},
            serverInfo: { name: SERVER_NAME, version: "1.0.0", title: SERVER_TITLE },
            // Same FAF context the card carries — discovery and protocol agree (#23).
            _meta: { [SERVER_NAME]: fafContext(url.host, nowISO) },
          });
        }
        case "ping":
          return rpcResult(id, {});
        case "notifications/initialized":
          return new Response(null, { status: 202, headers: cors });
        default:
          return rpcError(id ?? null, -32601, `Method not found: ${method}`);
      }
    }

    // 3b. Validator — check ANY Server Card against MCP's published schema.
    if (url.pathname === "/validate") {
      let card;
      if (request.method === "POST") {
        try {
          card = await request.json();
        } catch {
          return json({ error: "POST body must be a JSON Server Card" }, { status: 400 });
        }
      } else if (request.method === "GET" && url.searchParams.get("url")) {
        const target = url.searchParams.get("url");
        // This Worker's own card is validated in process, never fetched.
        // The page's "check this site's own card" link sends the relative
        // path /mcp/server-card, resolved here against the request, so it
        // matches whatever host the Worker sees (production, a fork, or
        // wrangler dev, which rewrites requests to the configured route).
        // Any other URL: fetchCard checks every hop (https on 443, no
        // private, internal, faf.one or own-host names, ≤2 redirects, 5 s,
        // 256 KB). Failures after the first request share one message; the
        // precise reason goes to the log only.
        if (ownCardPath(target, url.href) || ownCardPath(relativeTo(target, url), url.href)) {
          card = buildServerCard(url.host, nowISO);
        } else {
          try {
            card = await fetchCard(target, fetch, url.hostname);
          } catch (e) {
            const why = e instanceof SafeFetchError ? e.message : UPSTREAM_FAILED;
            console.warn(`validate ${target}: ${e instanceof SafeFetchError ? e.detail : e}`);
            return json({ error: `${target}: ${why}` }, { status: 400 });
          }
        }
      } else {
        return json({ usage: "POST a Server Card JSON body, or GET /validate?url=<card-url>" });
      }
      return json(validationResult(card));
    }

    // 3c. Which commit is live (stamped by `npm run deploy`; null when run
    //     locally). The TAF receipt on main waits for it before live Tyres.
    if (url.pathname === "/card/version") {
      return json({ commit: env?.GIT_SHA || null }, { headers: { "cache-control": "no-store" } });
    }

    // 4. Human-readable explainer (show the flow). At /card; also at / when
    //    no page Worker is bound (local runs, tests, forks).
    if (url.pathname === "/card" || (url.pathname === "/" && !env?.PAGE)) {
      return new Response(landing(`https://${url.host}`), {
        headers: { "content-type": "text/html; charset=utf-8", ...cors },
      });
    }

    // 5. context.faf.one is shared with the repo-to-context page (Worker
    //    context, service binding PAGE). Every path the card does not
    //    own goes there; the card's own paths above never do.
    if (env?.PAGE && !isCardPath(url.pathname)) {
      return env.PAGE.fetch(request);
    }

    return json({ error: "not found" }, { status: 404 });
  },
};

/** Paths the card owns, answered here or 404 here, never handed to the page. */
function isCardPath(pathname) {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/project.faf" ||
    pathname === "/validate" ||
    pathname === "/card" ||
    pathname === "/card/version"
  );
}

function landing(base) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FAF Server Card — reference</title>
<style>
  body{font:16px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;max-width:760px;
       margin:6vh auto;padding:0 5vw;color:#0b0b0b;background:#fafafa}
  h1{font-size:1.4rem} code,pre{background:#eef2f2;border-radius:6px}
  pre{padding:1rem;overflow:auto} a{color:#0a7d7d}
  .r{color:#666;font-size:.85rem}
  textarea,input{width:100%;font:13px/1.5 ui-monospace,Menlo,monospace;padding:.5rem;margin:.3rem 0;border:1px solid #cdd;border-radius:6px;box-sizing:border-box}
  button{font:inherit;padding:.5rem 1rem;border:0;border-radius:6px;background:#0a7d7d;color:#fff;cursor:pointer}
</style></head><body>
<h1>FAF Server Card — reference artifact</h1>
<p><strong>Persistent project context for MCP servers.</strong></p>
<p>An MCP <a href="https://github.com/modelcontextprotocol/experimental-ext-server-card">Catalog + Server Card</a>
that carries <strong>FAF context</strong> in the reverse-DNS <code>_meta</code> slot — and a live
minimal MCP endpoint that says the same thing. Discovery and protocol agree (#23).</p>
<p>The card validates against MCP's own published schema (JSON Schema 2020-12). Conformance is proven, not asserted.</p>
<h2>Receipts</h2>
<pre># Catalog (discovery entrypoint)
curl ${base}/.well-known/ai-catalog.json

# Server Card — reserved default location (#22), application/mcp-server-card+json
curl -H 'accept: application/mcp-server-card+json' ${base}/mcp/server-card

# The FAF context the card points to (_meta.faf, self-hosted)
curl ${base}/.well-known/project.faf

# Live MCP endpoint — same FAF context in _meta (#23)
curl -s ${base}/mcp -H 'content-type: application/json' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}'</pre>
<h2>Validate a Server Card</h2>
<p>Paste a card, or give its URL — checked against MCP's published <code>server-card.schema.json</code>.</p>
<textarea id="c" rows="5" placeholder='{"$schema":"https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json","name":"ns/name","version":"1.0.0","description":"..."}'></textarea>
<input id="u" placeholder="…or a URL, e.g. https://context.faf.one/mcp/server-card">
<button onclick="v()">Validate</button> <a href="#" id="own" onclick="own();return false">or check this site's own card</a>
<pre id="o"></pre>
<script>
async function v(){var o=document.getElementById('o');o.textContent='checking…';
var u=document.getElementById('u').value.trim(),c=document.getElementById('c').value.trim();
if(!u&&!c){o.textContent='Paste a Server Card, or give its URL.';return;}
try{var r=u?await fetch('/validate?url='+encodeURIComponent(u)):await fetch('/validate',{method:'POST',headers:{'content-type':'application/json'},body:c});
o.textContent=JSON.stringify(await r.json(),null,2);}catch(e){o.textContent='error: '+e}}
function own(){document.getElementById('c').value='';document.getElementById('u').value='/mcp/server-card';v();}
</script>
<p class="r">Source: <a href="https://github.com/Wolfe-Jam/faf-server-card-ref">github.com/Wolfe-Jam/faf-server-card-ref</a> · MIT · also: <code>curl -s context.faf.one/validate?url=&lt;your-card&gt;</code></p>
</body></html>`;
}
