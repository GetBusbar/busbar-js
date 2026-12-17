import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

export function registerRequestTests(sdk, { createClient, createConfig }) {
  test("path parameters reject empty and whole dot segments before fetch", async () => {
    const paths = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async request => {
        paths.push(new URL(request.url).pathname);
        return new Response(null, { status: 204 });
      },
    }));
    for (const id of ["", ".", "..", ["."], []]) {
      await assert.rejects(sdk.getApiV1AdminKeysById({ client, path: { id } }),
        { name: "RangeError", message: /empty or a dot segment/ });
    }
    for (const id of [{}, { "../hooks/victim#": "x" }, null, undefined, [{}]]) {
      await assert.rejects(sdk.getApiV1AdminKeysById({ client, path: { id } }),
        { name: "TypeError", message: /scalar value/ });
    }
    assert.deepEqual(paths, []);
    await sdk.getApiV1AdminKeysById({ client, path: { id: "%2e" }, throwOnError: true });
    assert.deepEqual(paths, ["/api/v1/admin/keys/%252e"]);
  });

  test("header preparation failures reject the SDK promise before fetch", async () => {
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => assert.fail("invalid header reached fetch"),
    }));
    await assert.rejects(
      sdk.getApiV1AdminInfo({ client, headers: { "X-Test": "first\nsecond" } }),
      (error) => {
        assert(error instanceof TypeError);
        assert.doesNotMatch(error.message, /Invalid URL/i);
        return true;
      },
    );
  });

  test("exact responses reject unsupported parseAs modes before fetch", async () => {
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => assert.fail("unsupported parseAs reached fetch"),
    }));
    for (const parseAs of ["stream", "arrayBuffer", "blob", "formData"]) {
      await assert.rejects(sdk.getApiV1AdminInfo({ client, parseAs }), { name: "TypeError", message: /parseAs/ });
    }
    client.setConfig({ parseAs: "stream" });
    await assert.rejects(sdk.getApiV1AdminInfo({ client }), { name: "TypeError", message: /parseAs/ });
  });

  test("default usage requests preserve Count decimals before JSON parsing, including custom clients", async () => {
    const { getApiV1AdminUsage } = sdk;
    for (const quantity of ["0.1", "27.5", "9007199254740993", "9223372036854.775807", "170141183460469231731687303715884.105727"]) {
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => new Response(`{"total":{"classes":{"duration":{"count":${quantity},"cost":27},"output":{"count":0,"cost":0}},"requests":1,"spend_micros":27},"by_member":[{"member":"model","provider":"provider","attributes":{},"requests":1,"spend_micros":27,"classes":{"duration":{"count":${quantity},"cost":27}}}],"by_key":[],"rate_card_version":"0000000000000000000000000000000000000001"}`, { headers: { "content-type": "application/json" } }),
      }));
      for (const options of [{}, { parseAs: "json" }]) {
        const result = await getApiV1AdminUsage({ client, ...options, throwOnError: true });
        assert.equal(result.data.total.classes.duration.count, quantity);
        assert.equal(result.data.total.classes.output.count, "0");
        assert.equal(result.data.by_member[0].classes.duration.cost, "27");
        assert.equal(result.data.by_member[0].classes.duration.count, quantity);
        assert.equal(result.data.total.requests, "1");
        assert.equal(result.data.total.spend_micros, "27");
        assert.equal(result.data.rate_card_version, "0000000000000000000000000000000000000001");
      }
    }
  });

  test("Count responses preserve configured validation and per-call transformation hooks", async () => {
    const seen = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response('{"total":{"classes":{"duration":{"count":9007199254740993}}}}', { headers: { "content-type": "application/json" } }),
      responseValidator: async data => { seen.push(["validate", data.total.classes.duration.count]); },
      responseTransformer: async () => { throw new Error("per-call transformer must override client config"); },
    }));
    const result = await sdk.getApiV1AdminUsage({ client, responseTransformer: async data => {
      seen.push(["transform", data.total.classes.duration.count]);
      return { ...data, transformed: true };
    } });
    assert.deepEqual(seen, [["validate", "9007199254740993"], ["transform", "9007199254740993"]]);
    assert.equal(result.data.transformed, true);
    client.setConfig({ responseValidator: async () => { throw new Error("validation refused"); } });
    await assert.rejects(sdk.getApiV1AdminUsage({ client }), /validation refused/);
  });

  test("usage Count errors reject inexact values and retain HTTP error envelopes", async () => {
    const { getApiV1AdminUsage } = sdk;
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response('{"total":{"classes":{"duration":{"count":0.0000001}}}}', { headers: { "content-type": "application/json" } }),
    }));
    await assert.rejects(getApiV1AdminUsage({ client }), /six decimal places/);
    for (const status of [400, 401, 403, 503]) {
      const error = { error: { code: status === 503 ? "unavailable" : "invalid_request", message: "refused" } };
      client.setConfig({ fetch: async () => Response.json(error, { status }) });
      const result = await getApiV1AdminUsage({ client });
      assert.equal(result.response.status, status);
      assert.deepEqual(result.error, error);
    }
  });

  test("key and group usage preserve Count and integer tokens while ratios remain numeric", async () => {
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async request => new Response(request.url.includes("/groups/")
        ? '{"group":"group","enabled":true,"as_of":1,"buckets":[{"window":"total","units":[{"unit":"tokens","count":9007199254740993.125}],"requests":1,"spend_cents":2,"unit_caps":[{"unit":"tokens","cap":42}]}]}'
        : '{"id":"key","budget_period":"total","window_start":0,"as_of":1,"group":null,"units":[{"unit":"tokens","count":27.5}],"requests":1,"spend_cents":2,"rate_headroom":0.25}',
      { headers: { "content-type": "application/json" } }),
    }));
    const key = await sdk.getApiV1AdminKeysByIdUsage({ client, path: { id: "key" }, throwOnError: true });
    assert.equal(key.data.units[0].count, "27.5");
    assert.equal(key.data.rate_headroom, 0.25);
    const group = await sdk.getApiV1AdminGroupsByNameUsage({ client, path: { name: "group" }, throwOnError: true });
    assert.equal(group.data.buckets[0].units[0].count, "9007199254740993.125");
    assert.equal(group.data.buckets[0].unit_caps[0].cap, "42");
  });

  test("SDK sends the configured credential and parses the response", async () => {
    const { getApiV1AdminInfo } = sdk;
    const expected = { version: "test", config_generation: 2 };
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      headers: { "Authorization": "Bearer test-token" },
      fetch: async (request) => {
        assert.equal(request.url, "https://admin.example/api/v1/admin/info");
        assert.equal(request.headers.get("Authorization"), "Bearer test-token");
        return Response.json(expected);
      },
    }));
    const { data } = await getApiV1AdminInfo({ client, throwOnError: true });
    assert.deepEqual(data, { ...expected, config_generation: "2" });
  });

  test("mint and hook updates serialize JSON bodies with path and concurrency headers", async () => {
    const { postApiV1AdminKeys, patchApiV1AdminHooksByNameSettings } = sdk;
    const requests = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async (request) => {
        requests.push({
          method: request.method,
          url: request.url,
          contentType: request.headers.get("content-type"),
          ifMatch: request.headers.get("if-match"),
          body: await request.json(),
        });
        return Response.json({ token: "minted-token", expires_at: 123, group: null });
      },
    }));
    const minted = await postApiV1AdminKeys({ client, body: { name: "example", group: null }, throwOnError: true });
    assert.equal(minted.data.token, "minted-token");
    assert.equal(minted.data.group, null);
    await patchApiV1AdminHooksByNameSettings({
      client,
      path: { name: "example hook" },
      headers: { "If-Match": '"v1"' },
      body: { settings: { enabled: true } },
      throwOnError: true,
    });
    assert.deepEqual(requests, [
      {
        method: "POST",
        url: "https://admin.example/api/v1/admin/keys",
        contentType: "application/json",
        ifMatch: null,
        body: { name: "example", group: null },
      },
      {
        method: "PATCH",
        url: "https://admin.example/api/v1/admin/hooks/example%20hook/settings",
        contentType: "application/json",
        ifMatch: '"v1"',
        body: { settings: { enabled: true } },
      },
    ]);
  });

  test("mutation errors preserve the server error envelope", async () => {
    const { postApiV1AdminKeys } = sdk;
    const error = { error: { code: "invalid_request", message: "invalid name" } };
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => Response.json(error, { status: 400 }),
    }));
    const result = await postApiV1AdminKeys({ client, body: { name: "" } });
    assert.equal(result.data, undefined);
    assert.deepEqual(result.error, error);
    await assert.rejects(
      postApiV1AdminKeys({ client, body: { name: "" }, throwOnError: true }),
      (actual) => { assert.deepEqual(actual, error); return true; },
    );
  });

  test("per-call header forms preserve credentials, idempotency and caller content type", async () => {
    const { postApiV1AdminKeys, getApiV1AdminInfo } = sdk;
    const entries = [
      ["Authorization", "Bearer per-call-token"],
      ["Idempotency-Key", "retry-key"],
      ["Content-Type", "application/json; charset=utf-8"],
      ["__proto__", "required-value"],
    ];
    for (const headers of [new Headers(entries), entries, Object.fromEntries(entries)]) {
      const seen = [];
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async (request) => {
          seen.push({
            proto: request.headers.get("__proto__"),
            token: request.headers.get("Authorization"),
            idempotency: request.headers.get("idempotency-key"),
            contentType: request.headers.get("content-type"),
          });
          return Response.json({});
        },
      }));
      await postApiV1AdminKeys({ client, body: { name: "example" }, headers });
      await getApiV1AdminInfo({ client, headers });
      assert.deepEqual(seen, [
        { proto: "required-value", token: "Bearer per-call-token", idempotency: "retry-key", contentType: "application/json; charset=utf-8" },
        { proto: "required-value", token: "Bearer per-call-token", idempotency: "retry-key", contentType: null },
      ]);
    }
  });

  test("cross-realm Headers override the client's default bearer credential", async () => {
    // VM contexts lack Fetch globals. Model a foreign realm's Headers whose
    // own methods accept its instances while failing this realm's instanceof.
    const headers = runInNewContext(`
      class Headers {
        #inner;
        constructor(init) { this.#inner = new NativeHeaders(init); }
        forEach(fn, thisArg) { return this.#inner.forEach(fn, thisArg); }
        get(name) { return this.#inner.get(name); }
        has(name) { return this.#inner.has(name); }
        entries() { return this.#inner.entries(); }
        [Symbol.iterator]() { return this.#inner[Symbol.iterator](); }
        get [Symbol.toStringTag]() { return "Headers"; }
      }
      new Headers([["Authorization", "Bearer cross-realm-token"], ["Idempotency-Key", "cross-realm-idem"]]);
    `, { NativeHeaders: Headers });
    assert.equal(headers instanceof Headers, false);
    assert.equal(Object.prototype.toString.call(headers), "[object Headers]");

    const seen = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      headers: { Authorization: "Bearer default-token" },
      fetch: async request => {
        seen.push({
          authorization: request.headers.get("authorization"),
          idempotency: request.headers.get("Idempotency-Key"),
          body: request.method === "POST" ? await request.json() : undefined,
        });
        return Response.json({});
      },
    }));
    await sdk.getApiV1AdminInfo({ client, throwOnError: true });
    await sdk.getApiV1AdminInfo({ client, headers, throwOnError: true });
    const body = { effective_from: "0", effective_until: "1", reason: "correction",
      rates: [{ lane: "model", class: "input", micro_per_unit: 0.5 }] };
    const result = await sdk.postApiV1AdminLedgerAmendRateHistory({ client, headers, body, throwOnError: true });
    assert.equal(result.response.ok, true);
    assert.deepEqual(seen, [
      { authorization: "Bearer default-token", idempotency: null, body: undefined },
      { authorization: "Bearer cross-realm-token", idempotency: "cross-realm-idem", body: undefined },
      { authorization: "Bearer cross-realm-token", idempotency: "cross-realm-idem", body: { ...body, effective_from: 0, effective_until: 1 } },
    ]);
  });

  test("object header deletion and multi-value semantics survive normalization", async () => {
    const { postApiV1AdminKeys } = sdk;
    let calls = 0;
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      headers: { "x-remove": "configured" },
      fetch: async (request) => {
        calls++;
        assert.equal(request.headers.get("x-remove"), null);
        assert.equal(request.headers.get("x-trace"), "first, second");
        assert.equal(request.headers.get("content-type"), "application/json");
        return Response.json({});
      },
    }));
    await postApiV1AdminKeys({
      client,
      body: { name: "example" },
      headers: { "x-remove": null, "x-trace": ["first", "second"] },
      throwOnError: true,
    });
    assert.equal(calls, 1);
  });

  test("requests default to redirect error, enforce default timeout behavior, and bound success bodies", async (t) => {
    const seen = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      headers: { Authorization: "Bearer test-token" },
      fetch: async (request) => {
        seen.push({ redirect: request.redirect });
        return Response.json({ version: "1.6.0", config_generation: 1 });
      },
    }));
    await sdk.getApiV1AdminInfo({ client, throwOnError: true });
    await sdk.getApiV1AdminInfo({ client, redirect: "manual", throwOnError: true });
    assert.deepEqual(seen, [
      { redirect: "error" },
      { redirect: "manual" },
    ]);
    assert.equal(sdk.DEFAULT_REQUEST_TIMEOUT_MS, 30_000);
    assert.equal(sdk.MAX_RESPONSE_BYTES, 64 * 1024 * 1024);

    // Verify default timeout attaches and aborts with TimeoutError (for omitted and null signals),
    // while caller signals and stream operations bypass the default timeout.
    const scheduled = [];
    t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => {
      const handle = { fn, delay, args, cleared: false, unref() {} };
      scheduled.push(handle);
      return handle;
    });
    t.mock.method(globalThis, "clearTimeout", (handle) => {
      if (handle && typeof handle === "object") {
        handle.cleared = true;
        handle.fn = () => {};
      }
    });
    const hangingClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async (request) => new Promise((_resolve, reject) => {
        if (request.signal?.aborted) {
          reject(request.signal.reason);
          return;
        }
        request.signal?.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      }),
    }));

    const omittedSignal = sdk.getApiV1AdminInfo({ client: hangingClient, throwOnError: true });
    await Promise.resolve();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, sdk.DEFAULT_REQUEST_TIMEOUT_MS);
    scheduled[0].fn(...scheduled[0].args);
    await assert.rejects(omittedSignal, { name: "TimeoutError" });

    const nullSignal = sdk.getApiV1AdminInfo({ client: hangingClient, signal: null, throwOnError: true });
    await Promise.resolve();
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].delay, sdk.DEFAULT_REQUEST_TIMEOUT_MS);
    scheduled[1].fn(...scheduled[1].args);
    await assert.rejects(nullSignal, { name: "TimeoutError" });

    const caller = new AbortController();
    const callerSignal = sdk.getApiV1AdminInfo({ client: hangingClient, signal: caller.signal, throwOnError: true });
    await Promise.resolve();
    assert.equal(scheduled.length, 2, "caller-supplied signal must suppress default timeout");
    caller.abort(new Error("caller cancelled"));
    await assert.rejects(callerSignal, /caller cancelled/);

    const streamClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response(new ReadableStream({ start(controller) { controller.close(); } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    }));
    await sdk.getApiV1AdminAuditStream({ client: streamClient, throwOnError: true });
    assert.equal(scheduled.length, 2, "stream operations must not attach default timeout");

    // A non-streaming response whose headers arrive but whose body stalls still times out.
    // bodyRead resolves once the SDK starts reading the body (highWaterMark 0 defers pull).
    let bodyRead;
    const stalledStream = (request) => {
      let markRead;
      bodyRead = new Promise(resolve => { markRead = resolve; });
      return new ReadableStream({
        start(controller) {
          if (request.signal?.aborted) {
            controller.error(request.signal.reason);
            return;
          }
          request.signal?.addEventListener("abort", () => controller.error(request.signal.reason), { once: true });
        },
        pull() {
          markRead();
          return new Promise(() => {});
        },
      }, { highWaterMark: 0 });
    };
    const stalledBodyClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async (request) => new Response(stalledStream(request),
        { status: 200, headers: { "content-type": "application/json" } }),
    }));
    const stalledBody = sdk.getApiV1AdminInfo({ client: stalledBodyClient, throwOnError: true });
    await bodyRead;
    assert.equal(scheduled.length, 3);
    assert.equal(scheduled[2].delay, sdk.DEFAULT_REQUEST_TIMEOUT_MS);
    assert.equal(scheduled[2].cleared, false, "timeout must stay armed while reading response body");
    scheduled[2].fn(...scheduled[2].args);
    await assert.rejects(stalledBody, { name: "TimeoutError" });
    assert.equal(scheduled[2].cleared, true);

    // Stalled non-2xx bodies also reject with the unwrapped TimeoutError or caller abort reason.
    const stalledErrorClient = (status) => createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async (request) => new Response(stalledStream(request),
        { status, headers: { "content-type": "application/json" } }),
    }));
    const stalledErrorTimeout = sdk.getApiV1AdminInfo({ client: stalledErrorClient(503) });
    await bodyRead;
    assert.equal(scheduled.length, 4);
    assert.equal(scheduled[3].delay, sdk.DEFAULT_REQUEST_TIMEOUT_MS);
    assert.equal(scheduled[3].cleared, false, "timeout must stay armed while reading the error body");
    scheduled[3].fn(...scheduled[3].args);
    await assert.rejects(stalledErrorTimeout, err => err instanceof DOMException && err.name === "TimeoutError");

    const errorAbortController = new AbortController();
    const stalledErrorAbort = sdk.getApiV1AdminInfo({
      client: stalledErrorClient(503),
      signal: errorAbortController.signal,
    });
    await bodyRead;
    assert.equal(scheduled.length, 4);
    errorAbortController.abort();
    await assert.rejects(stalledErrorAbort, err => err instanceof DOMException && err.name === "AbortError");

    // Long-poll wait parameter extends the default request timeout by wait seconds.
    const longPollRecords = sdk.getApiV1AdminRecords({
      client: hangingClient,
      query: { cursor: "0", wait: 30 },
      throwOnError: true,
    });
    await Promise.resolve();
    assert.equal(scheduled.length, 5);
    assert.equal(scheduled[4].delay, sdk.DEFAULT_REQUEST_TIMEOUT_MS + 30_000);
    scheduled[4].fn(...scheduled[4].args);
    await assert.rejects(longPollRecords, { name: "TimeoutError", message: /60000ms/ });

    const longPollAudit = sdk.getApiV1AdminAudit({
      client: hangingClient,
      query: { order: "asc", wait: "30" },
      throwOnError: true,
    });
    await Promise.resolve();
    assert.equal(scheduled.length, 6);
    assert.equal(scheduled[5].delay, sdk.DEFAULT_REQUEST_TIMEOUT_MS + 30_000);
    scheduled[5].fn(...scheduled[5].args);
    await assert.rejects(longPollAudit, { name: "TimeoutError", message: /60000ms/ });

    for (const invalidWait of ["abc", "-5", "", "NaN"]) {
      const invalidWaitCall = sdk.getApiV1AdminAudit({
        client: hangingClient,
        query: { order: "asc", wait: invalidWait },
        throwOnError: true,
      });
      await Promise.resolve();
      const last = scheduled.at(-1);
      assert.equal(last.delay, sdk.DEFAULT_REQUEST_TIMEOUT_MS);
      last.fn(...last.args);
      await assert.rejects(invalidWaitCall, { name: "TimeoutError" });
    }

    // Oversized non-streaming success bodies are rejected before full allocation.
    const chunk = new Uint8Array(8 * 1024 * 1024);
    let cancelled;
    let pulled = 0;
    const oversizedClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response(new ReadableStream({
        pull(controller) {
          pulled++;
          controller.enqueue(chunk);
        },
        cancel(reason) {
          cancelled = reason;
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    }));
    await assert.rejects(
      sdk.getApiV1AdminInfo({ client: oversizedClient }),
      { name: "RangeError", message: /Response body exceeds 67108864 bytes/ },
    );
    assert(cancelled instanceof RangeError);
    assert.match(cancelled.message, /Response body exceeds 67108864 bytes/);
    assert(pulled <= 10, `expected early stream cancellation, pulled ${pulled} chunks`);
  });
}
