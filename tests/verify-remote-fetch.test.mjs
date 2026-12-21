import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fetchBytes } from "../src/verify-remote.mjs";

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
    const fetchImpl = async () => new Response(stream, { status: 200 });
    await assert.rejects(
      fetchBytes("https://issuer.example/huge.json", { fetchImpl, maxBytes: 1024 }),
      /exceeds byte cap \(> 1024 bytes\)/,
    );
  });

  it("refuses oversized Content-Length without opening the body", async () => {
    let bodyOpened = false;
    const fetchImpl = async () => ({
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
    const fetchImpl = async (url) => {
      seen.push(String(url));
      return redirectResponse("http://issuer.example/keys.json");
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /refusing redirect downgrade from https to http: for https:\/\/issuer\.example\/keys\.json/,
    );
    assert.deepEqual(seen, ["https://issuer.example/keys.json"]);
  });

  it("refuses a downgrade mid-chain even when the start URL was http", async () => {
    // http -> https is an allowed upgrade, but the next hop back to http must
    // be refused: the check compares each hop with its own current URL, not
    // the start URL.
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      if (seen.length === 1) return redirectResponse("https://mirror.example/keys.json", 301);
      return redirectResponse("http://mirror.example/keys.json");
    };
    await assert.rejects(
      fetchBytes("http://issuer.example/keys.json", { fetchImpl }),
      /refusing redirect downgrade from https to http: for https:\/\/mirror\.example\/keys\.json/,
    );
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
      const fetchImpl = async (url) => {
        seen.push(String(url));
        return redirectResponse(target);
      };
      await assert.rejects(
        fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
        /refusing redirect from https:\/\/issuer\.example\/keys\.json to unsupported scheme/,
      );
      assert.deepEqual(
        seen,
        ["https://issuer.example/keys.json"],
        `target ${target} must not be requested`,
      );
    }
  });

  it("refuses unparseable Location values", async () => {
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      return redirectResponse("http://[broken");
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /invalid redirect Location "http:\/\/\[broken" from https:\/\/issuer\.example\/keys\.json/,
    );
    assert.deepEqual(seen, ["https://issuer.example/keys.json"]);
  });

  it("stops after five redirects with a loop-safe hop limit", async () => {
    const seen = [];
    const fetchImpl = async (url) => {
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
    // Start URL plus five redirect targets, then stop.
    assert.equal(seen.length, 6);
  });

  it("stops a cross-host ping-pong redirect loop at the hop limit", async () => {
    const seen = [];
    const fetchImpl = async (url) => {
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
    assert.equal(seen.length, 6);
  });

  it("refuses a redirect status without a Location header", async () => {
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      return redirectResponse(null);
    };
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl }),
      /HTTP 302 redirect without Location fetching https:\/\/issuer\.example\/keys\.json/,
    );
    assert.deepEqual(seen, ["https://issuer.example/keys.json"]);
  });
});