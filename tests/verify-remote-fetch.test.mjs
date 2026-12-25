import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { COLOPHON_TYPE } from "../src/colophon-claim.mjs";
import { sha256Hex } from "../src/crypto.mjs";
import { checkTrustPath, fetchBytes, loadRemoteVerifyInputs } from "../src/verify-remote.mjs";

// Regression tests for audit finding 5: remote verify must bound response
// sizes and follow redirects manually. Cross-host https redirects stay
// allowed (as native fetch would), but each hop is checked: at most five
// redirects are followed, an https->http downgrade is refused against the
// current hop (not the start URL), targets outside http(s) are refused, and
// redirect loops stop at the hop limit. Every expectation below matches the
// specific error text so weakening any single check fails the suite.

describe("fetchBytes size cap", () => {
  it("refuses bodies larger than the byte cap while streaming", async () => {
    const chunk = new Uint8Array(512).fill(0x61);
    const stream = new ReadableStream({
      start(controller) {
        // Ten chunks of 512 bytes; cap is 1 KiB so this must abort mid-stream.
        for (let i = 0; i < 10; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    let signal;
    const fetchImpl = async (_url, init) => {
      signal = init.signal;
      return new Response(stream, { status: 200 });
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/huge.json", { fetchImpl, maxBytes: 1024 }),
      /exceeds byte cap \(> 1024 bytes\)/,
    );
    assert.equal(signal.aborted, true, "overflow must abort the transfer");
  });

  it("refuses oversized Content-Length without opening the body", async () => {
    let bodyOpened = false;
    let signal;
    const fetchImpl = async (_url, init) => ((signal = init.signal), {
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === "content-length" ? "999999999" : null) },
      body: {
        getReader() {
          bodyOpened = true;
          return new ReadableStream({ start: (c) => c.close() }).getReader();
        },
      },
    });
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl, maxBytes: 4096 }),
      /exceeds byte cap \(999999999 > 4096 bytes\)/,
    );
    assert.equal(bodyOpened, false, "must refuse on Content-Length without reading the body");
    assert.equal(signal.aborted, true, "refusal must discard the unread body");
  });

  it("caps responses at 16 MiB when no maxBytes is given", async () => {
    const declared = 16 * 1024 * 1024 + 1;
    const fetchImpl = async () =>
      new Response("x", { headers: { "content-length": String(declared) } });
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /exceeds byte cap \(16777217 > 16777216 bytes\)/,
    );
  });

  it("aborts the request on a non-2xx status", async () => {
    let signal;
    const fetchImpl = async (_url, init) => {
      signal = init.signal;
      return new Response("nope", { status: 404 });
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/missing.json", { fetchImpl }),
      /HTTP 404 fetching/,
    );
    assert.equal(signal.aborted, true);
  });

  it("returns bodies within the cap unchanged", async () => {
    const fetchImpl = async () => new Response("hello", { status: 200 });
    const buf = await fetchBytes("https://issuer.example/small.json", { fetchImpl });
    assert.equal(buf.toString("utf8"), "hello");
  });

  it("returns an empty buffer for a bodyless success (e.g. 204)", async () => {
    const fetchImpl = async () => new Response(null, { status: 204 });
    const buf = await fetchBytes("https://issuer.example/no-content", { fetchImpl });
    assert.equal(buf.length, 0);
  });
});

describe("fetchBytes redirect policy", () => {
  const redirectResponse = (target, status = 302) =>
    target === null
      ? new Response("", { status })
      : new Response("", { status, headers: { location: target } });

  it("follows cross-host https redirects on any host with manual handling", async () => {
    const seen = [];
    const inits = [];
    const fetchImpl = async (url, init) => {
      seen.push(String(url));
      inits.push(init);
      if (seen.length === 1) {
        return redirectResponse("https://cdn.example/keys.json", 301);
      }
      return new Response("from-cdn", { status: 200 });
    };
    const buf = await fetchBytes("https://issuer.example/keys.json", { fetchImpl });
    assert.equal(buf.toString("utf8"), "from-cdn");
    assert.deepEqual(seen, [
      "https://issuer.example/keys.json",
      "https://cdn.example/keys.json",
    ]);
    // Each hop must be requested with redirect: "manual" so fetchBytes itself
    // decides what to follow; switching to "follow" would hand control back
    // to the runtime and slip past every per-hop check here.
    assert.ok(inits.length >= 2);
    assert.ok(inits.every((init) => init.redirect === "manual"));
  });

  it("follows 303, 307 and 308 redirects", async () => {
    for (const status of [303, 307, 308]) {
      const fetchImpl = async (url) =>
        String(url).endsWith("/new.json")
          ? new Response(`via-${status}`)
          : redirectResponse("/new.json", status);
      const buf = await fetchBytes("https://issuer.example/old.json", { fetchImpl });
      assert.equal(buf.toString("utf8"), `via-${status}`);
    }
  });

  it("follows relative Location values on the same host", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      if (calls === 1) return redirectResponse("/keys-v2.json");
      return new Response("rotated", { status: 200 });
    };
    const buf = await fetchBytes("https://issuer.example/keys.json", { fetchImpl });
    assert.equal(buf.toString("utf8"), "rotated");
    assert.equal(calls, 2);
  });

  it("refuses an https-to-http downgrade and never requests the target", async () => {
    const seen = [];
    let signal;
    const fetchImpl = async (url, init) => {
      signal = init.signal;
      seen.push(String(url));
      return redirectResponse("http://issuer.example/keys.json");
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /refusing redirect downgrade from https to http: for https:\/\/issuer\.example\/keys\.json/,
    );
    assert.equal(signal.aborted, true, "refusal must release the request");
    assert.deepEqual(seen, ["https://issuer.example/keys.json"]);
  });

  it("refuses a downgrade mid-chain even when the start URL was http", async () => {
    // http -> https is an allowed upgrade, but the next hop back to http must
    // be refused: the check compares each hop with its own current URL, not
    // the start URL.
    const seen = [];
    let signal;
    const fetchImpl = async (url, init) => {
      signal = init.signal;
      seen.push(String(url));
      if (seen.length === 1) return redirectResponse("https://mirror.example/keys.json", 301);
      return redirectResponse("http://mirror.example/keys.json");
    };
    await assert.rejects(
      fetchBytes("http://issuer.example/keys.json", { fetchImpl }),
      /refusing redirect downgrade from https to http: for https:\/\/mirror\.example\/keys\.json/,
    );
    assert.equal(signal.aborted, true, "refusal must release the request");
    assert.deepEqual(seen, [
      "http://issuer.example/keys.json",
      "https://mirror.example/keys.json",
    ]);
  });

  it("refuses redirect targets outside http(s) and never requests them", async () => {
    for (const target of [
      "file:///etc/passwd",
      "data:text/plain,leak",
      "ftp://mirror.example/keys.json",
    ]) {
      const seen = [];
      let signal;
      const fetchImpl = async (url, init) => {
        signal = init.signal;
        seen.push(String(url));
        return redirectResponse(target);
      };
      await assert.rejects(
        fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
        /refusing redirect from https:\/\/issuer\.example\/keys\.json to unsupported scheme/,
      );
      assert.equal(signal.aborted, true, "refusal must release the request");
      assert.deepEqual(
        seen,
        ["https://issuer.example/keys.json"],
        `target ${target} must not be requested`,
      );
    }
  });

  it("refuses unparseable Location values", async () => {
    const seen = [];
    let signal;
    const fetchImpl = async (url, init) => {
      signal = init.signal;
      seen.push(String(url));
      return redirectResponse("http://[broken");
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /invalid redirect Location "http:\/\/\[broken" from https:\/\/issuer\.example\/keys\.json/,
    );
    assert.equal(signal.aborted, true, "refusal must release the request");
    assert.deepEqual(seen, ["https://issuer.example/keys.json"]);
  });

  it("follows exactly five redirects", async () => {
    let calls = 0;
    let signal;
    const fetchImpl = async (_url, init) => {
      signal = init.signal;
      calls++;
      return calls <= 5
        ? redirectResponse(`https://hop-${calls}.example/keys.json`)
        : new Response("fifth-hop");
    };
    const buf = await fetchBytes("https://issuer.example/keys.json", { fetchImpl });
    assert.equal(buf.toString("utf8"), "fifth-hop");
    assert.equal(calls, 6);
    assert.equal(signal.aborted, false, "success must not abort");
  });

  it("stops after five redirects with a loop-safe hop limit", async () => {
    const seen = [];
    let signal;
    const fetchImpl = async (url, init) => {
      signal = init.signal;
      // Sanity cap: if the hop limit is removed this mock would spin forever
      // on microtasks and starve the test timeout; fail loudly instead.
      if (seen.length > 20) {
        throw new Error("mock fetched more than 20 URLs; hop limit appears removed");
      }
      seen.push(String(url));
      // Always redirect onward: without the hop cap this never terminates.
      return redirectResponse(`https://hop-${seen.length}.example/keys.json`);
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /too many redirects fetching https:\/\/issuer\.example\/keys\.json/,
    );
    assert.equal(signal.aborted, true, "refusal must release the request");
    // Start URL plus five redirect targets, then stop.
    assert.equal(seen.length, 6);
  });

  it("stops a cross-host ping-pong redirect loop at the hop limit", async () => {
    const seen = [];
    let signal;
    const fetchImpl = async (url, init) => {
      signal = init.signal;
      // Sanity cap: same guard as above so a removed hop limit fails fast.
      if (seen.length > 20) {
        throw new Error("mock fetched more than 20 URLs; hop limit appears removed");
      }
      seen.push(String(url));
      const next =
        seen.length % 2 === 1
          ? "https://ping.example/a.json"
          : "https://pong.example/b.json";
      return redirectResponse(next);
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /too many redirects fetching https:\/\/issuer\.example\/keys\.json/,
    );
    assert.equal(signal.aborted, true, "refusal must release the request");
    assert.equal(seen.length, 6);
  });

  it("refuses a redirect status without a Location header", async () => {
    const seen = [];
    let signal;
    let cancelled = false;
    const fetchImpl = async (url, init) => {
      signal = init.signal;
      seen.push(String(url));
      const body = new ReadableStream({ cancel: () => void (cancelled = true) });
      return new Response(body, { status: 302 });
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /HTTP 302 redirect without Location fetching https:\/\/issuer\.example\/keys\.json/,
    );
    assert.equal(signal.aborted, true, "refusal must release the request");
    assert.equal(cancelled, true, "refusal must cancel the redirect body");
    assert.deepEqual(seen, ["https://issuer.example/keys.json"]);
  });
});
// The callers must go through the bounded fetch too. Each oversized response
// below is otherwise valid, so an unbounded fetch at that call site would
// accept it.
describe("remote verify callers use the bounded fetch", () => {
  const base = "https://issuer.example";
  const keyUrl = `${base}/keys.json`;
  const attestation = JSON.stringify({
    payload: {
      innsigle: "1",
      type: COLOPHON_TYPE,
      issuer: { key_id: "k1", key_url: keyUrl },
      subjects: [{ digest: { alg: "sha256", value: sha256Hex(Buffer.from("<p>hi</p>")) } }],
      colophon: { composition: "mixed" },
    },
    signatures: [{}],
  });
  const bodies = {
    [`${base}/page.html`]: "<p>hi</p>",
    [`${base}/att.json`]: attestation,
    [keyUrl]: '{"keys":[]}',
  };
  const explicit = {
    contentArg: `${base}/page.html`,
    attArg: `${base}/att.json`,
    keysArg: keyUrl,
  };

  // Serves `bodies`; the `bad` URL is either oversized or downgrades to http.
  const server = (bad, mode, seen = []) => async (url) => {
    seen.push(String(url));
    if (url === bad && mode === "downgrade") {
      return new Response("", {
        status: 302,
        headers: { location: "http://issuer.example/plain" },
      });
    }
    const headers = url === bad ? { "content-length": "999999999" } : {};
    return url in bodies
      ? new Response(bodies[url], { headers })
      : new Response("", { status: 404 });
  };

  for (const [name, args, bad] of [
    ["content", explicit, explicit.contentArg],
    ["--attestation", explicit, explicit.attArg],
    ["--keys", explicit, keyUrl],
    ["issuer.key_url", { ...explicit, keysArg: undefined }, keyUrl],
  ]) {
    it(`refuses an oversized or downgrading ${name} response`, async () => {
      for (const [mode, error] of [
        ["oversized", /exceeds byte cap/],
        ["downgrade", /refusing redirect downgrade/],
      ]) {
        await assert.rejects(
          loadRemoteVerifyInputs({ ...args, fetchImpl: server(bad, mode) }),
          error,
        );
      }
    });
  }

  it("skips an oversized discovered attestation", async () => {
    const candidate = `${base}/.well-known/innsigle/claims/page.attestation.json`;
    bodies[candidate] = attestation;
    try {
      await assert.rejects(
        loadRemoteVerifyInputs({
          contentArg: `${base}/page.html`,
          fetchImpl: server(candidate, "oversized"),
        }),
        /could not discover attestation/,
      );
    } finally {
      delete bodies[candidate];
    }
  });

  it("does not parse oversized remote endorsements or endorser keys", async () => {
    for (const bad of [`${base}/att.json`, keyUrl]) {
      const seen = [];
      let parsed = false;
      const serve = server(bad, "oversized", seen);
      const fetchImpl = async (url) => {
        const res = await serve(url);
        if (url === bad) {
          const getReader = res.body.getReader.bind(res.body);
          res.body.getReader = () => ((parsed = true), getReader());
          res.json = res.text = res.arrayBuffer = async () => {
            parsed = true;
            return JSON.parse(bodies[url]);
          };
        }
        return res;
      };
      await checkTrustPath({
        targetKeyId: "k2",
        pins: ["k1"],
        keysDocs: [{ keys: [], endorsements: [{ attestation_url: `${base}/att.json` }] }],
        allowRemote: true,
        fetchImpl,
      });
      assert.ok(seen.includes(bad), `${bad} must be requested`);
      assert.equal(parsed, false, `${bad} body must not be read`);
    }
  });
});

describe("attestation discovery", () => {
  const base = "https://issuer.example";
  const pageUrl = `${base}/docs/page.html`;
  const claims = `${base}/docs/.well-known/innsigle/claims`;
  const first = `${claims}/page.attestation.json`;
  const second = `${claims}/docs-page-html.attestation.json`;
  const plain = "<p>hi</p>";
  const claimFor = (name, bytes) => ({
    payload: {
      innsigle: "1",
      type: COLOPHON_TYPE,
      issuer: { name, key_url: `${base}/keys.json` },
      subjects: [{ digest: { alg: "sha256", value: sha256Hex(Buffer.from(bytes)) } }],
      colophon: { composition: "mixed" },
    },
    signatures: [{}],
  });
  const malformed = (name, bytes) => {
    const att = claimFor(name, bytes);
    att.payload.issuer.key_url = "/keys.json";
    return att;
  };
  const embedded = `${plain}<script type="application/innsigle+json">${JSON.stringify(claimFor("embedded", "source markdown"))}</script>`;

  for (const [name, page, candidates, issuer, embeddedSourceSeal] of [
    [
      "skips a candidate with empty signatures",
      plain,
      { [first]: { ...claimFor("first", plain), signatures: [] }, [second]: claimFor("second", plain) },
      "second",
      false,
    ],
    [
      "skips a candidate for other bytes when a later one matches",
      plain,
      { [first]: claimFor("first", "other"), [second]: claimFor("second", plain) },
      "second",
      false,
    ],
    [
      "skips a malformed claim for these bytes when a later one is well formed",
      plain,
      { [first]: malformed("first", plain), [second]: claimFor("second", plain) },
      "second",
      false,
    ],
    [
      "keeps the first malformed claim when none is well formed",
      embedded,
      { [first]: malformed("first", embedded), [second]: malformed("second", embedded) },
      "first",
      false,
    ],
    [
      "keeps the first mismatching candidate over an embedded seal",
      embedded,
      { [first]: claimFor("first", "other"), [second]: claimFor("second", "another") },
      "first",
      false,
    ],
    [
      "uses the embedded seal when the only candidate has empty signatures",
      embedded,
      { [first]: { ...claimFor("first", embedded), signatures: [] } },
      "embedded",
      true,
    ],
  ]) {
    it(name, async () => {
      const bodies = { [pageUrl]: page, [`${base}/keys.json`]: '{"keys":[]}' };
      for (const [url, att] of Object.entries(candidates)) bodies[url] = JSON.stringify(att);
      const loaded = await loadRemoteVerifyInputs({
        contentArg: pageUrl,
        fetchImpl: async (url) =>
          url in bodies ? new Response(bodies[url]) : new Response("", { status: 404 }),
      });
      assert.equal(loaded.attestation.payload.issuer.name, issuer);
      assert.equal(loaded.embeddedSourceSeal, embeddedSourceSeal);
    });
  }

  it("CLI reports a malformed discovered claim as a schema failure", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/page.html") res.end(plain);
      else if (req.url.endsWith("/page.attestation.json")) res.end(JSON.stringify(malformed("first", plain)));
      else res.writeHead(404).end();
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
      const child = spawn(process.execPath, [cli, "verify", `http://127.0.0.1:${server.address().port}/page.html`]);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const [code] = await once(child, "close");
      assert.equal(code, 5, stderr);
      assert.match(stderr, /^INVALID: schema: issuer\.key_url/);
      assert.equal(stdout, "");
    } finally {
      server.close();
    }
  });
});
