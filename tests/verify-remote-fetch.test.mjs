import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fetchBytes } from "../src/verify-remote.mjs";

// Regression tests for audit finding 5: remote verify must bound response
// sizes and must not follow redirects that change host or downgrade scheme.

describe("fetchBytes size cap and redirect policy", () => {
  const redirectingTo = (target) => async (url) => {
    seen.push(String(url));
    return new Response("", { status: 302, headers: { location: target } });
  };
  const seen = [];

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
      /exceed/i,
    );
  });

  it("aborts on an oversized Content-Length without buffering the body", async () => {
    let bodyRead = false;
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === "content-length" ? "999999999" : null) },
      body: null,
      async arrayBuffer() {
        bodyRead = true;
        return new ArrayBuffer(8);
      },
    });
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", { fetchImpl, maxBytes: 4096 }),
      /exceed/i,
    );
    assert.equal(bodyRead, false, "must not read the body when Content-Length is oversized");
  });

  it("returns bodies within the cap unchanged", async () => {
    const fetchImpl = async () => new Response("hello", { status: 200 });
    const buf = await fetchBytes("https://issuer.example/small.json", { fetchImpl });
    assert.equal(buf.toString("utf8"), "hello");
  });

  it("refuses redirects to another host or a downgraded scheme", async () => {
    // Link-local metadata host: cross-host redirect must be refused.
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", {
        fetchImpl: redirectingTo("http://169.254.169.254/latest/meta-data"),
      }),
      /redirect/i,
    );
    // Same scheme but a different host: also refused by default.
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", {
        fetchImpl: redirectingTo("https://other.example/keys.json"),
      }),
      /redirect/i,
    );
    // The redirect target must never be requested.
    assert.deepEqual(seen, ["https://issuer.example/keys.json", "https://issuer.example/keys.json"]);
  });

  it("follows same-host redirects and honors opt-in for external ones", async () => {
    let calls = 0;
    const fetchImpl = async (url) => {
      calls++;
      if (calls === 1) {
        return new Response("", { status: 302, headers: { location: "/keys-v2.json" } });
      }
      return new Response("rotated", { status: 200 });
    };
    const buf = await fetchBytes("https://issuer.example/keys.json", { fetchImpl });
    assert.equal(buf.toString("utf8"), "rotated");
    assert.equal(calls, 2);

    // Opt-in allows following to another host.
    calls = 0;
    const external = async (url) => {
      calls++;
      if (calls === 1) {
        return new Response("", { status: 301, headers: { location: "https://cdn.example/keys.json" } });
      }
      return new Response("from-cdn", { status: 200 });
    };
    const opted = await fetchBytes("https://issuer.example/keys.json", {
      fetchImpl: external,
      allowExternalRedirects: true,
    });
    assert.equal(opted.toString("utf8"), "from-cdn");

    // Even with opt-in, https -> http downgrade stays refused.
    await assert.rejects(
      fetchBytes("https://issuer.example/keys.json", {
        fetchImpl: redirectingTo("http://issuer.example/keys.json"),
        allowExternalRedirects: true,
      }),
      /downgrade|http/i,
    );
  });
});