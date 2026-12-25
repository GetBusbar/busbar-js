import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";
import { exactOperations, exactPlan } from "../scripts/exact.mjs";
const require = createRequire(import.meta.url);
const { parseExactResponse, prepareExactRequest, withExactResponse } = require("../dist/runtime-exact.gen.js");

function requestWithPlan(client, operation) {
  const config = client.getConfig();
  const request = prepareExactRequest(config, operation);
  return withExactResponse(client, (custom, transport) => custom.get({ url: "/error", ...request, ...transport }),
    operation, config, request.fetch, "GET /error");
}

function responseHookFacade(base) {
  const hooks = base.interceptors.response;
  return {
    getConfig: base.getConfig,
    get: base.get,
    interceptors: { response: {
      use: hooks.use.bind(hooks), eject: hooks.eject.bind(hooks), exists: hooks.exists.bind(hooks),
    } },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

export function registerExactTests(sdk, { createClient, createConfig }) {
  test("config tree counters preserve adjacent integers above Number.MAX_SAFE_INTEGER", async () => {
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response('{"config_generation":9007199254740992,"config_version":9007199254740993}', {
        headers: { "Content-Type": "application/json" },
      }),
    }));
    const { data } = await sdk.getApiV1AdminConfigTree({ client, throwOnError: true });
    assert.equal(data.config_generation, "9007199254740992");
    assert.equal(data.config_version, "9007199254740993");
  });

  test("ViewPage rows and as_of preserve lossless numeric tokens above 2^53 and decimal spellings", async () => {
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response('{"fields":[{}],"rows":[[9007199254740993,1.0]],"next_cursor":null,"as_of":9007199254740993}', {
        headers: { "Content-Type": "application/json" },
      }),
    }));
    const { data } = await sdk.getApiV1AdminKindsByKindInstancesByIdViewsByView({
      client,
      path: { kind: "k", id: "i", view: "v" },
      throwOnError: true,
    });
    assert.equal(data.as_of, "9007199254740993");
    assert.equal(data.rows[0][0].isLosslessNumber, true);
    assert.equal(data.rows[0][0].value, "9007199254740993");
    assert.equal(data.rows[0][1].isLosslessNumber, true);
    assert.equal(data.rows[0][1].value, "1.0");
    assert.equal(sdk.stringifyExactJson(data.rows), "[[9007199254740993,1.0]]");

    const maxClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response('{"fields":[],"rows":[],"next_cursor":null,"as_of":18446744073709551615}', {
        headers: { "Content-Type": "application/json" },
      }),
    }));
    const maxPage = await sdk.getApiV1AdminKindsByKindInstancesByIdViewsByView({
      client: maxClient,
      path: { kind: "k", id: "i", view: "v" },
      throwOnError: true,
    });
    assert.equal(maxPage.data.as_of, "18446744073709551615");

    for (const badAsOf of ["-1", "1.5", "18446744073709551616", '"9007199254740993"']) {
      const badClient = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => new Response(`{"fields":[],"rows":[],"next_cursor":null,"as_of":${badAsOf}}`, {
          headers: { "Content-Type": "application/json" },
        }),
      }));
      await assert.rejects(
        sdk.getApiV1AdminKindsByKindInstancesByIdViewsByView({
          client: badClient,
          path: { kind: "k", id: "i", view: "v" },
          throwOnError: true,
        }),
        /integer|negative|exceeds u64|numeric token/,
      );
    }
  });

  test("exact JSON rejects mutated lossless number tokens", () => {
    const parsed = sdk.parseExactJson('{"number":1}');
    for (const token of ["NaN", "Infinity", "01", "+1", "1.", "1e", " 1", "1\n"]) {
      parsed.number.value = token;
      assert.throws(() => sdk.stringifyExactJson(parsed), { name: "TypeError", message: /lossless JSON number/ });
    }
    parsed.number.value = "-1.25e+2";
    assert.equal(sdk.stringifyExactJson(parsed), '{"number":-1.25e+2}');
  });

  for (const operation of ["getMetrics", "getMetricsHooks"]) {
    test(`${operation} decodes JSON and preserves negotiated text`, async () => {
      const document = { families: [], cursor: null };
      const exposition = "# HELP busbar_requests Total requests\n# TYPE busbar_requests counter\nbusbar_requests 1\n";
      const cases = [
        [undefined, undefined, exposition, exposition, undefined],
        [undefined, "text/plain; version=0.0.4", exposition, exposition, undefined],
        [undefined, "text/plain; version=0.0.4", "", "", "0"],
        ["application/openmetrics-text", "application/openmetrics-text; version=1.0.0", exposition + "# EOF\n", exposition + "# EOF\n", undefined],
        ["application/json", "application/json; charset=utf-8", JSON.stringify(document), document, undefined],
        ["application/json", "Application/Vnd.Busbar+Json; charset=utf-8", JSON.stringify(document), document, undefined],
      ];
      for (const [accept, contentType, body, expected, contentLength] of cases) {
        const client = createClient(createConfig({
          baseUrl: "https://admin.example",
          fetch: async request => {
            assert.equal(request.headers.get("accept"), accept ?? null);
            const response = new Response(body);
            if (contentType) response.headers.set("content-type", contentType);
            else response.headers.delete("content-type");
            if (contentLength !== undefined) response.headers.set("content-length", contentLength);
            return response;
          },
        }));
        const result = await sdk[operation]({ client, headers: accept ? { Accept: accept } : undefined });
        if (typeof expected === "string") assert.strictEqual(result.data, expected);
        else assert.deepEqual(result.data, expected);
      }
    });
  }

  const streamOperations = ["getApiV1AdminAuditStream", "getApiV1AdminRecordsStream"];
  for (const operation of streamOperations) {
    test(`${operation} rejects JSON and text decoding before fetch`, async () => {
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => assert.fail("unsupported parseAs reached fetch"),
      }));
      for (const parseAs of ["json", "text"]) {
        await assert.rejects(sdk[operation]({ client, parseAs }), { name: "TypeError", message: /parseAs/ });
        client.setConfig({ parseAs });
        await assert.rejects(sdk[operation]({ client }), { name: "TypeError", message: /parseAs/ });
      }
    });

    test(`${operation} rejects a bodyless HTTP 200 stream`, async () => {
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => new Response(null, { headers: { "content-type": "text/event-stream" } }),
      }));
      await assert.rejects(sdk[operation]({ client }), { name: "TypeError", message: /no stream body/ });
    });

    for (const state of ["consumed", "locked"]) {
      test(`${operation} rejects a ${state} HTTP 200 stream returned by a response interceptor`, async () => {
        const client = createClient(createConfig({
          baseUrl: "https://admin.example",
          fetch: async () => new Response("data: event\n\n", { headers: { "content-type": "text/event-stream" } }),
        }));
        let reader;
        client.interceptors.response.use(async response => {
          if (state === "consumed") await response.text();
          else reader = response.body.getReader();
          return response;
        });
        try {
          await assert.rejects(sdk[operation]({ client }), {
            name: "TypeError", message: /consumed or locked stream body \(HTTP 200\)/,
          });
        } finally {
          if (reader) {
            await reader.cancel();
            reader.releaseLock();
          }
        }
      });
    }

    test(`${operation} delivers the first SSE event before EOF`, async () => {
      const event = 'id: 1\nevent: audit\ndata: {"id":1}\n\n';
      let cancelled = false;
      let controller;
      const body = new ReadableStream({
        start(stream) {
          controller = stream;
          stream.enqueue(new TextEncoder().encode(event));
        },
        cancel() { cancelled = true; },
      });
      const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
      const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => response }));
      const deadline = setTimeout(() => controller.error(new Error("SSE event was buffered waiting for EOF")), 2000);
      let reader;
      try {
        const result = await sdk[operation]({ client, parseAs: "stream" });
        assert.equal(result.response, response);
        assert.equal(result.data, response.body);
        assert.equal(response.bodyUsed, false);
        reader = result.data.getReader();
        const first = await reader.read();
        assert.equal(first.done, false);
        assert.equal(new TextDecoder().decode(first.value), event);
      } finally {
        clearTimeout(deadline);
        if (reader) await reader.cancel();
        else if (!body.locked && !response.bodyUsed) await body.cancel();
      }
      assert.equal(cancelled, true);
    });

    test(`${operation} exact-decodes HTTP 400 and default HTTP 503 JSON errors`, async () => {
      const body = '{"error":{"code":"unavailable","details":{"cursor":9007199254740993}}}';
      for (const status of [400, 503]) {
        const client = createClient(createConfig({
          baseUrl: "https://admin.example",
          fetch: async () => new Response(body, { status, headers: { "content-type": "application/json" } }),
        }));
        const result = await sdk[operation]({ client });
        assert.equal(result.response.status, status);
        assert.deepEqual(result.error, sdk.parseExactJson(body));
        assert.equal(sdk.stringifyExactJson(result.error), body);
      }
    });
  }

  test("a successful response replacement cancels the original when the chosen stream finishes and preserves the stream", async () => {
    let cancelled = false;
    const original = new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    const replacement = new Response("data: replacement\n\n", { headers: { "content-type": "text/event-stream" } });
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => original }));
    client.interceptors.response.use(response => {
      assert.equal(response, original);
      return replacement;
    });
    const result = await sdk.getApiV1AdminAuditStream({ client });
    assert.equal(cancelled, false);
    assert.equal(result.response, replacement);
    assert.equal(result.data, replacement.body);
    assert.equal(replacement.bodyUsed, false);
    assert.equal(await replacement.text(), "data: replacement\n\n");
    assert.equal(cancelled, true);
  });

  for (const source of ["fetched", "replacement"]) {
    for (const target of ["stream", "reader"]) {
      test(`cancelling a wrapped live ${source} response clone via its ${target} cancels the source before EOF`, async () => {
        let controller;
        let cancelled = false;
        const live = new Response(new ReadableStream({
          start(stream) { controller = stream; },
          cancel() { cancelled = true; },
        }));
        const original = source === "fetched" ? live : new Response("discarded");
        const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => original }));
        if (source === "replacement") client.interceptors.response.use(() => live);
        client.interceptors.response.use(res => new Response(res.clone().body, res));
        const { data } = await sdk.getApiV1AdminAuditStream({ client });
        const deadline = setTimeout(() => controller.close(), 2000);
        try {
          await (target === "reader" ? data.getReader() : data).cancel();
          assert.equal(cancelled, true, "cancellation waited for EOF");
        } finally {
          clearTimeout(deadline);
        }
      });
    }
  }

  test("a wrapped replacement clone keeps its lazy source readable after selection", async () => {
    const start = deferred();
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response("data: hello\n\n"),
    }));
    client.interceptors.response.use(res => new Response(new ReadableStream({
      async start(controller) {
        await start.promise;
        controller.enqueue(new Uint8Array(await res.arrayBuffer()));
        controller.close();
      },
    })));
    client.interceptors.response.use(res => new Response(res.clone().body, res));
    const { response } = await sdk.getApiV1AdminAuditStream({ client });
    start.resolve();
    assert.equal(await response.text(), "data: hello\n\n");
  });

  test("a replacement cancels a partially read response after its reader releases the lock", async () => {
    let cancellations = 0;
    const original = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancellations++; },
    }));
    const replacement = Response.json({});
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => original }));
    client.interceptors.response.use(async response => {
      const reader = response.body.getReader();
      try {
        assert.deepEqual(await reader.read(), { value: new Uint8Array([1]), done: false });
      } finally {
        reader.releaseLock();
      }
      assert.equal(response.bodyUsed, true);
      return replacement;
    });
    const result = await sdk.getApiV1AdminInfo({ client });
    assert.equal(result.response, replacement);
    assert.equal(cancellations, 1);
  });

  test("a successful retry cancels the abandoned response on selection and releases each dispatcher registration", async () => {
    const body = '{"error":{"details":{"cursor":9007199254740993}}}';
    let fetches = 0;
    let cancelled = false;
    const original = new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status: 503 });
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async request => {
        if (++fetches === 1) return original;
        assert.equal(cancelled, false, "the original body remains readable during the retry");
        assert.equal(new URL(request.url).search, "?retry=1");
        return new Response(new ReadableStream({
          pull(controller) {
            assert.equal(cancelled, true, "the abandoned body is cancelled before buffering the selected response");
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          },
        }, { highWaterMark: 0 }), { status: 400 });
      },
    }));
    const hooks = client.interceptors.response;
    const { use, clear } = hooks;
    const retry = (response, request, options) => {
      assert.equal(response.status, 503);
      return options.fetch(new Request(`${request.url}?retry=1`, request));
    };
    hooks.use(retry);
    const result = await sdk.getApiV1AdminInfo({ client });
    assert.equal(fetches, 2);
    assert.equal(cancelled, true);
    assert.equal(result.response.status, 400);
    assert.equal(sdk.stringifyExactJson(result.error), body);
    assert.deepEqual(hooks._fns, [retry]);
    assert.equal(hooks.use, use);
    assert.equal(hooks.clear, clear);
  });

  test("an interceptor can return the original exact JSON error after a network retry fails", async () => {
    const body = '{"error":{"code":"unavailable","message":"Try again later","details":{"cursor":9007199254740993}}}';
    const original = new Response(body, { status: 503, headers: { "content-type": "application/json" } });
    const failure = new Error("retry network failure");
    let fetches = 0;
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => {
        if (++fetches === 1) return original;
        throw failure;
      },
    }));
    const hooks = client.interceptors.response;
    const retry = async (response, request, options) => {
      try {
        return await options.fetch(new Request(request));
      } catch (error) {
        assert.equal(error, failure);
        assert.equal(response.bodyUsed, false);
        return response;
      }
    };
    hooks.use(retry);

    const result = await sdk.getApiV1AdminInfo({ client });
    assert.equal(fetches, 2);
    assert.equal(result.response, original);
    assert.equal(result.response.status, 503);
    assert.equal(sdk.stringifyExactJson(result.error), body);
    assert.deepEqual(hooks._fns, [retry]);
  });

  test("request identity selects the right dispatcher when overlapping responses share a fetch callback", async () => {
    const firstHookStarted = deferred();
    const releaseFirstHook = deferred();
    const firstBody = '{"seq":9007199254740993}';
    const secondBody = '{"message":"maintenance"}';
    const base = createClient(createConfig({ baseUrl: "https://admin.example" }));
    let sharedFetch;
    const hook = async (response, request, options) => {
      if (new URL(request.url).pathname === "/first") {
        sharedFetch = options.fetch;
        firstHookStarted.resolve();
        await releaseFirstHook.promise;
      } else {
        options.fetch = sharedFetch;
      }
      return response;
    };
    base.interceptors.response.use(hook);
    const fetcher = async request => new URL(request.url).pathname === "/first"
      ? new Response(firstBody, { status: 503, headers: { "Content-Type": "application/json" } })
      : new Response(secondBody, { status: 503, headers: { "Content-Type": "text/plain" } });
    const call = (path, operation) => withExactResponse(base, (client, transport) =>
      client.get({ url: path, ...transport }), operation, {}, fetcher, `GET ${path}`);
    const first = call("/first", { responses: {} });
    try {
      await Promise.race([firstHookStarted.promise, first]);
      const second = await call("/second", { responses: {}, textErrorStatuses: [503] });
      assert.equal(second.error, secondBody);
    } finally {
      releaseFirstHook.resolve();
      const result = await first;
      assert.deepEqual(result.error, sdk.parseExactJson(firstBody));
    }
    assert.deepEqual(base.interceptors.response._fns, [hook]);
  });

  for (const replaceFetch of [false, true]) {
    test(`overlapping calls preserve both bodies with a shared Request (replace fetch: ${replaceFetch})`, async () => {
      const request = new Request("https://admin.example/api/v1/admin/info");
      const bodies = ['{"seq":9007199254740993}', '{"seq":9007199254740995}'];
      const responses = bodies.map(body => new Response(body, {
        status: 502, headers: { "Content-Type": "application/json" },
      }));
      const entered = responses.map(() => deferred());
      const release = responses.map(() => deferred());
      const signals = [];
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async seen => {
          assert.equal(seen.url, request.url);
          signals.push(seen.signal);
          return responses[signals.length - 1];
        },
      }));
      client.interceptors.request.use(() => request);
      client.interceptors.response.use(async (response, seen, options) => {
        assert.equal(seen, request);
        const index = responses.indexOf(response);
        if (replaceFetch) {
          const fetch = options.fetch;
          options.fetch = forwarded => fetch(forwarded);
        }
        entered[index].resolve();
        await release[index].promise;
        return response;
      });

      const call = () => sdk.getApiV1AdminInfo({ client });
      const first = call();
      const pending = [first];
      try {
        await Promise.race([entered[0].promise, first]);
        const second = call();
        pending.push(second);
        await Promise.race([entered[1].promise, second]);
        assert.notEqual(signals[0], signals[1], "each fetch must follow its own timeout");
        release[0].resolve();
        const firstResult = await first;
        assert.equal(firstResult.request, request);
        assert.equal(firstResult.response, responses[0]);
        assert.deepEqual(firstResult.error, sdk.parseExactJson(bodies[0]));
        assert.equal(responses[1].bodyUsed, false);
        release[1].resolve();
        const secondResult = await second;
        assert.equal(secondResult.request, request);
        assert.equal(secondResult.response, responses[1]);
        assert.deepEqual(secondResult.error, sdk.parseExactJson(bodies[1]));
      } finally {
        for (const gate of release) gate.resolve();
        await Promise.allSettled(pending);
      }
    });
  }

  test("text probes require the declared nonempty success body", async () => {
    for (const probe of [sdk.getHealthz, sdk.getLivez, sdk.getReadyz]) {
      const call = (body, headers = {}) => probe({
        client: createClient(createConfig({
          baseUrl: "https://admin.example",
          fetch: async () => new Response(body, { headers: { "Content-Type": "text/plain", ...headers } }),
        })),
      });
      assert.equal((await call("ok")).data, "ok");
      await assert.rejects(call(null, { "Content-Length": "0" }), { name: "TypeError", message: /nonempty text body.*HTTP 200/ });
      await assert.rejects(call(""), { name: "TypeError", message: /nonempty text body.*HTTP 200/ });
      await assert.rejects(call("unexpected"), { name: "TypeError", message: /expected text matching.*HTTP 200/ });
    }
  });

  test("healthz preserves a JSON-looking text/plain 503 body as a string", async () => {
    const body = '{"message":"maintenance"}';
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response(body, { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } }),
    }));
    client.interceptors.error.use(error => {
      assert.equal(error, body);
      return error;
    });
    const result = await sdk.getHealthz({ client });
    assert.equal(result.response.status, 503);
    assert.equal(result.error, body);
  });

  test("a parallel retry that resolves after invocation closes cancels its body without registering a dispatcher", async () => {
    const late = deferred();
    const original = Response.json({});
    let cancellations = 0;
    const lateResponse = new Response(new ReadableStream({
      cancel() { cancellations++; },
    }));
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async request => new URL(request.url).search ? late.promise : original,
    }));
    const hooks = client.interceptors.response;
    const { use, eject } = hooks;
    let lateRetry;
    const retry = (response, request, options) => {
      lateRetry = options.fetch(new Request(`${request.url}?retry=1`, request));
      return response;
    };
    hooks.use(retry);

    const result = await sdk.getApiV1AdminInfo({ client });
    assert.equal(result.response, original);
    assert.ok(lateRetry);
    assert.deepEqual(hooks._fns, [retry]);
    late.resolve(lateResponse);
    assert.equal(await lateRetry, lateResponse);
    assert.equal(cancellations, 1);
    assert.deepEqual(hooks._fns, [retry]);
    assert.equal(hooks.use, use);
    assert.equal(hooks.eject, eject);
  });

  test("a throwing response interceptor cancels the unread fetch body", async () => {
    const failure = new Error("response interceptor failed");
    let cancellations = 0;
    const response = new Response(new ReadableStream({ cancel() { cancellations++; } }));
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => response,
    }));
    client.interceptors.response.use(value => {
      assert.equal(value, response);
      throw failure;
    });
    await assert.rejects(sdk.getApiV1AdminInfo({ client }), error => error === failure);
    assert.equal(cancellations, 1);
  });

  test("a later response interceptor failure cancels all unread response bodies", async () => {
    const failure = new Error("boom");
    const cancelled = [];
    const streamResponse = name => new Response(new ReadableStream({
      cancel() { cancelled.push(name); },
    }), { status: 503 });
    const original = streamResponse("original");
    const replacement = streamResponse("replacement");
    const final = streamResponse("final");
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => original,
    }));
    const hooks = client.interceptors.response;
    const replace = async () => replacement;
    const replaceAgain = response => {
      assert.equal(response, replacement);
      return final;
    };
    const reject = response => {
      assert.equal(response, final);
      hooks.eject(replace);
      assert.equal(hooks._fns.length, 3, "eject removes the caller hook during traversal");
      throw failure;
    };
    hooks.use(replace);
    hooks.use(replaceAgain);
    hooks.use(reject);

    await assert.rejects(sdk.getApiV1AdminInfo({ client }), error => error === failure);
    assert.deepEqual(cancelled.sort(), ["final", "original", "replacement"]);
    assert.deepEqual(hooks._fns, [replaceAgain, reject]);
  });

  test("a facade tracks a late replacement and preserves public hook lookup and removal", async () => {
    const failure = new Error("facade response interceptor failed");
    const cancelled = [];
    const original = new Response(new ReadableStream({ cancel() { cancelled.push("original"); } }));
    const replacement = new Response(new ReadableStream({ cancel() { cancelled.push("replacement"); } }));
    const base = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: () => {
        queueMicrotask(() => queueMicrotask(() => {
          hooks.use(replace);
          hooks.use(reject);
        }));
        return Promise.resolve(original);
      },
    }));
    const client = responseHookFacade(base);
    const hooks = client.interceptors.response;
    const replace = () => replacement;
    const reject = response => {
      assert.equal(hooks.exists(replace), true);
      assert.equal(response, replacement);
      throw failure;
    };

    await assert.rejects(sdk.getApiV1AdminInfo({ client }), error => error === failure);
    assert.deepEqual(cancelled.sort(), ["original", "replacement"]);
    assert.equal(hooks.exists(replace), true);
    hooks.eject(replace);
    hooks.eject(reject);
    assert.equal(hooks.exists(replace), false);
    assert.deepEqual(base.interceptors.response._fns, []);
  });

  test("direct registration and ejection preserve identities during facade traversal", async () => {
    const base = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => Response.json({}),
    }));
    const hooks = base.interceptors.response;
    const client = responseHookFacade(base);
    const started = deferred();
    const proceed = deferred();
    let retainedCalls = 0;
    const retained = response => {
      retainedCalls++;
      return response;
    };
    const original = async response => {
      started.resolve();
      await proceed.promise;
      return response;
    };
    const late = response => response;
    hooks.use(original);
    hooks.use(retained);
    const request = sdk.getApiV1AdminInfo({ client, throwOnError: true });
    try {
      await Promise.race([started.promise, request]);
      hooks.use(late);
      assert.equal(hooks.exists(retained), true);
      hooks.eject(original);
      assert.equal(hooks.exists(original), false);
    } finally {
      proceed.resolve();
      await request;
    }
    assert.deepEqual(hooks._fns, [retained, late]);
    await sdk.getApiV1AdminInfo({ client, throwOnError: true });
    assert.equal(retainedCalls, 2);
  });

  test("late hooks registered on the underlying client cancel a discarded replacement", async () => {
    const failure = new Error("late response interceptor failed");
    const cancelled = [];
    const streamResponse = name => new Response(new ReadableStream({
      cancel() { cancelled.push(name); },
    }), { status: 503 });
    const original = streamResponse("original");
    const replacement = streamResponse("replacement");
    const base = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: () => {
        queueMicrotask(() => queueMicrotask(() => {
          hooks.use(replace);
          hooks.use(reject);
        }));
        return Promise.resolve(original);
      },
    }));
    const hooks = base.interceptors.response;
    const client = responseHookFacade(base);
    const late = response => response;
    const replace = async response => {
      assert.equal(response, original);
      hooks.use(late);
      hooks.eject(replace);
      assert.equal(hooks.exists(replace), false);
      return replacement;
    };
    const reject = response => {
      assert.equal(response, replacement);
      throw failure;
    };

    await assert.rejects(sdk.getApiV1AdminInfo({ client }), error => error === failure);
    assert.deepEqual(cancelled.sort(), ["original", "replacement"]);
    assert.deepEqual(hooks._fns, [reject, late]);
  });

  test("a facade tracks pre-registered hooks on its first SDK call", async () => {
    const failure = new Error("base response interceptor failed");
    const cancelled = [];
    const streamResponse = name => new Response(new ReadableStream({
      cancel() { cancelled.push(name); },
    }));
    const original = streamResponse("original");
    const replacement = streamResponse("replacement");
    const base = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => original,
    }));
    const client = responseHookFacade(base);
    const replace = () => replacement;
    const reject = response => {
      assert.equal(response, replacement);
      throw failure;
    };
    client.interceptors.response.use(replace);
    client.interceptors.response.use(reject);

    await assert.rejects(sdk.getApiV1AdminInfo({ client }), error => error === failure);
    assert.deepEqual(cancelled.sort(), ["original", "replacement"]);
    assert.deepEqual(base.interceptors.response._fns, [replace, reject]);
  });

  test("audit range decodes an unsafe unsigned upper bound as a decimal string", async () => {
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response('{"to":9007199254740993}', {
        status: 200, headers: { "content-type": "application/json" },
      }),
    }));
    const { data } = await sdk.getApiV1AdminAuditRange({ client, query: { from: 1, to: "9007199254740993" } });
    assert.equal(data.to, "9007199254740993");
  });

  test("unsigned exact URL parameters preserve decimal text and validate version, audit and time-range fields", async () => {
    const urls = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async request => {
        urls.push(request.url);
        return Response.json({}, { status: 400 });
      },
    }));
    const wide = "9007199254740993";
    const max = "18446744073709551615";
    const version = v => sdk.getApiV1AdminConfigVersionsByV({ client, path: { v } });
    const diff = (from, to) => sdk.getApiV1AdminConfigDiff({ client, query: { from, to } });
    const range = (from, to) => sdk.getApiV1AdminAuditRange({ client, query: { from, to } });
    const records = (from_ms, to_ms) => sdk.getApiV1AdminRecords({ client, query: { from_ms, to_ms } });
    const stream = (from_ms, to_ms) => sdk.getApiV1AdminRecordsStream({ client, query: { from_ms, to_ms } });
    const view = (from_ms, to_ms, step_s) => sdk.getApiV1AdminKindsByKindInstancesByIdViewsByView({
      client, path: { kind: "core", id: "process", view: "rate" }, query: { from_ms, to_ms, step_s },
    });
    await version(wide);
    await diff(wide, max);
    await range(wide, max);
    await version(42);
    await diff(1, 2);
    await range(1, 2);
    await records(wide, max);
    await stream(wide, max);
    await view(wide, max, 60);
    const calls = [version, v => diff(v, max), v => diff(wide, v), v => range(v, max), v => range(wide, v),
      v => records(v, max), v => records(wide, v), v => stream(v, max), v => stream(wide, v),
      v => view(v, max, 60), v => view(wide, v, 60), v => view(wide, max, v)];
    for (const invalid of ["-1", "1.5", "18446744073709551616"]) {
      for (const call of calls) {
        await assert.rejects(call(invalid), /unsigned|integer|range/i);
      }
    }
    for (const rounded of [2 ** 53, 9007199254740993, 1e21]) {
      for (const call of calls) {
        await assert.rejects(call(rounded), /binary64/);
      }
    }
    assert.deepEqual(urls, [
      `https://admin.example/api/v1/admin/config/versions/${wide}`,
      `https://admin.example/api/v1/admin/config/diff?from=${wide}&to=${max}`,
      `https://admin.example/api/v1/admin/audit/range?from=${wide}&to=${max}`,
      "https://admin.example/api/v1/admin/config/versions/42",
      "https://admin.example/api/v1/admin/config/diff?from=1&to=2",
      "https://admin.example/api/v1/admin/audit/range?from=1&to=2",
      `https://admin.example/api/v1/admin/records?from_ms=${wide}&to_ms=${max}`,
      `https://admin.example/api/v1/admin/records/stream?from_ms=${wide}&to_ms=${max}`,
      `https://admin.example/api/v1/admin/kinds/core/instances/process/views/rate?from_ms=${wide}&to_ms=${max}&step_s=60`,
    ]);
  });

  test("usage observations preserve exact strings and remain optional", async () => {
    const observation = {
      key_id: "key-1", group: "team", instance: "gateway", destination: "provider",
      serving_subject: "requested-model", rated_subject: "billed-model",
      accounting_time: "18446744073709551615",
      counts: { duration: "170141183460469231731687303715884.105727", requests: "0.000001" },
      spend_micros: "9223372036854775.807",
    };
    for (const present of [true, false]) {
      const payload = {
        window: { start: 0, end: 1 }, as_of: 1, currency: "USD", rate_card_version: null,
        total: { requests: 0, spend_micros: 0 },
        by_member: [], by_key: [], by_key_truncated: false,
        ...(present ? { observations: [observation] } : {}),
      };
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } }),
      }));
      const result = await sdk.getApiV1AdminUsage({ client, throwOnError: true });
      assert.equal(Object.hasOwn(result.data, "observations"), present);
      if (present) assert.deepEqual(result.data.observations, [observation]);
    }
  });

  test("exact-number profile drives all annotated integer and decimal response plans", () => {
    const spec = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url)));
    assert.equal(spec["x-busbar-exact-numbers"].profile, "lossless-number-token-v1");
    assert.equal(spec["x-busbar-settings-profile"], "integer-token-v1");
    const plans = exactOperations(spec);
    assert.equal(plans.size, 86);
    assert.deepEqual(plans.get("DELETE /api/v1/admin/keys/{id}").bodylessStatuses, [204]);
    assert(plans.get("GET /api/v1/admin/info").responses[200].fields.config_generation);
    assert.equal(spec.components.schemas.CreatedKeyView.properties.expires_at.type, "integer");
    assert.equal(spec.components.schemas.ClassUsage.properties.count.type, "number");
    const typed = exactPlan(spec.components.schemas.CreatedKeyView, spec);
    assert.equal(typed.fields.expires_at.format, "uint64");
  });

  test("Engine 1.6.0 info decodes the wire payload before response validation", async () => {
    const seen = [];
    const expected = {
      version: "1.6.0",
      api_revision: 1,
      build: { auth_modules: ["keys"], hook_plugins: [], weighted_floor: true, arch: "x86_64", plugins_loaded: [] },
      incarnation: "0123456789abcdef0123456789abcdef",
      started_at_ms: "9007199254740993",
      config_generation: "18446744073709551615",
      config_digest: null,
      warnings: [{ code: "overlay_ignored", message: "booted with --config-only", since_ms: "9007199254740993" }],
      readiness: { ready: true, reasons: [] },
      crypto: { validated_mode: false, validation: null },
    };
    const wire = JSON.stringify(expected).replace(/"(9007199254740993|18446744073709551615)"/g, "$1");
    const client = createClient(createConfig({ baseUrl: "https://admin.example",
      fetch: async request => {
        assert.equal(request.method, "GET");
        assert.equal(new URL(request.url).pathname, "/api/v1/admin/info");
        return new Response(wire, { headers: { "content-type": "application/json" } });
      },
      responseValidator: async value => { seen.push(value); },
    }));
    const result = await sdk.getApiV1AdminInfo({ client, parseAs: "json", throwOnError: true });
    assert.deepEqual(result.data, expected);
    assert.deepEqual(seen, [expected]);
  });

  test("rate-history amendments serialize exact unsigned integers with or without idempotency", async () => {
    const client = createClient(createConfig({ baseUrl: "https://admin.example" }));
    const body = { effective_from: "9007199254740993", effective_until: "18446744073709551615",
      reason: "correction", rates: [{ lane: "model", class: "input", micro_per_unit: 0.5 }] };
    for (const key of [null, "exact-action"]) {
      client.setConfig({ headers: key ? { "Idempotency-Key": key } : {}, fetch: async request => {
        assert.equal(request.headers.get("Idempotency-Key"), key);
        assert.equal(request.headers.get("X-Call"), "kept");
        const wire = await request.text();
        assert.match(wire, /"effective_from":9007199254740993/);
        assert.match(wire, /"effective_until":18446744073709551615/);
        assert.match(wire, /"micro_per_unit":0.5/);
        return Response.json({});
      } });
      await sdk.postApiV1AdminLedgerAmendRateHistory({ client, headers: new Headers({ "X-Call": "kept" }), body, throwOnError: true });
    }
  });

  test("exact-number requests reject rounded numbers invalid integer spelling and range before fetch", async () => {
    let calls = 0;
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => { calls++; return Response.json({}); } }));
    for (const [expires_at, reason] of [[9007199254740992, /before binary64/], ["1.0", /integer token/], ["1e0", /integer token/], ["18446744073709551616", /exceeds u64/], ["-1", /cannot be negative/]])
      await assert.rejects(sdk.postApiV1AdminKeys({ client, body: { name: "key", expires_at } }), reason);
    client.setConfig({ bodySerializer: value => JSON.stringify(value) });
    await assert.rejects(sdk.postApiV1AdminKeys({ client, body: { name: "key", expires_at: 9007199254740992 } }), /before binary64/);
    assert.throws(() => sdk.integerFromDecimal(9007199254740992), /decimal text/);
    assert.throws(() => sdk.countFromDecimal(9007199254740992), /decimal text/);
    assert.equal(calls, 0);
    assert.equal(sdk.integerFromDecimal("18446744073709551615"), "18446744073709551615");
    assert.equal(sdk.integerFromDecimal("-9223372036854775808", "int64"), "-9223372036854775808");
  });

  test("exact-number response decoding refuses invalid tokens and an already-rounded client", async () => {
    const plan = { fields: { value: { kind: "integer", format: "uint64" } } };
    for (const [value, reason] of [["1.0", /integer token/], ["1e0", /integer token/], ["-0", /cannot be negative/], ["-1", /cannot be negative/], ["18446744073709551616", /exceeds u64/], ['"9007199254740993"', /original numeric token/]])
      assert.throws(() => parseExactResponse(`{"value":${value}}`, plan), reason);
    assert.equal(parseExactResponse('{"value":18446744073709551615}', plan).value, "18446744073709551615");
    const client = { getConfig: () => ({}), get: async () => ({ data: { config_generation: 9007199254740992 }, response: Response.json({}) }) };
    await assert.rejects(sdk.getApiV1AdminInfo({ client }), /text decoder|rounded JSON/);
  });

  test("exact-number errors reach interceptors without binary64 conversion and keep HTTP context", async () => {
    const seen = [];
    const operation = { responses: { 409: { fields: { retry: { kind: "integer", format: "uint64" } } } } };
    const config = createConfig({ baseUrl: "https://admin.example", fetch: async () => new Response('{"retry":18446744073709551615,"error":{"code":"future_code","message":"retry later"}}', { status: 409, headers: { "content-type": "application/json", "x-context": "kept" } }) });
    const client = createClient(config);
    client.interceptors.error.use(value => { seen.push(value.retry); return value; });
    const result = await requestWithPlan(client, operation);
    assert.equal(result.response.status, 409);
    assert.equal(result.response.headers.get("x-context"), "kept");
    assert.equal(result.error.retry, "18446744073709551615");
    assert.deepEqual(seen, ["18446744073709551615"]);
  });

  test("concurrent exact requests share one response hook after caller hooks", async () => {
    const count = 20;
    let started = 0;
    let markStarted;
    const allStarted = new Promise(resolve => { markStarted = resolve; });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => {
        if (++started === count) markStarted();
        await pending;
        return Response.json({}, { status: 409 });
      },
    }));
    const hooks = client.interceptors.response;
    const caller = response => {
      assert.ok(hooks._fns.length <= callerHooks + 1);
      assert.equal(Object.hasOwn(response, "text"), false);
      return new Response('{"retry":18446744073709551615}', { status: 409, headers: { "Content-Type": "application/json" } });
    };
    let firstHookCalls = 0;
    hooks.use(response => {
      firstHookCalls++;
      assert.equal(Object.hasOwn(response, "text"), false);
      return response;
    });
    const callerHooks = hooks._fns.length + 1;
    const operation = { responses: { 409: { fields: { retry: { kind: "integer", format: "uint64" } } } } };
    const requests = Array.from({ length: count }, () => requestWithPlan(client, operation));
    const calls = Promise.allSettled(requests);
    try {
      await Promise.race([allStarted, ...requests]);
      assert.equal(started, count);
      // Append another caller hook while the fetches are pending.
      hooks.use(caller);
      assert.ok(hooks._fns.length <= callerHooks + 1);
    } finally {
      release();
      await calls;
    }
    for (const result of await calls) {
      if (result.status === "rejected") throw result.reason;
      assert.equal(result.value.error.retry, "18446744073709551615");
    }
    assert.equal(firstHookCalls, count);
    assert.equal(hooks._fns.length, callerHooks);
  });

  test("overlapping clients sharing getConfig decode errors through their own response hooks", async () => {
    const body = '{"seq":9007199254740993}';
    const getConfig = () => ({
      fetch: async () => new Response(body, { status: 502, headers: { "Content-Type": "application/json" } }),
    });
    const started = deferred();
    const proceed = deferred();
    const makeClient = (beforeHooks = () => {}) => {
      const hooks = new Set();
      return {
        getConfig,
        interceptors: { response: {
          use: hook => hooks.add(hook),
          eject: hook => hooks.delete(hook),
        } },
        async get(options) {
          const request = new Request("https://admin.example/api/v1/admin/info");
          let response = await options.fetch(request);
          await beforeHooks();
          for (const hook of hooks) response = await hook(response, request, options);
          return { request, response, error: await response.text() };
        },
      };
    };
    const first = makeClient(() => {
      started.resolve();
      return proceed.promise;
    });
    const pending = sdk.getApiV1AdminInfo({ client: first });
    const expected = sdk.parseExactJson(body);
    try {
      await Promise.race([started.promise, pending]);
      const result = await sdk.getApiV1AdminInfo({ client: makeClient() });
      assert.equal(result.response.status, 502);
      assert.deepEqual(result.error, expected);
    } finally {
      proceed.resolve();
      await pending;
    }
    const result = await pending;
    assert.equal(result.response.status, 502);
    assert.deepEqual(result.error, expected);
  });

  test("distinct facades release response hooks while fetches and validators are pending", async () => {
    const count = 20;
    let startedFetches = 0;
    let startedValidators = 0;
    const allFetching = deferred();
    const allValidating = deferred();
    const fetchGate = deferred();
    const validatorGate = deferred();
    const base = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => {
        if (++startedFetches === count) allFetching.resolve();
        await fetchGate.promise;
        return Response.json({ version: "test" });
      },
      responseValidator: async data => {
        assert.equal(data.version, "test");
        if (++startedValidators === count) allValidating.resolve();
        await validatorGate.promise;
      },
    }));
    const hooks = base.interceptors.response;
    const caller = response => response;
    hooks.use(caller);
    const callerHooks = hooks._fns.length;
    let dispatcherCalls = 0;
    // Count dispatcher calls without changing hook identity in the list used by eject().
    const patchIterator = list => {
      list[Symbol.iterator] = function* () {
        for (let i = 0; i < this.length; i++) {
          const hook = this[i];
          if (!hook || hook === caller) yield hook;
          else yield (...args) => {
            dispatcherCalls++;
            return hook(...args);
          };
        }
      };
    };
    const use = hooks.use;
    hooks.use = function (hook) {
      use.call(this, hook);
      assert.ok(this._fns.length <= callerHooks + 1);
      patchIterator(this._fns);
    };
    patchIterator(hooks._fns);
    const requests = Array.from({ length: count }, () =>
      sdk.getApiV1AdminInfo({ client: responseHookFacade(base), throwOnError: true }));
    const outcomes = Promise.allSettled(requests);
    try {
      await Promise.race([allFetching.promise, ...requests]);
      assert.equal(startedFetches, count);
      assert.equal(hooks._fns.length, callerHooks, "while fetches are pending");
      fetchGate.resolve();
      await Promise.race([allValidating.promise, ...requests]);
      assert.equal(startedValidators, count);
      assert.equal(hooks._fns.length, callerHooks, "while validators are pending");
    } finally {
      fetchGate.resolve();
      validatorGate.resolve();
      await outcomes;
    }
    await Promise.all(requests);
    assert.equal(dispatcherCalls, count);
    assert.equal(hooks._fns.length, callerHooks);
  });

  test("a pre-bound native eject removes an async response hook while it is pending", async () => {
    const entered = deferred();
    const resume = deferred();
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => Response.json({ version: "test" }),
    }));
    const hooks = client.interceptors.response;
    const nativeEject = hooks.eject.bind(hooks);
    let calls = 0;
    const hook = async response => {
      calls++;
      entered.resolve();
      await resume.promise;
      return response;
    };
    hooks.use(hook);

    const request = sdk.getApiV1AdminInfo({ client, throwOnError: true });
    try {
      await Promise.race([entered.promise, request]);
      assert.equal(calls, 1);
      assert.equal(hooks._fns.includes(hook), true);
      nativeEject(hook);
      assert.equal(hooks._fns.includes(hook), false);
    } finally {
      resume.resolve();
      await request;
    }
    await sdk.getApiV1AdminInfo({ client, throwOnError: true });
    assert.equal(calls, 1);
    assert.deepEqual(hooks._fns, []);
  });

  test("superseded response hook lists are restored after their own traversals", async () => {
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => Response.json({ version: "test" }),
    }));
    const hooks = client.interceptors.response;
    const start = () => sdk.getApiV1AdminInfo({ client, throwOnError: true });
    const tracks = list => Object.hasOwn(list, Symbol.iterator);
    const slowEntered = deferred();
    const slowResume = deferred();
    hooks.use(async response => {
      slowEntered.resolve();
      await slowResume.promise;
      return response;
    });
    const slow = start();
    try {
      await Promise.race([slowEntered.promise, slow]);
      const slowList = hooks._fns;
      hooks.clear();
      assert.equal(tracks(slowList), true);
      for (let i = 0; i < 3; i++) {
        const idleList = hooks._fns;
        assert.equal(tracks(idleList), true);
        const entered = deferred();
        const resume = deferred();
        hooks.use(async response => {
          entered.resolve();
          await resume.promise;
          return response;
        });
        assert.equal(tracks(idleList), false, "an idle list is restored when use replaces it");
        const list = hooks._fns;
        const request = start();
        try {
          await Promise.race([entered.promise, request]);
          hooks.clear();
          assert.equal(tracks(list), true, "a superseded list still has an active traversal");
        } finally {
          resume.resolve();
          await request;
        }
        assert.equal(tracks(list), false, "the finished traversal's list is restored");
        assert.equal(tracks(slowList), true, "the original traversal is still pending");
      }
    } finally {
      slowResume.resolve();
      await slow;
    }
    assert.deepEqual(hooks._fns, []);
  });

  test("rate-history amendment 503 preserves the error envelope and recovery headers", async () => {
    const error = { code: "BUSBAR-0001", error: { code: "unavailable", reason: "journal_unavailable",
      message: "The amendment journal is unavailable", request_id: "request-1", retryable: true, details: {} } };
    const client = createClient(createConfig({ baseUrl: "https://admin.example",
      fetch: async () => Response.json(error, { status: 503, headers: { "Retry-After": "2", "X-Request-Id": "request-1", "Cache-Control": "no-store" } }) }));
    const result = await sdk.postApiV1AdminLedgerAmendRateHistory({ client, headers: { "Idempotency-Key": "action-1" },
      body: { effective_from: "0", effective_until: "1", reason: "correction", per_request_fee: "0" } });
    assert.equal(result.response.status, 503);
    assert.deepEqual(result.error, error);
    assert.equal(result.response.headers.get("Retry-After"), "2");
    assert.equal(result.response.headers.get("X-Request-Id"), error.error.request_id);
    assert.equal(result.response.headers.get("Cache-Control"), "no-store");
  });

  for (const restriction of ["nonextensible", "frozen text"]) {
    test(`exact-number error adaptation preserves a caller Response with ${restriction}`, async () => {
      class CallerResponse extends Response {
        metadata = { source: "caller" };
        callerMethod() { return this.metadata; }
      }
      const response = new CallerResponse('{"retry":18446744073709551615}', {
        status: 409, statusText: "Conflict", headers: { "content-type": "application/json", "x-context": "kept" },
      });
      if (restriction === "nonextensible") Object.preventExtensions(response);
      else Object.defineProperty(response, "text", { value: response.text, writable: false, configurable: false });
      const operation = { responses: { 409: { fields: { retry: { kind: "integer", format: "uint64" } } } } };
      const config = createConfig({ baseUrl: "https://admin.example", fetch: async () => response });
      const client = createClient(config);
      let adapted;
      client.interceptors.response.use(value => {
        adapted = value;
        assert.equal(value.bodyUsed, false);
        assert.equal(value.body, response.body);
        assert.equal(value.statusText, "Conflict");
        assert.equal(value.headers, response.headers);
        assert.equal(value.metadata, response.metadata);
        assert.equal(value.callerMethod(), response.metadata);
        assert.equal(value.callerMethod, value.callerMethod);
        assert.equal(value.constructor, CallerResponse);
        assert(value instanceof CallerResponse);
        return value;
      });
      const result = await requestWithPlan(client, operation);
      assert.equal(adapted, response);
      assert.equal(result.response.metadata, adapted.metadata);
      assert.equal(result.response.status, 409);
      assert.equal(result.response.headers.get("x-context"), "kept");
      assert.deepEqual(result.error, { retry: "18446744073709551615" });
      assert.equal(response.bodyUsed, true);
      assert.equal(result.response.bodyUsed, true);
      await assert.rejects(result.response.text(), TypeError);

      const throwingResponse = new CallerResponse('{"retry":18446744073709551615}', {
        status: 409, headers: { "content-type": "application/json" },
      });
      if (restriction === "nonextensible") Object.preventExtensions(throwingResponse);
      else Object.defineProperty(throwingResponse, "text", { value: throwingResponse.text, writable: false, configurable: false });
      const throwingClient = createClient(createConfig({
        baseUrl: "https://admin.example", fetch: async () => throwingResponse, throwOnError: true,
      }));
      await assert.rejects(requestWithPlan(throwingClient, operation), { retry: "18446744073709551615" });
      assert.equal(throwingResponse.bodyUsed, true);
    });

    test(`bounded success adaptation preserves a caller Response with ${restriction} and enforces size cap`, async () => {
      const makeRestricted = (body) => {
        const res = new Response(body, { status: 200, headers: { "content-type": "application/json" } });
        if (restriction === "nonextensible") Object.preventExtensions(res);
        else Object.defineProperty(res, "text", { value: res.text, writable: false, configurable: false });
        return res;
      };
      const okClient = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => makeRestricted('{"version":"1.6.0","node_id":"n1"}'),
      }));
      const ok = await sdk.getApiV1AdminInfo({ client: okClient });
      assert.equal(ok.data.version, "1.6.0");

      const bigBody = `{"pad":"${"a".repeat(64 * 1024 * 1024 + 16)}"}`;
      const bigClient = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => makeRestricted(bigBody),
      }));
      await assert.rejects(sdk.getApiV1AdminInfo({ client: bigClient }), { name: "RangeError", message: /Response body exceeds/ });
    });
  }

  test("bounded body reads do not repeatedly race the same abort promise", async t => {
    const response = new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < 64; i++) controller.enqueue(new Uint8Array(0));
        controller.enqueue(new TextEncoder().encode("m 1\n"));
        controller.close();
      },
    }));
    const signal = new AbortController().signal;
    const race = t.mock.method(Promise, "race");
    const result = await withExactResponse({}, async () => ({ response }),
      { responses: {}, jsonOrTextStatuses: [200] }, { signal }, fetch, "GET /metrics");
    assert.equal(result.data, "m 1\n");
    const inputs = race.mock.calls.flatMap(call => call.arguments[0]);
    assert.equal(new Set(inputs).size, inputs.length, "each race on a pending promise retains another handler");
  });

  test("fast parser handles built-in Object.prototype keys with >2 MiB strings without bailing", async () => {
    const big = "x".repeat(2_200_000);
    const payload = JSON.stringify({ keys: [{ id: "k1", labels: { constructor: "v", toString: "s" }, note: big }] });
    const parsed = sdk.parseExactJson(payload);
    assert.equal(Object.hasOwn(parsed.keys[0].labels, "constructor"), true);
    assert.equal(parsed.keys[0].labels.constructor, "v");
    assert.equal(parsed.keys[0].labels.toString, "s");

    const okClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response(payload, { status: 200, headers: { "content-type": "application/json" } }),
    }));
    const okRes = await sdk.getApiV1AdminKeys({ client: okClient });
    assert.equal(okRes.data.keys[0].labels.constructor, "v");
    assert.equal(okRes.data.keys[0].labels.toString, "s");

    const errPayload = JSON.stringify({ error: { code: "internal", message: big, details: { constructor: "v", toString: "s" } } });
    const errClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response(errPayload, { status: 500, headers: { "content-type": "application/json" } }),
    }));
    const errRes = await sdk.getApiV1AdminKeys({ client: errClient });
    assert.equal(errRes.error.error.details.constructor, "v");
  });

  test("lazy response interceptor wrappers keep original body alive for JSON and streams", async () => {
    const streamFromAsyncIterable = iterable => {
      const iter = iterable[Symbol.asyncIterator]();
      return new ReadableStream({
        async pull(controller) {
          const { done, value } = await iter.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        async cancel(reason) {
          await iter.return?.(reason);
        },
      });
    };
    async function* tap(stream) {
      for await (const chunk of stream) yield chunk;
    }
    const jsonClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response('{"version":"1.6.0","node_id":"n1"}', { status: 200, headers: { "content-type": "application/json" } }),
    }));
    jsonClient.interceptors.response.use(res => new Response(streamFromAsyncIterable(tap(res.body)), res));
    const info = await sdk.getApiV1AdminInfo({ client: jsonClient });
    assert.equal(info.data.version, "1.6.0");

    const streamClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response("data: hello\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    }));
    streamClient.interceptors.response.use(res => new Response(streamFromAsyncIterable(tap(res.body)), res));
    const streamRes = await sdk.getApiV1AdminAuditStream({ client: streamClient });
    const chunks = [];
    for await (const chunk of streamRes.data) chunks.push(new TextDecoder().decode(chunk));
    assert.equal(chunks.join(""), "data: hello\n\n");
  });

  test("responses with undefined body fall back to original text() with byte cap", async () => {
    let textCalls = 0;
    const makeStreamless = (textValue, status, contentType, extraHeaders = {}) => {
      let used = false;
      const headers = new Headers({ ...(contentType ? { "content-type": contentType } : {}), ...extraHeaders });
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? "OK" : "Conflict",
        headers,
        body: undefined,
        get bodyUsed() { return used; },
        async text() {
          if (used) throw new TypeError("body already used");
          used = true;
          textCalls++;
          return textValue;
        },
      };
    };
    const metricsClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => makeStreamless("m 1\n", 200, "text/plain"),
    }));
    const m = await sdk.getMetrics({ client: metricsClient });
    assert.equal(m.data, "m 1\n");

    const infoClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => makeStreamless('{"version":"1.6.0","node_id":"n1"}', 200, "application/json"),
    }));
    const info = await sdk.getApiV1AdminInfo({ client: infoClient });
    assert.equal(info.data.version, "1.6.0");

    const errClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => makeStreamless('{"error":{"code":"conflict","message":"exists"}}', 409, "application/json"),
    }));
    const conflict = await sdk.getApiV1AdminInfo({ client: errClient });
    assert.equal(conflict.error.error.code, "conflict");

    // A declared oversized Content-Length is rejected before text() buffers the body.
    const cap = sdk.MAX_RESPONSE_BYTES;
    const declaredOversize = { "content-length": String(cap + 1) };
    const callsBefore = textCalls;
    const declaredClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => makeStreamless("m 1\n", 200, "text/plain", declaredOversize),
    }));
    await assert.rejects(sdk.getMetrics({ client: declaredClient }), { name: "RangeError", message: /Response body exceeds/ });
    const declaredErrClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => makeStreamless('{"error":{"code":"conflict"}}', 409, "application/json", declaredOversize),
    }));
    await assert.rejects(sdk.getApiV1AdminInfo({ client: declaredErrClient }), /Error body exceeds/);
    assert.equal(textCalls, callsBefore, "text() must not run for a declared oversized body");

    // An encoded body's Content-Length does not bound its decoded text, so it is not pre-checked.
    const encodedClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => makeStreamless("m 1\n", 200, "text/plain", { ...declaredOversize, "content-encoding": "gzip" }),
    }));
    assert.equal((await sdk.getMetrics({ client: encodedClient })).data, "m 1\n");

    // The UTF-8 size is counted exactly, including surrogate pairs, without encoding the text.
    const atCap = "\u{1F600}".repeat(cap / 4);
    const atCapClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => makeStreamless(atCap, 200, "text/plain"),
    }));
    assert.equal((await sdk.getMetrics({ client: atCapClient })).data.length, atCap.length);
    for (const over of [`${atCap}a`, `${"\u00e9".repeat(cap / 2)}\ud800`]) {
      const overClient = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => makeStreamless(over, 200, "text/plain"),
      }));
      await assert.rejects(sdk.getMetrics({ client: overClient }), { name: "RangeError", message: /Response body exceeds/ });
    }
  });

  test("custom client success strings respect the UTF-8 byte cap before JSON parsing or text return", async () => {
    const data = `{"version":"${"\u00e9".repeat(sdk.MAX_RESPONSE_BYTES / 2)}"}`;
    for (const [operation, contentType] of [
      ["getApiV1AdminInfo", "application/json"],
      ["getMetrics", "application/json"],
      ["getMetrics", "text/plain"],
    ]) {
      const client = {
        getConfig: () => ({ baseUrl: "https://admin.example" }),
        get: async () => ({ data, response: new Response(null, { headers: { "content-type": contentType } }) }),
      };
      await assert.rejects(sdk[operation]({ client }), {
        name: "RangeError", message: `Response body exceeds ${sdk.MAX_RESPONSE_BYTES} bytes`,
      });
    }
  });

  function mockDefaultTimeout(t) {
    let fire;
    t.mock.method(globalThis, "setTimeout", (fn, delay) => {
      assert.equal(delay, sdk.DEFAULT_REQUEST_TIMEOUT_MS);
      fire = fn;
      return { unref() {} };
    });
    return () => fire();
  }

  for (const source of ["timeout", "caller", "replacement"]) {
    test(`one-argument fetch sees ${source} cancellation after a request interceptor replaces the Request`, async t => {
      const caller = new AbortController();
      const replacement = new AbortController();
      const started = deferred();
      const fireTimeout = source === "timeout" && mockDefaultTimeout(t);
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: request => new Promise((_, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
          started.resolve(request.signal);
          setImmediate(() => reject(new Error("fetch did not receive cancellation")));
        }),
      }));
      client.interceptors.request.use(request => new Request(request.url, { signal: replacement.signal }));
      const pending = sdk.getApiV1AdminInfo({ client, signal: source === "timeout" ? undefined : caller.signal });
      const transportSignal = await Promise.race([started.promise, pending]);
      const reason = new Error(source);
      if (fireTimeout) fireTimeout();
      else (source === "caller" ? caller : replacement).abort(reason);
      await assert.rejects(pending, error => error === transportSignal.reason);
      if (fireTimeout) assert.equal(transportSignal.reason.name, "TimeoutError");
      else assert.equal(transportSignal.reason, reason);
    });

    test(`a fresh Request preserves ${source} cancellation for fetch and stalled body reads`, async t => {
      const controller = new AbortController();
      const reading = deferred();
      const fireTimeout = source === "timeout" && mockDefaultTimeout(t);
      let transportSignal, cancelled;
      const client = {
        getConfig: () => ({}),
        async get(options) {
          const init = source === "replacement" ? { signal: controller.signal } : undefined;
          const request = new Request("https://admin.example/api/v1/admin/info", init);
          return { request, response: await options.fetch(request) };
        },
      };
      const fetch = async request => {
        transportSignal = request.signal;
        return new Response(new ReadableStream({
          pull() { reading.resolve(); },
          cancel(reason) { cancelled = reason; },
        }, { highWaterMark: 0 }), { status: 503 });
      };
      const signal = source === "caller" ? controller.signal : undefined;
      const pending = sdk.getApiV1AdminInfo({ client, fetch, signal });
      await Promise.race([reading.promise, pending]);
      if (source === "timeout") fireTimeout();
      else controller.abort(new Error(source));
      assert.equal(transportSignal.aborted, true);
      if (source === "timeout") assert.equal(transportSignal.reason.name, "TimeoutError");
      else assert.equal(transportSignal.reason, controller.signal.reason);
      assert.equal(cancelled, transportSignal.reason);
      await assert.rejects(pending, error => error === transportSignal.reason);
    });
  }

  test("aborted custom client error-body read preserves original abort reason and attaches cause", async () => {
    const controller = new AbortController();
    const timeoutErr = new DOMException("aborted", "TimeoutError");
    const customClient = {
      getConfig: () => ({ baseUrl: "https://admin.example" }),
      get: async (opts) => {
        const res = await opts.fetch(new Request("https://admin.example/api/v1/admin/info", { signal: opts.signal }));
        controller.abort(timeoutErr);
        await res.arrayBuffer();
        throw timeoutErr;
      },
    };
    const fetch = async () => new Response('{"error":"bad"}', { status: 502, headers: { "content-type": "application/json" } });
    await assert.rejects(
      sdk.getApiV1AdminInfo({ client: customClient, fetch, signal: controller.signal }),
      err => err === timeoutErr,
    );

    const netErr = new Error("socket reset");
    const customNetClient = {
      getConfig: () => ({ baseUrl: "https://admin.example" }),
      get: async (opts) => {
        const res = await opts.fetch(new Request("https://admin.example/api/v1/admin/info", { signal: opts.signal }));
        await res.arrayBuffer();
        throw netErr;
      },
    };
    await assert.rejects(
      sdk.getApiV1AdminInfo({ client: customNetClient, fetch }),
      err => err instanceof TypeError && /consumed an error response/.test(err.message) && err.cause === netErr,
    );
  });

  test("exact-number empty successes and transport errors preserve HTTP behavior", async () => {
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => new Response(null, { status: 204, headers: { "x-context": "kept" } }) }));
    const removed = await sdk.deleteApiV1AdminKeysById({ client, fetch: undefined, path: { id: "key" }, throwOnError: true });
    assert.equal(removed.response.status, 204);
    assert.equal(removed.response.headers.get("x-context"), "kept");
    assert.equal(removed.data, undefined);
    for (const body of ["", "<html>upstream unavailable</html>"]) {
      client.setConfig({ fetch: async () => new Response(body, { status: 503 }) });
      const failed = await sdk.postApiV1AdminKeys({ client, body: { name: "key" } });
      assert.equal(failed.response.status, 503);
      assert.deepEqual(failed.error, body || {});
    }
  });

  test("circular settings and standalone JSON values fail without rejecting shared objects", async () => {
    const object = {};
    const array = [object];
    object.array = array;
    const error = { name: "TypeError", message: "Converting circular structure to JSON" };
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => assert.fail("circular settings reached fetch"),
    }));
    for (const circular of [object, array]) {
      assert.throws(() => sdk.stringifyExactJson(circular), error);
      await assert.rejects(sdk.patchApiV1AdminHooksByNameSettings({
        client, path: { name: "metrics" }, body: { settings: { circular } },
      }), error);
    }
    const shared = { nested: true };
    assert.equal(sdk.stringifyExactJson([shared, shared]), '[{"nested":true},{"nested":true}]');
  });

  test("Describe preserves exact numbers inside nullable free-form schemas", async () => {
    const maximum = "18446744073709551615";
    const schema = `{"properties":{"limit":{"maximum":${maximum}}}}`;
    const body = `{"config_schema":${schema},"state_schema":${schema},"runtime":{"extra":9007199254740993}}`;
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response(body, { headers: { "content-type": "application/json" } }),
    }));

    const { data } = await sdk.getApiV1AdminKindsByKindInstancesById({
      client, path: { kind: "plane", id: "example" }, throwOnError: true,
    });
    assert.equal(sdk.stringifyExactJson(data.runtime.extra), "9007199254740993");
    for (const field of ["config_schema", "state_schema"]) {
      assert.equal(data[field].properties.limit.maximum.toString(), maximum);
      assert.equal(sdk.stringifyExactJson(data[field]), schema);
    }
  });

  test("opaque settings may have a property named isLosslessNumber", async () => {
    const body = { settings: { label: { isLosslessNumber: true, value: "not-a-number" } } };
    assert.equal(sdk.stringifyExactJson(body), JSON.stringify(body));
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async request => {
        assert.deepEqual(await request.json(), body);
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    }));
    await sdk.patchApiV1AdminHooksByNameSettings({
      client, path: { name: "metrics" }, body, throwOnError: true,
    });
  });

  test("exact settings JSON codec preserves unsigned signed decimal and exponent tokens on wire", async () => {
    const input = '{"document_patch":{"set":{"/example/u":18446744073709551615,"/example/i":-9223372036854775808,"/example/decimal":1.0,"/example/exponent":1e0}}}';
    const body = sdk.parseExactJson(input);
    assert.equal(sdk.stringifyExactJson(body), input);
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async request => {
      assert.equal(await request.text(), input);
      return Response.json({ error: { code: "invalid_request", message: "integer token required" } }, { status: 400 });
    } }));
    const result = await sdk.putApiV1AdminConfigSettings({ client, body });
    assert.equal(result.response.status, 400);
    assert.equal(result.error.error.code, "invalid_request");
  });

  test("exact-number error bodies keep opaque numbers numeric and never round invalid exact fields", async () => {
    const operation = { responses: { 409: { fields: { retry: { kind: "integer", format: "uint64" } }, values: { raw: true } } } };
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => new Response('{"retry":18446744073709551615,"details":{"attempts":5,"ratio":0.5}}', { status: 409, headers: { "content-type": "application/json" } }) }));
    const result = await requestWithPlan(client, operation);
    assert.equal(result.response.status, 409);
    assert.deepEqual(result.error, { retry: "18446744073709551615", details: sdk.parseExactJson('{"attempts":5,"ratio":0.5}') });
    client.setConfig({ fetch: async () => new Response('{"retry":18446744073709551616}', { status: 409, headers: { "Content-Type": "application/json" } }) });
    await assert.rejects(requestWithPlan(client, operation), /exceeds u64/);
  });

  test("SDK error bodies keep opaque numeric tokens exact for error interceptors and callers", async () => {
    const body = '{"error":{"code":"unavailable","message":"later","retry_after_ms":18446744073709551617,"ratio":1.0},"seq":9007199254740993,"scale":1e0}';
    const expected = sdk.parseExactJson(body);
    const calls = [];
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => new Response(body, { status: 503, headers: { "content-type": "application/json" } }) }));
    client.interceptors.request.use((request, options) => { calls.push(["request", options.url]); return request; });
    client.interceptors.response.use(response => { calls.push(["response", response.status]); return response; });
    let context;
    client.interceptors.error.use((error, response, request, options) => {
      calls.push(["error", sdk.stringifyExactJson(error)]);
      context = { response, request, options };
      return error;
    });
    const result = await sdk.getApiV1AdminInfo({ client });
    assert.equal(result.response.status, 503);
    assert.deepEqual(result.error, expected);
    assert.equal(sdk.stringifyExactJson(result.error), body);
    assert.deepEqual(calls, [["request", "/api/v1/admin/info"], ["response", 503], ["error", body]]);
    assert.equal(context.response, result.response);
    assert.equal(context.request, result.request);
    assert.equal(context.options.url, "/api/v1/admin/info");
    await assert.rejects(sdk.getApiV1AdminInfo({ client, throwOnError: true }), thrown => {
      assert.deepEqual(thrown, expected);
      return true;
    });
    // An error interceptor's return value is what the caller receives, as with the client.
    client.interceptors.error.use(() => "replaced");
    assert.equal((await sdk.getApiV1AdminInfo({ client })).error, "replaced");
    client.interceptors.error.use(() => 503);
    assert.equal((await sdk.getApiV1AdminInfo({ client })).error, 503);
  });

  test("exact-number request bodies serialize toJSON values like JSON instead of dropping them", async () => {
    const sent = [];
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async request => { sent.push(await request.text()); return Response.json({}); } }));
    const when = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    await sdk.patchApiV1AdminHooksByNameSettings({ client, path: { name: "metrics" }, body: { settings: { when, nested: { toJSON: () => ({ big: 9007199254740993n }) } } } });
    assert.equal(sent.length, 1);
    assert.equal(sent[0], `{"settings":{"when":"${when.toISOString()}","nested":{"big":9007199254740993}}}`);
  });

  test("exact-number request bodies serialize boxed scalars as JSON scalars, not as records", async () => {
    const sent = [];
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async request => { sent.push(await request.text()); return Response.json({}); } }));
    await sdk.patchApiV1AdminHooksByNameSettings({ client, path: { name: "metrics" }, body: { settings: { n: new Number(5), s: new String("ab"), b: new Boolean(false), big: Object(5n) } } });
    assert.equal(sent.length, 1);
    assert.equal(sent[0], '{"settings":{"n":5,"s":"ab","b":false,"big":5}}');
  });

  test("exact JSON unwraps cross-realm boxed scalars in request bodies and direct serialization", async () => {
    class CustomNum extends Number {
      valueOf() { return 7; }
    }
    class CustomStr extends String {
      toString() { return "custom"; }
    }
    const settings = {
      n: runInNewContext("new Number(5)"),
      s: runInNewContext('new String("ok")'),
      b: runInNewContext("new Boolean(true)"),
      forged: { [Symbol.toStringTag]: "Number", kept: true },
      tagged: Object.assign(new Number(5), { [Symbol.toStringTag]: "Custom" }),
      customNum: new CustomNum(5),
      customStr: new CustomStr("original"),
    };
    const expected = '{"n":5,"s":"ok","b":true,"forged":{"kept":true},"tagged":5,"customNum":7,"customStr":"custom"}';
    assert.equal(sdk.stringifyExactJson(settings), expected);
    const sent = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async request => {
        sent.push(await request.text());
        return Response.json({});
      },
    }));
    await sdk.patchApiV1AdminHooksByNameSettings({
      client, path: { name: "metrics" }, body: { settings }, throwOnError: true,
    });
    assert.deepEqual(sent, [`{"settings":${expected}}`]);
  });

  test("exact-number custom body serializers are validated on the wire they produce", async () => {
    let calls = 0;
    const client = createClient(createConfig({ baseUrl: "https://admin.example", fetch: async () => { calls++; return Response.json({}); } }));
    client.setConfig({ bodySerializer: value => JSON.stringify(value).replace('"expires_at":"1"', '"expires_at":1.0') });
    await assert.rejects(sdk.postApiV1AdminKeys({ client, body: { name: "key", expires_at: "1" } }), /integer token/);
    client.setConfig({ bodySerializer: () => ({ name: "key" }) });
    await assert.rejects(sdk.postApiV1AdminKeys({ client, body: { name: "key" } }), /text body serializer/);
    assert.equal(calls, 0);
    client.setConfig({ bodySerializer: value => JSON.stringify(value).replace('"expires_at":"1"', '"expires_at":1') });
    await sdk.postApiV1AdminKeys({ client, body: { name: "key", expires_at: "1" }, throwOnError: true });
    assert.equal(calls, 1);
  });

  test("custom body serializers receive the original nested Date", async () => {
    const when = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    const body = { settings: { when } };
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      bodySerializer: value => {
        assert.equal(value, body);
        return JSON.stringify({ settings: { when: value.settings.when.getTime() } });
      },
      fetch: async request => {
        assert.deepEqual(await request.json(), { settings: { when: when.getTime() } });
        return Response.json({});
      },
    }));
    await sdk.patchApiV1AdminHooksByNameSettings({ client, path: { name: "metrics" }, body, throwOnError: true });
  });

  test("exact-number responses keep prototype-named keys as own data", () => {
    const decoded = parseExactResponse('{"value":1,"__proto__":{"polluted":true},"constructor":2}', { fields: { value: { kind: "integer", format: "uint64" } }, values: {} });
    assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
    assert.equal(Object.hasOwn(decoded, "__proto__"), true);
    assert.equal(decoded.__proto__.polluted, true);
    assert.equal(decoded.constructor, 2);
    assert.equal({}.polluted, undefined);
  });

  test("exact-number union plans take the first matching variant and report the last failure", () => {
    const plan = { fields: { value: { alternatives: [{ kind: "integer", format: "uint64" }, { kind: "count", allowString: true }] } } };
    assert.equal(parseExactResponse('{"value":18446744073709551615}', plan).value, "18446744073709551615");
    assert.equal(parseExactResponse('{"value":-0.5}', plan).value, "-0.5");
    assert.equal(parseExactResponse('{"value":"0.000001"}', plan).value, "0.000001");
    assert.throws(() => parseExactResponse('{"value":0.0000001}', plan), /more than six decimal places/);
    assert.throws(() => parseExactResponse('{"value":true}', plan), /original numeric token/);
  });
}


export function registerAuditRegressions(sdk, { createClient, createConfig }) {
  const clientFor = fetch => createClient(createConfig({ baseUrl: "https://admin.example", fetch }));

  const errorBody = '{"error":{"code":"unavailable","message":"later"},"seq":9007199254740993}';
  const unavailable = () => new Response(errorBody, {
    status: 502, headers: { "Content-Type": "application/json" },
  });

  test("a request interceptor cannot switch exact responses to native JSON parsing", async () => {
    const client = clientFor(async () => new Response('{"config_generation":9007199254740993}', {
      headers: { "Content-Type": "application/json" },
    }));
    let hookCalls = 0;
    client.interceptors.request.use((request, options) => {
      hookCalls++;
      options.parseAs = "json";
      return request;
    });
    const { data } = await sdk.getApiV1AdminInfo({ client, throwOnError: true });
    assert.equal(hookCalls, 1);
    assert.equal(data.config_generation, "9007199254740993");
  });

  test("an SDK request decodes errors while a direct request is suspended at an old response lead", async () => {
    const keepDispatcher = deferred();
    const keeperEntered = deferred();
    const directEntered = deferred();
    const resumeDirect = deferred();
    const response = unavailable();
    const client = clientFor(async () => Response.json({ version: "test" }));
    const hooks = client.interceptors.response;
    const holdDispatcher = async response => {
      keeperEntered.resolve();
      await keepDispatcher.promise;
      return response;
    };
    const use = hooks.use;
    let wrapLead = true;
    hooks.use = function (hook) {
      use.call(this, hook);
      if (hook === holdDispatcher || !wrapLead) return;
      wrapLead = false;
      this._fns[Symbol.iterator] = function* () {
        for (let i = 0; i < this.length; i++) {
          const entry = this[i];
          yield entry === holdDispatcher ? entry : (response, request, options) => {
            const result = entry(response, request, options);
            if (new URL(request.url).pathname !== "/direct") return result;
            directEntered.resolve();
            return resumeDirect.promise.then(() => result);
          };
        }
      };
    };
    hooks.use(holdDispatcher);
    const keeper = sdk.getApiV1AdminInfo({ client, throwOnError: true });
    let direct;
    try {
      await Promise.race([keeperEntered.promise, keeper]);
      direct = client.get({ url: "/direct" });
      assert.equal(await Promise.race([directEntered.promise.then(() => true), direct]), true);
      // Replace the array without advancing the direct request's old iterator.
      hooks.clear();
      let hookCalls = 0;
      hooks.use(next => {
        hookCalls++;
        return next;
      });
      const result = await sdk.getApiV1AdminInfo({ client, fetch: async () => response });
      assert.equal(result.response, response);
      assert.equal(result.response.status, 502);
      assert.deepEqual(result.error, sdk.parseExactJson(errorBody));
      assert.equal(hookCalls, 1);
    } finally {
      resumeDirect.resolve();
      keepDispatcher.resolve();
      await Promise.allSettled([direct, keeper]);
    }
    await Promise.all([direct, keeper]);
  });

  for (const policy of [false, true, undefined]) {
    test(`a request interceptor cannot change the captured HTTP throw policy (${policy})`, async () => {
      const response = unavailable();
      const client = clientFor(async () => response);
      client.interceptors.request.use((request, options) => {
        options.throwOnError = !policy;
        return request;
      });
      const call = sdk.getApiV1AdminInfo({ client, ...(policy === undefined ? {} : { throwOnError: policy }) });
      const expected = sdk.parseExactJson(errorBody);
      if (policy) {
        await assert.rejects(call, error => {
          assert.deepEqual(error, expected);
          return true;
        });
      } else {
        const result = await call;
        assert.equal(result.response, response);
        assert.deepEqual(result.error, expected);
      }
    });
  }

  test("clearing and re-registering request interceptors mid-call preserves the captured HTTP throw policy", async () => {
    const response = unavailable();
    let releaseAuth;
    const authPending = new Promise(resolve => { releaseAuth = resolve; });
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      auth: async () => {
        await authPending;
        return "test-token";
      },
      fetch: async () => response,
    }));
    const call = sdk.getApiV1AdminInfo({ client, throwOnError: false });
    let hookCalls = 0;
    client.interceptors.request.clear();
    client.interceptors.request.use((request, options) => {
      hookCalls++;
      options.throwOnError = true;
      return request;
    });
    releaseAuth();
    const result = await call;
    assert.equal(hookCalls, 1);
    assert.equal(result.response, response);
    assert.deepEqual(result.error, sdk.parseExactJson(errorBody));
  });

  test("client auth option sends Authorization Bearer on authenticated operations and omits it on public operations", async () => {
    const seen = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      auth: () => "test-token",
      fetch: async request => {
        seen.push({
          path: new URL(request.url).pathname,
          hasAuth: request.headers.has("Authorization"),
          auth: request.headers.get("Authorization"),
        });
        if (request.url.endsWith("/healthz")) return new Response("ok", { headers: { "content-type": "text/plain" } });
        return Response.json({ version: "1.6.0", config_generation: 1 });
      },
    }));
    await sdk.getApiV1AdminInfo({ client, throwOnError: true });
    await sdk.getHealthz({ client, throwOnError: true });
    assert.deepEqual(seen, [
      { path: "/api/v1/admin/info", hasAuth: true, auth: "Bearer test-token" },
      { path: "/healthz", hasAuth: false, auth: null },
    ]);
  });

  test("exact decoding honors responseValidator and responseTransformer set by a request interceptor", async () => {
    const exactOkBody = '{"version":"1.6.0","api_revision":1,"config_generation":9007199254740993,"incarnation":null,"config_digest":null,"started_at_ms":null,"readiness":{"ready":true,"reasons":[]},"build":{"auth_modules":[]},"crypto":{"validated_mode":false,"validation":null},"warnings":[]}';
    const rejection = new Error("rejected by interceptor validator");
    const rejectClient = clientFor(async () => new Response(exactOkBody, {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    rejectClient.interceptors.request.use((request, options) => {
      options.responseValidator = async data => {
        assert.equal(data.config_generation, "9007199254740993");
        throw rejection;
      };
      return request;
    });
    await assert.rejects(sdk.getApiV1AdminInfo({ client: rejectClient }), error => error === rejection);

    const transformClient = clientFor(async () => new Response(exactOkBody, {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    transformClient.interceptors.request.use((request, options) => {
      options.responseTransformer = async data => ({ ...data, transformed: data.config_generation });
      return request;
    });
    const transformed = await sdk.getApiV1AdminInfo({ client: transformClient, throwOnError: true });
    assert.equal(transformed.data.transformed, "9007199254740993");
  });

  for (const throwOnError of [false, true]) {
    test(`interceptor-selected fetch preserves exact HTTP 502 decoding (throwOnError=${throwOnError})`, async () => {
      const response = unavailable();
      const client = clientFor(() => assert.fail("the interceptor replaced this fetch"));
      client.interceptors.request.use((request, options) => {
        options.fetch = async () => response;
        return request;
      });
      const call = sdk.getApiV1AdminInfo({ client, throwOnError });
      const expected = sdk.parseExactJson(errorBody);
      if (throwOnError) {
        await assert.rejects(call, error => {
          assert.deepEqual(error, expected);
          return true;
        });
      } else {
        const result = await call;
        assert.equal(result.response, response);
        assert.deepEqual(result.error, expected);
      }
    });

    test(`interceptor-wrapped fetch propagates network rejection (throwOnError=${throwOnError})`, async () => {
      const failure = new Error("network disconnected");
      const client = clientFor(async () => { throw failure; });
      client.interceptors.request.use((request, options) => {
        const originalFetch = options.fetch;
        options.fetch = request => originalFetch(request);
        return request;
      });
      await assert.rejects(sdk.getApiV1AdminInfo({ client, throwOnError }), error => error === failure);
    });
  }

  test("generated JSON content type survives undefined headers and honors explicit deletion", async () => {
    for (const [headers, contentType] of [
      [{ "Content-Type": undefined }, "application/json"],
      [{ "content-type": undefined }, "application/json"],
      [{ "Content-Type": null }, "text/plain;charset=UTF-8"],
      [{ "content-type": null }, "text/plain;charset=UTF-8"],
      [new Headers({ "Content-Type": "application/custom+json" }), "application/custom+json"],
      [[["content-type", "application/custom+json"]], "application/custom+json"],
    ]) {
      let sentContentType;
      const client = clientFor(async request => {
        sentContentType = request.headers.get("content-type");
        return Response.json({});
      });
      await sdk.postApiV1AdminKeys({ client, headers, body: { name: "key" }, throwOnError: true });
      assert.equal(sentContentType, contentType);
    }
  });

  test("generated mutations invoke an overridden client method with its original receiver", async () => {
    const denied = new Error("config writes disabled");
    let attempts = 0;
    const client = clientFor(() => assert.fail("read-only client must never fetch"));
    client.post = function (options) {
      assert.equal(this, client);
      assert.equal(options.url, "/api/v1/admin/config/apply");
      attempts++;
      return Promise.reject(denied);
    };
    await assert.rejects(sdk.postApiV1AdminConfigApply({ client, body: {} }), error => error === denied);
    assert.equal(attempts, 1);
  });

  test("an explicit per-call fetch overrides the configured transport", async () => {
    let configuredCalls = 0;
    const client = clientFor(async () => {
      configuredCalls++;
      return Response.json({ version: "1.6.0" });
    });
    const result = await sdk.getApiV1AdminInfo({
      client, fetch: async () => Response.json({ version: "1.6.1" }),
    });
    assert.equal(result.data.version, "1.6.1");
    assert.equal(configuredCalls, 0);
  });

  test("required JSON success rejects empty, whitespace-only and zero-length bodies", async () => {
    for (const response of [
      new Response(null, { headers: { "Content-Length": "0" } }),
      new Response(""),
      new Response(" \t\n"),
    ]) {
      const client = clientFor(async () => response);
      await assert.rejects(sdk.getApiV1AdminInfo({
        client, responseValidator: () => assert.fail("missing JSON cannot be validated"),
      }), /GET \/api\/v1\/admin\/info.*empty JSON body.*HTTP 200/);
    }
  });

  test("the OpenAPI document rejects a numeric JSON root", async () => {
    const client = clientFor(async () => Response.json(123));
    await assert.rejects(sdk.getApiV1AdminOpenapiJson({ client }), err => {
      assert.ok(err instanceof sdk.ResponseDecodeError);
      assert.equal(err.name, "ResponseDecodeError");
      assert.equal(err.status, 200);
      assert.equal(err.body, "123");
      assert.equal(err.message, "GET /api/v1/admin/openapi.json expected a JSON object (HTTP 200)");
      assert.ok(err.cause instanceof TypeError);
      return true;
    });
  });

  test("2xx decode failures throw ResponseDecodeError with status, raw body, and cause", async () => {
    const malformedBody = '{"id":"vk_1","secret":"bb_live_onetime_secret_s3",';
    const malformedClient = clientFor(async () => new Response(malformedBody, {
      status: 201, headers: { "content-type": "application/json" },
    }));
    await assert.rejects(sdk.postApiV1AdminKeys({ client: malformedClient, body: { label: "s3" } }), err => {
      assert.ok(err instanceof sdk.ResponseDecodeError);
      assert.equal(err.name, "ResponseDecodeError");
      assert.equal(err.status, 201);
      assert.equal(err.body, malformedBody);
      assert.ok(err.body.includes("bb_live_onetime_secret_s3"));
      assert.ok(err.cause instanceof SyntaxError);
      return true;
    });

    const invalidExactBody = '{"id":"vk_2","secret":"bb_live_onetime_secret_s3_exact","created_at":1.5}';
    const invalidExactClient = clientFor(async () => new Response(invalidExactBody, {
      status: 201, headers: { "content-type": "application/json" },
    }));
    await assert.rejects(sdk.postApiV1AdminKeys({ client: invalidExactClient, body: { label: "s3-exact" } }), err => {
      assert.ok(err instanceof sdk.ResponseDecodeError);
      assert.equal(err.status, 201);
      assert.equal(err.body, invalidExactBody);
      assert.ok(err.body.includes("bb_live_onetime_secret_s3_exact"));
      assert.ok(err.cause instanceof Error);
      return true;
    });

    const emptyClient = clientFor(async () => new Response("  ", {
      status: 200, headers: { "content-type": "application/json" },
    }));
    await assert.rejects(sdk.getApiV1AdminInfo({ client: emptyClient }), err => {
      assert.ok(err instanceof sdk.ResponseDecodeError);
      assert.equal(err.status, 200);
      assert.equal(err.body, "  ");
      assert.ok(err.cause instanceof SyntaxError);
      return true;
    });
  });

  test("results keep request non-enumerable so inspect, Object.keys, and JSON.stringify do not leak bearer tokens", async () => {
    const token = "super-secret-admin-token-s4";
    const makeClient = fetch => createClient(createConfig({
      baseUrl: "https://admin.example",
      headers: { Authorization: `Bearer ${token}` },
      fetch,
    }));

    const cases = [
      ["200 JSON", () => sdk.getApiV1AdminInfo({
        client: makeClient(async () => Response.json({ version: "1.6.0", api_revision: 1 })),
      })],
      ["200 plain text", () => sdk.getHealthz({
        client: makeClient(async () => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } })),
      })],
      ["204 bodyless", () => sdk.deleteApiV1AdminKeysById({
        client: makeClient(async () => new Response(null, { status: 204 })),
        path: { id: "vk_1" },
      })],
      ["200 stream", () => sdk.getApiV1AdminAuditStream({
        client: makeClient(async () => new Response(new ReadableStream({ start(c) { c.close(); } }), {
          status: 200, headers: { "content-type": "text/event-stream" },
        })),
      })],
      ["500 error", () => sdk.getApiV1AdminInfo({
        client: makeClient(async () => Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 })),
        throwOnError: false,
      })],
    ];

    for (const [label, run] of cases) {
      const result = await run();
      assert.equal(Object.keys(result).includes("request"), false, `${label}: request must not be enumerable`);
      assert.equal(Object.prototype.propertyIsEnumerable.call(result, "request"), false, `${label}: propertyIsEnumerable must be false`);
      assert.equal(inspect(result).includes(token), false, `${label}: util.inspect must not contain bearer token`);
      assert.equal(JSON.stringify(result).includes(token), false, `${label}: JSON.stringify must not contain bearer token`);
      assert.ok(result.request instanceof Request, `${label}: result.request must still be directly accessible`);
      assert.equal(result.request.headers.get("authorization"), `Bearer ${token}`, `${label}: direct result.request retains Authorization header`);
    }
  });

  test("exact JSON limits nesting in the fast parser and the fallback", () => {
    const nested = "[".repeat(50_000) + "1" + "]".repeat(50_000);
    for (const text of [nested, `{"a":0,"a":0,"nested":${nested}}`]) {
      for (const decode of [sdk.parseExactJson, value => parseExactResponse(value, {})]) {
        assert.throws(() => decode(text), { name: "SyntaxError", message: "JSON nesting depth exceeds limit" });
      }
    }
    const quoted = JSON.stringify("[".repeat(50_000) + '\\"' + "}".repeat(50_000));
    assert.doesNotThrow(() => sdk.parseExactJson(`{"a":0,"a":0,"quoted":${quoted}}`));
    assert.doesNotThrow(() => sdk.parseExactJson("[".repeat(1024) + "0" + "]".repeat(1024)));
  });

  test("long numeric tokens retain their spelling through typed, opaque and fallback decoding", () => {
    const token = "9007199254740993";
    for (const prefix of ["", '"duplicate":0,"duplicate":0,']) {
      const text = `{${prefix}"typed":${token},"opaque":${token}e+2,"padding":"${"x".repeat(100_000)}"}`;
      const { typed, opaque } = parseExactResponse(text, { fields: { typed: { kind: "integer" }, opaque: { raw: true } } });
      assert.equal(typed, token);
      assert.equal(opaque.value, `${token}e+2`);
      assert.equal(sdk.parseExactJson(text).typed.value, token);
    }
  });

  test("cached exact numeric strings do not retain large response texts in V8", () => {
    execFileSync(process.execPath, ["--expose-gc", "-e", `
      const assert = require("node:assert/strict");
      const { parseExactResponse } = require(process.argv[1]);
      const plan = { fields: { typed: { kind: "integer" }, opaque: { raw: true } } };
      // Warm the parser before measuring. Each retained token comes from a different
      // response so one shared backing string cannot hide the retention.
      parseExactResponse('{"typed":9007199254740993}', plan);
      gc();
      const before = process.memoryUsage().heapUsed;
      const kept = Array.from({ length: 10 }, (_, i) => {
        const input = " ".repeat(4 * 1024 * 1024) + '{"typed":900719925474099' + i +
          ',"opaque":900719925474099' + i + '}';
        const decoded = parseExactResponse(input, plan);
        return [decoded.typed, decoded.opaque.value];
      });
      gc();
      const retained = process.memoryUsage().heapUsed - before;
      assert.deepEqual(kept[3], ["9007199254740993", "9007199254740993"]);
      assert(retained < 20 * 1024 * 1024, "Retained response text: " + retained + " bytes");
    `, require.resolve("../dist/runtime-exact.gen.js")]);
  });

  test("instance_edit headers are checked against the serialized body before fetch", async () => {
    const edit = { instance_edit: { kind: "hook", id: "h", target_revision: "1", edit: {} } };
    const sent = [];
    const client = clientFor(async request => {
      sent.push(await request.json());
      return Response.json({});
    });
    let calls = 0;
    const body = { toJSON() { calls++; return edit; } };
    await assert.rejects(sdk.putApiV1AdminConfigSettings({ client, body }), /If-Match and Idempotency-Key/);
    assert.equal(calls, 1);

    client.setConfig({ bodySerializer: () => { calls++; return JSON.stringify(edit); } });
    await assert.rejects(sdk.putApiV1AdminConfigSettings({ client, body: {} }), /If-Match and Idempotency-Key/);
    assert.equal(calls, 2);
    assert.deepEqual(sent, []);

    client.setConfig({ bodySerializer: () => { calls++; return '{"limits":{}}'; } });
    await sdk.putApiV1AdminConfigSettings({ client, body: edit });
    assert.equal(calls, 3);
    assert.deepEqual(sent, [{ limits: {} }]);
  });

  test("toJSON runs once with the property key, even when returning itself or another hooked object", async () => {
    const keys = [];
    const child = { toJSON(key) { keys.push(key); return 9007199254740993n; } };
    const same = { child, toJSON(key) { keys.push(key); return this; } };
    const replacement = { child, toJSON() { assert.fail("replacement hook must not run"); } };
    const body = { toJSON(key) {
      keys.push(key);
      return { settings: { same, items: [{ toJSON(index) { keys.push(index); return replacement; } }] } };
    } };
    const expected = '{"settings":{"same":{"child":9007199254740993},"items":[{"child":9007199254740993}]}}';
    assert.equal(sdk.stringifyExactJson(body), expected);
    assert.deepEqual(keys.splice(0), ["", "same", "child", "0", "child"]);
    const client = clientFor(async request => {
      assert.equal(await request.text(), expected);
      return Response.json({});
    });
    await sdk.patchApiV1AdminHooksByNameSettings({ client, body, path: { name: "metrics" } });
    assert.deepEqual(keys, ["", "same", "child", "0", "child"]);
    assert.equal(sdk.stringifyExactJson({ array: Object.assign([], { toJSON: key => key }) }), '{"array":"array"}');
  });

  for (const useOriginalClear of [false, true]) {
    test(`nested SDK errors stay exact after a response hook calls ${useOriginalClear ? "a saved clear method" : "clear"}`, async () => {
      const body = '{"seq":9007199254740993}';
      const expected = sdk.parseExactJson(body);
      let fetches = 0;
      const client = clientFor(async () => ++fetches === 1
        ? Response.json({ version: "test" })
        : new Response(body, { status: 503, headers: { "Content-Type": "application/json" } }));
      const hooks = client.interceptors.response;
      const { clear, use } = hooks;
      const seen = [];
      client.interceptors.error.use(error => {
        seen.push(error);
        return error;
      });
      let nested;
      hooks.use(async response => {
        if (useOriginalClear) clear.call(hooks);
        else {
          hooks.clear();
          assert.equal(hooks._fns.length, 1, "clear preserves the active dispatcher");
        }
        nested = await sdk.getApiV1AdminInfo({ client });
        return response;
      });

      const result = await sdk.getApiV1AdminInfo({ client, throwOnError: true });
      assert.equal(result.data.version, "test");
      assert.equal(nested.response.status, 503);
      assert.deepEqual(nested.error, expected);
      assert.deepEqual(seen, [expected]);
      assert.deepEqual(hooks._fns, []);
      assert.equal(hooks.clear, clear);
      assert.equal(hooks.use, use);
    });
  }

  for (const throwOnError of [false, true]) {
    test(`a saved clear before response traversal rejects an error parsed without exact decoding (throwOnError=${throwOnError})`, async () => {
      const response = new Response('{"seq":9007199254740993}', { status: 503 });
      const client = clientFor(() => {
        queueMicrotask(() => queueMicrotask(() => clear.call(hooks)));
        return Promise.resolve(response);
      });
      const hooks = client.interceptors.response;
      const { clear } = hooks;
      hooks.use(() => assert.fail("the saved clear must run before traversal"));

      await assert.rejects(sdk.getApiV1AdminInfo({ client, throwOnError }), {
        name: "TypeError",
        message: /consumed an error response before exact decoding \(HTTP 503\)/,
      });
      assert.equal(response.bodyUsed, true);
      assert.deepEqual(hooks._fns, []);
    });
  }

  test("facade response replacement reaches native error interceptors with exact tokens and identity", async () => {
    let cancelled = 0;
    const original = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 503 });
    let reads = 0;
    const chunks = [new TextEncoder().encode('{"seq":9007199254740995,"scale":1.0}')];
    const replacement = new Response(new ReadableStream({
      pull(controller) {
        if (chunks.length) { reads++; controller.enqueue(chunks.shift()); }
        else controller.close();
      },
    }), { status: 502, headers: { "X-Replaced": "yes" } });
    replacement.clone = () => assert.fail("error response must never be cloned");
    const base = clientFor(async () => original);
    const replace = response => {
      assert.equal(response, original);
      return replacement;
    };
    const expected = sdk.parseExactJson('{"seq":9007199254740995,"scale":1.0}');
    let intercepted = 0;
    base.interceptors.error.use((error, response) => {
      intercepted++;
      assert.deepEqual(error, expected);
      assert.equal(response, replacement);
      return error;
    });
    const { use, eject } = base.interceptors.response;
    const facade = {
      getConfig: base.getConfig,
      async get(options) {
        use.call(base.interceptors.response, replace);
        try { return await base.get(options); } finally { eject.call(base.interceptors.response, replace); }
      },
      interceptors: { response: { use: use.bind(base.interceptors.response), eject: eject.bind(base.interceptors.response) } },
    };
    const result = await sdk.getApiV1AdminInfo({ client: facade });
    assert.deepEqual(result.error, expected);
    assert.equal(result.response, replacement);
    assert.equal(result.response.headers.get("X-Replaced"), "yes");
    assert.equal(cancelled, 1);
    assert.equal(replacement.bodyUsed, true);
    assert.equal(intercepted, 1);
    assert.equal(reads, 1);
  });

  for (const kind of ["direct client", "direct client with pre-bound native use", "facade", "underlying client of a facade", "underlying client with cross-realm hooks"]) {
    test(`a response hook queued between fetch resolution and traversal gets exact decoding on a ${kind}`, async () => {
      let cancelled = 0;
      const original = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 503 });
      const replacement = new Response('{"seq":9007199254740995}', { status: 502, headers: { "Content-Type": "application/json" } });
      const replace = response => {
        assert.equal(response, original);
        assert.equal(Object.hasOwn(response, "text"), false);
        return replacement;
      };
      const base = clientFor(() => {
        queueMicrotask(() => queueMicrotask(() => {
          if (nativeUse) nativeUse(replace);
          else hooks.use(replace);
        }));
        return Promise.resolve(original);
      });
      const client = kind.startsWith("direct client") ? base : responseHookFacade(base);
      const underlying = base.interceptors.response;
      const hooks = kind.startsWith("underlying") ? underlying : client.interceptors.response;
      const nativeUse = kind === "direct client with pre-bound native use" ? hooks.use.bind(hooks) : undefined;
      if (kind === "underlying client with cross-realm hooks") {
        underlying._fns = runInNewContext(`
          Object.defineProperty(Array.prototype, "indexOf", { writable: false, configurable: false });
          [];
        `);
        const facadeHooks = client.interceptors.response;
        assert.equal(sdk.EXACT_RESPONSE_INTERCEPTORS, Symbol.for("busbar.exactResponseInterceptors"));
        facadeHooks[sdk.EXACT_RESPONSE_INTERCEPTORS] = underlying;
        const exists = facadeHooks.exists;
        const indexOf = Array.prototype.indexOf;
        let probed = false;
        facadeHooks.exists = hook => {
          probed ||= Array.prototype.indexOf !== indexOf;
          return exists(hook);
        };
        base.interceptors.error.use(error => {
          assert.equal(probed, false);
          return error;
        });
      }
      const originalUse = hooks.use;
      const expected = sdk.parseExactJson('{"seq":9007199254740995}');
      let intercepted = 0;
      base.interceptors.error.use((error, response) => {
        intercepted++;
        assert.deepEqual(error, expected);
        assert.equal(response, replacement);
        return error;
      });
      try {
        const result = await sdk.getApiV1AdminInfo({ client });
        assert.equal(result.response, replacement);
        assert.deepEqual(result.error, expected);
        assert.equal(intercepted, 1);
        assert.equal(cancelled, 1);
        assert.equal(hooks.use, originalUse);
      } finally {
        hooks.eject(replace);
      }
    });
  }

  test("a late response hook on a facade without _fns still gets exact error decoding", async () => {
    const started = deferred();
    const fetchGate = deferred();
    let cancelled = 0;
    const original = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 503 });
    const replacement = new Response('{"seq":9007199254740995}', { status: 502, headers: { "Content-Type": "application/json" } });
    const base = clientFor(async () => {
      started.resolve();
      await fetchGate.promise;
      return original;
    });
    const hooks = base.interceptors.response;
    const replace = response => {
      assert.equal(response, original);
      assert.equal(Object.hasOwn(response, "text"), false);
      return replacement;
    };
    const request = sdk.getApiV1AdminInfo({ client: responseHookFacade(base) });
    const outcome = Promise.allSettled([request]);
    try {
      await Promise.race([started.promise, request]);
      hooks.use(replace);
      fetchGate.resolve();
      const result = await request;
      assert.equal(result.response, replacement);
      assert.deepEqual(result.error, sdk.parseExactJson('{"seq":9007199254740995}'));
      assert.equal(cancelled, 1);
    } finally {
      fetchGate.resolve();
      await outcome;
      hooks.eject(replace);
    }
    assert.equal(hooks._fns.length, 0);
  });

  test("admin info error decoding honors the response media type", async () => {
    const body = '{"message":"upstream unavailable"}';
    for (const [media, expected] of [
      ["text/plain", body],
      ["text/html; charset=utf-8", body],
      [undefined, { message: "upstream unavailable" }],
      ["application/json", { message: "upstream unavailable" }],
      ["Application/Problem+Json; charset=utf-8", { message: "upstream unavailable" }],
    ]) {
      const client = clientFor(async () => {
        const response = new Response(body, { status: 502 });
        if (media) response.headers.set("Content-Type", media);
        else response.headers.delete("Content-Type");
        return response;
      });
      client.interceptors.error.use(error => {
        assert.deepEqual(error, expected);
        return error;
      });
      const result = await sdk.getApiV1AdminInfo({ client });
      assert.equal(result.response.status, 502);
      assert.deepEqual(result.error, expected);
    }
  });

  for (const [configured, override, placeholder] of [
    [false, false, false], [false, true, false], [true, undefined, false], [true, false, false],
    [true, false, true], [false, true, true], [true, undefined, true],
  ]) {
    test(`unread custom-client HTTP 502 honors throwOnError (config: ${configured}, call: ${override}, placeholder: ${placeholder})`, async () => {
      const body = '{"message":"upstream unavailable","seq":9007199254740993}';
      const response = new Response(body, { status: 502, headers: { "Content-Type": "application/json" } });
      const base = clientFor(async () => response);
      base.setConfig({ throwOnError: configured });
      const hooks = base.interceptors.response;
      let called = false;
      hooks.use(value => {
        called = true;
        return value;
      });
      const client = {
        getConfig: base.getConfig,
        interceptors: { response: hooks },
        async get(options) {
          const request = new Request("https://admin.example/api/v1/admin/info");
          let final = await options.fetch(request);
          for (const hook of hooks._fns) final = await hook(final, request, options);
          assert.equal(final.bodyUsed, false);
          assert.equal(Object.hasOwn(final, "text"), true);
          return { request, response: final, ...(placeholder ? { error: {} } : {}) };
        },
      };
      const expected = sdk.parseExactJson(body);
      const options = { client, ...(override === undefined ? {} : { throwOnError: override }) };
      if (override ?? configured) {
        await assert.rejects(sdk.getApiV1AdminInfo(options), error => {
          assert.deepEqual(error, expected);
          return true;
        });
        assert.equal(called, true);
        assert.equal(Object.hasOwn(response, "text"), false);
        return;
      }
      const result = await sdk.getApiV1AdminInfo(options);
      assert.equal(called, true);
      assert.equal(result.response, response);
      assert.equal(Object.hasOwn(result.response, "text"), false);
      assert.deepEqual(result.error, expected);
    });
  }

  test("an unread custom-client HTTP 502 uses the throwOnError policy captured at call entry", async () => {
    const body = '{"seq":9007199254740993}';
    const response = new Response(body, { status: 502, headers: { "Content-Type": "application/json" } });
    const started = deferred();
    const fetchGate = deferred();
    const base = clientFor(async () => {
      started.resolve();
      await fetchGate.promise;
      return response;
    });
    const client = {
      getConfig: base.getConfig,
      setConfig: base.setConfig,
      async get(options) {
        const request = new Request("https://admin.example/api/v1/admin/info");
        const final = await options.fetch(request);
        assert.equal(final.bodyUsed, false);
        return { request, response: final };
      },
    };
    assert.equal(client.getConfig().throwOnError, undefined);
    const pending = sdk.getApiV1AdminInfo({ client });
    try {
      await Promise.race([started.promise, pending]);
      client.setConfig({ throwOnError: true });
    } finally {
      fetchGate.resolve();
    }
    const result = await pending;
    assert.equal(result.response, response);
    assert.deepEqual(result.error, sdk.parseExactJson(body));
  });

  test("custom clients without response interceptors can return unread errors", async () => {
    const body = '{"seq":9007199254740993}';
    for (const mediaType of ["application/problem+json", "text/plain"]) {
      const response = new Response(body, { status: 502, headers: { "Content-Type": mediaType } });
      const base = clientFor(async () => response);
      const client = {
        getConfig: base.getConfig,
        async get(options) {
          const request = new Request("https://admin.example/api/v1/admin/info");
          const final = await options.fetch(request);
          assert.equal(final.bodyUsed, false);
          assert.equal(Object.hasOwn(final, "text"), true);
          return { request, response: final };
        },
      };
      const result = await sdk.getApiV1AdminInfo({ client });
      assert.equal(result.response, response);
      assert.equal(Object.hasOwn(response, "text"), false);
      assert.deepEqual(result.error, mediaType === "text/plain" ? body : sdk.parseExactJson(body));
    }
  });

  for (const throwOnError of [false, true]) {
    test(`a custom client without response interceptors rejects an error read through json() (throwOnError: ${throwOnError})`, async () => {
      const response = new Response('{"seq":9007199254740993}', {
        status: 502, headers: { "Content-Type": "application/json" },
      });
      const client = {
        getConfig: clientFor(async () => response).getConfig,
        async get(options) {
          const request = new Request("https://admin.example/api/v1/admin/info");
          const final = await options.fetch(request);
          const error = await final.json();
          if (options.throwOnError) throw error;
          return { request, response: final, error };
        },
      };
      await assert.rejects(sdk.getApiV1AdminInfo({ client, throwOnError }), {
        name: "TypeError", message: /consumed an error response before exact decoding \(HTTP 502\)/,
      });
      assert.equal(response.bodyUsed, true);
    });
  }

  test("non-object JSON errors reach error interceptors and callers as plain text", async () => {
    for (const body of ["true", "123", "null", "[]", '"message"']) {
      const client = clientFor(async () => new Response(body, { status: 502, headers: { "Content-Type": "application/json" } }));
      client.interceptors.error.use(error => {
        assert.equal(error, body);
        return error;
      });
      const result = await sdk.getApiV1AdminInfo({ client });
      assert.equal(result.response.status, 502);
      assert.equal(result.error, body);
    }
  });

  test("plain-text errors skip the JSON nesting scan", async () => {
    const body = "upstream unavailable " + "[".repeat(1025);
    const client = clientFor(async () => new Response(body, { status: 502 }));
    const result = await sdk.getApiV1AdminInfo({ client });
    assert.equal(result.response.status, 502);
    assert.equal(result.error, body);
  });

  test("error streams over the byte limit are cancelled before running error interceptors", async () => {
    let cancelled;
    const chunk = new Uint8Array(8 * 1024 * 1024);
    const response = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(chunk); },
      cancel(reason) { cancelled = reason; },
    }), { status: 502 });
    response.clone = () => assert.fail("error response must never be cloned");
    const client = clientFor(async () => response);
    client.interceptors.error.use(() => assert.fail("oversized body was not decoded"));
    await assert.rejects(sdk.getApiV1AdminInfo({ client }), /HTTP 502.*exceeds.*bytes/);
    assert.match(cancelled.message, /exceeds.*bytes/);
  });

  test("an unreadable error body reports its HTTP status and preserves the read failure", async () => {
    const broken = new Error("stream disconnected");
    const client = clientFor(async () => new Response(new ReadableStream({
      start(controller) { controller.error(broken); },
    }), { status: 503 }));
    await assert.rejects(sdk.getApiV1AdminInfo({ client }), error => {
      assert.match(error.message, /HTTP 503/);
      assert.equal(error.cause, broken);
      return true;
    });
  });

  test("large JSON error bodies use the fast parser without triggering lossless-json cons-string blowup", async () => {
    const payload = "x".repeat(4 * 1024 * 1024);
    for (const wire of [
      `{"error":{"code":"invalid_request","message":"${payload}"}}`,
      `{"error":{"code":"first","message":"old"},"error":{"code":"invalid_request","message":"${payload}"},"seq":9007199254740993}`,
    ]) {
      const client = clientFor(async () => new Response(wire, {
        status: 500, headers: { "content-type": "application/json" },
      }));
      const result = await sdk.getApiV1AdminInfo({ client });
      assert.equal(result.response.status, 500);
      assert.equal(result.error.error.code, "invalid_request");
      assert.equal(result.error.error.message.length, payload.length);
    }
  });

  test("fallback parser rejects oversized string tokens on malformed or duplicate-key inputs", async () => {
    const payload = "x".repeat(3 * 1024 * 1024);
    assert.throws(
      () => parseExactResponse(`{"a":"${payload}","x":1,"x":1}`, {}),
      { name: "RangeError", message: /fallback parser limit/ },
    );
    assert.throws(
      () => parseExactResponse(`{"a":"${payload}","count":1.0000001}`, { fields: { count: { kind: "count" } } }),
      { name: "RangeError", message: /more than six decimal places/ },
    );
    assert.throws(
      () => sdk.parseExactJson(`{"a":"${payload}","x":1,"x":2}`),
      { name: "RangeError", message: /fallback parser limit/ },
    );
    // Malformed JSON error bodies stay plain text past the fallback parser limit, as small ones do.
    for (const body of [`{"error":"${payload}",`, `{"error":"${payload}`, `{"error":"short",`]) {
      const client = clientFor(async () => new Response(body, {
        status: 500, headers: { "content-type": "application/json" },
      }));
      const result = await sdk.getApiV1AdminInfo({ client });
      assert.equal(result.response.status, 500);
      assert.equal(result.error, body);
    }
  });

  test("undeclared 2xx statuses decode single-plan JSON or fail cleanly without returning raw text", async () => {
    let validated;
    const singlePlanClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response('{"applied":true,"config_version":12,"configured":false,"modules":[]}', {
        status: 202, headers: { "content-type": "application/json" },
      }),
      responseValidator: async data => { validated = data; },
      responseTransformer: async data => ({ ...data, transformed: true }),
    }));
    const updated = await sdk.putApiV1AdminAdminAuth({
      client: singlePlanClient,
      body: { admin_auth: { mode: "disabled" } },
      throwOnError: true,
    });
    assert.equal(validated.config_version, "12");
    assert.equal(updated.data.config_version, "12");
    assert.equal(updated.data.transformed, true);

    const multi2xxClient = clientFor(async () => new Response('{"name":"g"}', {
      status: 202, headers: { "content-type": "application/json" },
    }));
    await assert.rejects(
      sdk.postApiV1AdminGroups({ client: multi2xxClient, body: { name: "g" } }),
      { name: "TypeError", message: /unexpected HTTP 202/ },
    );

    const bodylessClient = clientFor(async () => new Response("{}", {
      status: 200, headers: { "content-type": "application/json" },
    }));
    await assert.rejects(
      sdk.deleteApiV1AdminKeysById({ client: bodylessClient, path: { id: "k" } }),
      { name: "TypeError", message: /unexpected HTTP 200/ },
    );

    const textClient = clientFor(async () => new Response('{"ok":true}', {
      status: 202, headers: { "content-type": "application/json" },
    }));
    await assert.rejects(
      sdk.getHealthz({ client: textClient }),
      { name: "TypeError", message: /unexpected HTTP 202/ },
    );

    const emptyOpClient = clientFor(async () => new Response("{}", {
      status: 200, headers: { "content-type": "application/json" },
    }));
    await assert.rejects(
      requestWithPlan(emptyOpClient, { responses: {} }),
      { name: "TypeError", message: /unexpected HTTP 200/ },
    );
  });

  for (const kind of ["direct client", "forwarding facade"]) {
    test(`${kind} SDK calls never define own Symbol.iterator on the response hook array`, async () => {
      const base = clientFor(async () => Response.json({ version: "1.6.0" }));
      const client = kind === "direct client" ? base : responseHookFacade(base);
      const hooks = base.interceptors.response;
      const rawBefore = hooks._fns;
      let sawRawIteratorDuringHook = false;
      const seen = [];
      const observer = response => {
        sawRawIteratorDuringHook = Object.hasOwn(rawWithObserver, Symbol.iterator);
        seen.push(response.status);
        return response;
      };
      client.interceptors.response.use(observer);
      const rawWithObserver = hooks._fns;
      assert.equal(Object.hasOwn(rawWithObserver, Symbol.iterator), false);
      const result = await sdk.getApiV1AdminInfo({ client, throwOnError: true });
      assert.equal(result.data.version, "1.6.0");
      assert.deepEqual(seen, [200]);
      assert.equal(sawRawIteratorDuringHook, false);
      assert.equal(Object.hasOwn(rawBefore, Symbol.iterator), false);
      assert.equal(Object.hasOwn(rawWithObserver, Symbol.iterator), false);
      assert.equal(Object.hasOwn(hooks._fns, Symbol.iterator), false);
      assert.equal(Object.getPrototypeOf(hooks._fns), Array.prototype);
      assert.deepEqual(hooks._fns, [observer]);
    });
  }

  test("instance_edit accepts cross-realm Headers and ignores undefined header overrides", async () => {
    const headers = runInNewContext(`
      class Headers {
        get [Symbol.toStringTag]() { return "Headers"; }
        forEach(fn) { values.forEach(fn); }
      }
      new Headers();
    `, { values: new Headers({ "If-Match": '"8"', "Idempotency-Key": "k1" }) });
    const seen = [];
    const client = createClient(createConfig({
      baseUrl: "https://admin.example",
      headers: { "If-Match": '"7"' },
      fetch: async request => {
        seen.push([request.headers.get("If-Match"), request.headers.get("Idempotency-Key")]);
        return Response.json({ applied: true, config_version: 9, settings: {}, reload_to_apply: [] });
      },
    }));
    const body = { instance_edit: { kind: "hook", id: "h", target_revision: "1", edit: {} } };
    const edit = headers => sdk.putApiV1AdminConfigSettings({ client, body, headers, throwOnError: true });
    await edit(headers);
    await edit({ "If-Match": undefined, "Idempotency-Key": "k2" });
    await assert.rejects(edit({ "If-Match": null, "Idempotency-Key": "k3" }), /If-Match and Idempotency-Key/);
    assert.deepEqual(seen, [['"8"', "k1"], ['"7"', "k2"]]);
  });

  test("H1/M1/M2/M3/M4/M5/L2/L3 exact runtime safety and validation regressions", async () => {
    // H1: returning response.clone() immediately cancels the unread original branch.
    let originalCancelled = false;
    let capturedOrig;
    const origBody = new ReadableStream({
      pull(controller) { controller.enqueue(new TextEncoder().encode("data: tick\n\n")); },
      cancel() { originalCancelled = true; },
    });
    const cloneClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response(origBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
    }));
    cloneClient.interceptors.response.use(res => {
      capturedOrig = res;
      return res.clone();
    });
    const clonedRes = await sdk.getApiV1AdminAuditStream({ client: cloneClient, throwOnError: true });
    assert.deepEqual(await capturedOrig.body.getReader().read(), { value: undefined, done: true },
      "unread original cloned branch must be cancelled immediately");
    await clonedRes.data.cancel();
    assert.equal(originalCancelled, true, "underlying source cancels once remaining selected branch cancels");

    // M1: values({ preventCancel: true }) preserves lazy wrapped original stream on early break.
    let lazyCancelled = false;
    const lazySource = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first\n"));
        controller.enqueue(new TextEncoder().encode("second\n"));
      },
      cancel() { lazyCancelled = true; },
    });
    const lazyClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response(lazySource, { status: 200, headers: { "content-type": "text/event-stream" } }),
    }));
    lazyClient.interceptors.response.use(res => {
      const inner = res.body.getReader();
      return new Response(new ReadableStream({
        async pull(controller) {
          const step = await inner.read();
          if (step.done) controller.close();
          else controller.enqueue(step.value);
        },
        cancel(reason) { return inner.cancel(reason); },
      }), res);
    });
    const lazyRes = await sdk.getApiV1AdminAuditStream({ client: lazyClient, throwOnError: true });
    for await (const _chunk of lazyRes.data.values({ preventCancel: true })) {
      break;
    }
    assert.equal(lazyCancelled, false, "values({ preventCancel: true }) must not cancel original stream");
    await lazyRes.data.cancel();
    assert.equal(lazyCancelled, true);

    // M2: stalled independent replacement body cancels and rejects when timeout/signal aborts.
    let stalledCancelled = false;
    const stalledClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      fetch: async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    }));
    stalledClient.interceptors.response.use(() => new Response(new ReadableStream({
      cancel() { stalledCancelled = true; },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const stalledAbort = new AbortController();
    const abortTimer = setTimeout(
      () => stalledAbort.abort(new DOMException("Request timed out", "TimeoutError")),
      15,
    );
    try {
      await assert.rejects(
        sdk.getApiV1AdminInfo({ client: stalledClient, signal: stalledAbort.signal, throwOnError: true }),
        error => error instanceof DOMException && error.name === "TimeoutError",
      );
    } finally {
      clearTimeout(abortTimer);
    }
    assert.equal(stalledCancelled, true, "stalled replacement body reader must be cancelled on abort");

    // M3: undeclared 204 fails rather than returning undefined.
    const unexpected204 = clientFor(async () => new Response(null, { status: 204 }));
    await assert.rejects(sdk.getApiV1AdminInfo({ client: unexpected204, throwOnError: true }), TypeError);

    // M4: object-typed response rejects null or scalar JSON literals.
    for (const bad of ["null", "false", "123", '"hello"', "[]"]) {
      const badClient = clientFor(async () => new Response(bad, { status: 200, headers: { "content-type": "application/json" } }));
      await assert.rejects(sdk.getApiV1AdminInfo({ client: badClient, throwOnError: true }), err => {
        assert.ok(err instanceof sdk.ResponseDecodeError);
        assert.equal(err.status, 200);
        assert.equal(err.body, bad);
        assert.ok(err.cause instanceof TypeError);
        return true;
      });
    }

    // M5: invalid/out-of-bounds wait uses DEFAULT_REQUEST_TIMEOUT_MS instead of multi-hour delay.
    const origSetTimeout = globalThis.setTimeout;
    const scheduledDelays = [];
    globalThis.setTimeout = ((fn, ms, ...args) => {
      scheduledDelays.push(ms);
      return origSetTimeout(fn, ms, ...args);
    });
    try {
      const okRec = clientFor(async () => Response.json({ items: [], next_cursor: null }));
      await sdk.getApiV1AdminRecords({ client: okRec, query: { wait: 3600 }, throwOnError: true });
      await sdk.getApiV1AdminRecords({ client: okRec, query: { wait: 1.5 }, throwOnError: true });
      await sdk.getApiV1AdminRecords({ client: okRec, query: { wait: 5 }, throwOnError: true });
      assert.equal(scheduledDelays[0], sdk.DEFAULT_REQUEST_TIMEOUT_MS);
      assert.equal(scheduledDelays[1], sdk.DEFAULT_REQUEST_TIMEOUT_MS);
      assert.equal(scheduledDelays[2], sdk.DEFAULT_REQUEST_TIMEOUT_MS + 5000);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    // L2: instance_edit rejects missing If-Match / Idempotency-Key even at runtime, accepts merged client+request headers.
    const editClient = createClient(createConfig({
      baseUrl: "https://admin.example",
      headers: { "If-Match": '"7"' },
      fetch: async () => Response.json({ applied: true, config_version: 8, settings: {}, reload_to_apply: [] }),
    }));
    await assert.rejects(
      sdk.putApiV1AdminConfigSettings({
        client: editClient,
        body: { instance_edit: { kind: "hook", id: "h", target_revision: "1", edit: {} } },
      }),
      /If-Match and Idempotency-Key/,
    );
    const mergedOk = await sdk.putApiV1AdminConfigSettings({
      client: editClient,
      headers: { "Idempotency-Key": "k1" },
      body: { instance_edit: { kind: "hook", id: "h", target_revision: "1", edit: {} } },
      throwOnError: true,
    });
    assert.equal(mergedOk.data.applied, true);

    // L3: throwing wait getter cleans up without leaking interceptor wrappers.
    const throwQuery = {};
    Object.defineProperty(throwQuery, "wait", { get() { throw new Error("boom"); } });
    await assert.rejects(() => sdk.getApiV1AdminRecords({ client: cloneClient, query: throwQuery }), /boom/);
  });

  test("dynamic records query parameter names are percent-encoded once by default and stay raw for custom serializers", async () => {
    const query = {
      from_ms: "9007199254740993",
      "attr.a+b": "v+1",
      "attr.x&y=z": "v&2=3",
      "attr.p%20q": "v%204",
      "attr.plain": "ok",
    };

    for (const [label, call, makeResponse] of [
      [
        "getApiV1AdminRecords",
        (client, extra = {}) => sdk.getApiV1AdminRecords({ client, query, throwOnError: true, ...extra }),
        () => new Response('{"items":[],"next_cursor":"0","complete":true}', {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ],
      [
        "getApiV1AdminRecordsStream",
        (client, extra = {}) => sdk.getApiV1AdminRecordsStream({ client, query, throwOnError: true, ...extra }),
        () => new Response(new ReadableStream({ start(c) { c.close(); } }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ],
    ]) {
      // Default serializer encodes reserved characters in dynamic parameter names exactly once.
      const seenUrls = [];
      const defaultClient = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async (request) => {
          seenUrls.push(request.url);
          return makeResponse();
        },
      }));
      const res = await call(defaultClient);
      if (label === "getApiV1AdminRecordsStream") await res.data.cancel();
      assert.equal(seenUrls.length, 1);
      const parsed = new URL(seenUrls[0]);
      assert.equal(
        parsed.search,
        "?from_ms=9007199254740993&attr.a%2Bb=v%2B1&attr.x%26y%3Dz=v%262%3D3&attr.p%2520q=v%25204&attr.plain=ok",
        `${label} must encode dynamic query names exactly once`,
      );
      assert.equal(parsed.searchParams.get("from_ms"), "9007199254740993");
      assert.equal(parsed.searchParams.get("attr.a+b"), "v+1");
      assert.equal(parsed.searchParams.get("attr.x&y=z"), "v&2=3");
      assert.equal(parsed.searchParams.get("attr.p%20q"), "v%204");
      assert.equal(parsed.searchParams.get("attr.plain"), "ok");

      // Object-form querySerializer options (client-level and per-call) still percent-encode keys once.
      for (const [optLabel, makeCall] of [
        [
          "client-level options",
          () => {
            const optClient = createClient(createConfig({
              baseUrl: "https://admin.example",
              querySerializer: { allowReserved: false },
              fetch: async (request) => {
                seenUrls.push(request.url);
                return makeResponse();
              },
            }));
            return call(optClient);
          },
        ],
        [
          "per-call options",
          () => call(defaultClient, { querySerializer: { allowReserved: false } }),
        ],
      ]) {
        const before = seenUrls.length;
        const optRes = await makeCall();
        if (label === "getApiV1AdminRecordsStream") await optRes.data.cancel();
        assert.equal(seenUrls.length, before + 1);
        const optParsed = new URL(seenUrls[before]);
        assert.equal(
          optParsed.search,
          "?from_ms=9007199254740993&attr.a%2Bb=v%2B1&attr.x%26y%3Dz=v%262%3D3&attr.p%2520q=v%25204&attr.plain=ok",
          `${label} (${optLabel}) must encode dynamic query names once`,
        );
        assert.equal(optParsed.searchParams.get("attr.a+b"), "v+1");
        assert.equal(optParsed.searchParams.get("attr.x&y=z"), "v&2=3");
        assert.equal(optParsed.searchParams.get("attr.p%20q"), "v%204");
      }

      // Object-form querySerializer honors options such as allowReserved: true on values while still encoding names.
      const reservedBefore = seenUrls.length;
      const reservedRes = await call(defaultClient, { querySerializer: { allowReserved: true } });
      if (label === "getApiV1AdminRecordsStream") await reservedRes.data.cancel();
      assert.equal(seenUrls.length, reservedBefore + 1);
      const reservedUrl = new URL(seenUrls[reservedBefore]);
      assert.ok(
        reservedUrl.search.includes("attr.a%2Bb=v+1") && reservedUrl.search.includes("attr.x%26y%3Dz=v&2=3"),
        `${label} with allowReserved:true must still encode parameter names while honoring allowReserved on values: ${reservedUrl.search}`,
      );

      // Custom client-level querySerializer receives raw unencoded keys.
      let clientCustomKeys;
      const customClient = createClient(createConfig({
        baseUrl: "https://admin.example",
        querySerializer(params) {
          clientCustomKeys = { ...params };
          return new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
        },
        fetch: async (request) => {
          seenUrls.push(request.url);
          return makeResponse();
        },
      }));
      const customRes = await call(customClient);
      if (label === "getApiV1AdminRecordsStream") await customRes.data.cancel();
      assert.deepEqual(clientCustomKeys, query, `${label} client custom querySerializer must receive raw keys`);

      // Custom per-call querySerializer receives raw unencoded keys.
      let callCustomKeys;
      const perCallRes = await call(defaultClient, {
        querySerializer(params) {
          callCustomKeys = { ...params };
          return new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
        },
      });
      if (label === "getApiV1AdminRecordsStream") await perCallRes.data.cancel();
      assert.deepEqual(callCustomKeys, query, `${label} per-call custom querySerializer must receive raw keys`);
    }
  });

  for (const restriction of ["ordinary", "fixed clone", "non-extensible", "frozen fixed clone"]) {
    test(`a discarded clone sibling is cancelled when its interceptor reader releases (${restriction})`, async () => {
      let reader;
      let cancelled = false;
      const fetched = new Response(new ReadableStream({
        cancel() { cancelled = true; },
      }));
      if (restriction === "fixed clone" || restriction === "frozen fixed clone") {
        Object.defineProperty(fetched, "clone", { value: fetched.clone });
        if (restriction === "frozen fixed clone") Object.freeze(fetched);
      }
      if (restriction === "non-extensible") Object.preventExtensions(fetched);
      const client = clientFor(async () => fetched);
      client.interceptors.response.use(res => {
        const selected = res.clone();
        reader = res.body.getReader();
        return selected;
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const pending = data.cancel();
      assert.equal(cancelled, false);
      reader.releaseLock();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true);
      await pending;
    });
  }

  for (const [restriction, type, split] of [
    ["non-extensible", undefined], ["frozen fixed-clone", undefined], ["frozen fixed-clone byte", "bytes"],
    ["frozen fixed-clone", undefined, true], ["frozen fixed-clone byte", "bytes", true],
  ]) {
    const hooks = split ? " across interceptors" : "";
    test(`a transformed clone immediately discards the ${restriction} SSE original${hooks}`, async () => {
      let cancelled = false;
      let value = 0;
      const fetched = new Response(new ReadableStream({
        type,
        pull(controller) { controller.enqueue(Uint8Array.of(++value)); },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
      if (restriction === "non-extensible") Object.preventExtensions(fetched);
      else {
        Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
        Object.freeze(fetched);
      }
      const client = clientFor(async () => fetched);
      if (split) client.interceptors.response.use(res => res.clone());
      client.interceptors.response.use(res => {
        const copy = split ? res : res.clone();
        return new Response(copy.body.pipeThrough(new TransformStream({
          transform(chunk, controller) { controller.enqueue(Uint8Array.of(chunk[0] + 10)); },
        })), res);
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const reader = data.getReader();
      try {
        assert.equal(fetched.bodyUsed, true, "the unread tee branch must be cancelled at selection");
        assert.deepEqual((await reader.read()).value, Uint8Array.of(11));
        assert.deepEqual((await reader.read()).value, Uint8Array.of(12));
        assert.equal(cancelled, false);
      } finally {
        await reader.cancel();
      }
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true);
    });
  }

  test("overlapping frozen SSE interceptors preserve unrelated transforms and restore pipeThrough", async () => {
    const before = Object.getOwnPropertyDescriptor(ReadableStream.prototype, "pipeThrough");
    const started = deferred();
    const resume = deferred();
    const fetched = new Response(new ReadableStream({
      type: "bytes",
      start(controller) { controller.enqueue(Uint8Array.of(42)); },
    }));
    Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
    Object.freeze(fetched);
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(async res => {
      const copy = res.clone();
      started.resolve();
      await resume.promise;
      return new Response(copy.body.pipeThrough(new TransformStream()).pipeThrough(new TransformStream()), res);
    });
    const pending = sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    await started.promise;
    try {
      const other = new Response("independent");
      Object.defineProperty(other, "clone", { value: Response.prototype.clone });
      Object.freeze(other);
      const second = clientFor(async () => other);
      const failure = new Error("interceptor failed");
      second.interceptors.response.use(async () => { throw failure; });
      await assert.rejects(sdk.getApiV1AdminAuditStream({ client: second, throwOnError: true }), failure);
      const unrelated = new Response("unrelated").body.pipeThrough(new TransformStream());
      assert.equal(await new Response(unrelated).text(), "unrelated");
      assert.equal(fetched.bodyUsed, false);
    } finally {
      resume.resolve();
    }
    const { data } = await pending;
    try {
      assert.deepEqual(Object.getOwnPropertyDescriptor(ReadableStream.prototype, "pipeThrough"), before);
      assert.equal(fetched.bodyUsed, true);
    } finally {
      await data.cancel();
    }
  });

  test("a clone piped to an independent writable preserves a lazy original readable", async () => {
    const event = "data: original\n\n";
    const fetched = Object.preventExtensions(new Response(event, { headers: { "content-type": "text/event-stream" } }));
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(res => {
      const readable = new ReadableStream({
        async pull(controller) {
          for await (const chunk of res.body) controller.enqueue(chunk);
          controller.close();
        },
      }, { highWaterMark: 0 });
      return new Response(res.clone().body.pipeThrough({ readable, writable: new WritableStream() }), res);
    });
    const { response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    assert.equal(await response.text(), event);
  });

  for (const split of [false, true]) {
    const hooks = split ? "across interceptors" : "in one interceptor";
    test(`transforming a sampled byte clone discards the frozen SSE original ${hooks}`, async () => {
      let value = 0;
      let cancelled = false;
      const fetched = new Response(new ReadableStream({
        type: "bytes",
        pull(controller) { controller.enqueue(Uint8Array.of(++value)); },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
      Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
      Object.freeze(fetched);
      const client = clientFor(async () => fetched);
      const transform = copy => new Response(copy.body.pipeThrough(new TransformStream()), copy);
      client.interceptors.response.use(async res => {
        const copy = res.clone();
        const sample = copy.body.getReader();
        try {
          assert.deepEqual(await sample.read(), { value: Uint8Array.of(1), done: false });
        } finally {
          sample.releaseLock();
        }
        return split ? copy : transform(copy);
      });
      if (split) client.interceptors.response.use(transform);
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const reader = data.getReader();
      try {
        assert.deepEqual(await reader.read(), { value: Uint8Array.of(2), done: false });
        assert.equal(fetched.bodyUsed, true, "the original must be cancelled while the clone is live");
        assert.deepEqual(await reader.read(), { value: Uint8Array.of(3), done: false });
        assert.equal(cancelled, false);
      } finally {
        await reader.cancel();
      }
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true);
    });
  }

  for (const split of [false, true]) {
    const hooks = split ? "across interceptors" : "in one interceptor";
    test(`transforming a sampled push-driven byte clone discards the frozen SSE original ${hooks}`, async () => {
      let push;
      let cancelled = false;
      const fetched = new Response(new ReadableStream({
        type: "bytes",
        start(controller) {
          push = controller;
          controller.enqueue(Uint8Array.of(1));
        },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
      Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
      Object.freeze(fetched);
      const client = clientFor(async () => fetched);
      const transform = copy => new Response(copy.body.pipeThrough(new TransformStream()), copy);
      client.interceptors.response.use(async res => {
        const copy = res.clone();
        const sample = copy.body.getReader();
        try {
          assert.deepEqual(await sample.read(), { value: Uint8Array.of(1), done: false });
        } finally {
          sample.releaseLock();
        }
        return split ? copy : transform(copy);
      });
      if (split) client.interceptors.response.use(transform);
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const reader = data.getReader();
      try {
        const next = reader.read();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(fetched.bodyUsed, true, "the push-driven original must be cancelled while the clone is live");
        push.enqueue(Uint8Array.of(2));
        assert.deepEqual(await next, { value: Uint8Array.of(2), done: false });
        assert.equal(cancelled, false);
      } finally {
        await reader.cancel();
      }
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true);
    });
  }

  test("re-cloning and transforming a frozen native SSE clone across interceptors discards the original", async () => {
    let value = 0;
    let cancelled = false;
    const fetched = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(Uint8Array.of(++value)); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
    Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
    Object.freeze(fetched);
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(res => res.clone());
    client.interceptors.response.use(copy1 => {
      const copy2 = copy1.clone();
      return new Response(copy2.body.pipeThrough(new TransformStream()), copy2);
    });
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const reader = data.getReader();
    try {
      assert.deepEqual(await reader.read(), { value: Uint8Array.of(1), done: false });
      assert.equal(fetched.bodyUsed, true, "the original must be cancelled after re-cloning across interceptors");
      assert.deepEqual(await reader.read(), { value: Uint8Array.of(2), done: false });
      assert.equal(cancelled, false);
    } finally {
      await reader.cancel();
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, true);
  });

  test("a frozen byte clone stops buffering the original after an interceptor samples it", async () => {
    let value = 0;
    let cancelled = false;
    const fetched = new Response(new ReadableStream({
      type: "bytes",
      pull(controller) { controller.enqueue(Uint8Array.of(++value)); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
    Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
    Object.freeze(fetched);
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(async res => {
      const selected = res.clone();
      const sample = res.body.getReader();
      try {
        assert.deepEqual(await sample.read(), { value: Uint8Array.of(1), done: false });
      } finally {
        sample.releaseLock();
      }
      return selected;
    });
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const selected = data.getReader();
    try {
      for (const n of [1, 2, 3]) {
        assert.deepEqual(await selected.read(), { value: Uint8Array.of(n), done: false });
      }
      assert.equal(cancelled, false);
      const discarded = fetched.body.getReader();
      try {
        assert.equal((await discarded.read()).done, true);
      } finally {
        discarded.releaseLock();
      }
    } finally {
      await Promise.all([selected.cancel(), fetched.body.cancel()]);
    }
    assert.equal(cancelled, true);
  });

  test("a frozen byte clone discards the original when its reader releases after the first pull", async () => {
    let original;
    let cancelled = false;
    let value = 0;
    const fetched = new Response(new ReadableStream({
      type: "bytes",
      pull(controller) { controller.enqueue(Uint8Array.of(++value)); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
    Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
    Object.freeze(fetched);
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(res => {
      const selected = res.clone();
      original = res.body.getReader();
      return selected;
    });
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const selected = data.getReader();
    try {
      assert.deepEqual(await selected.read(), { value: Uint8Array.of(1), done: false });
      assert.equal(fetched.bodyUsed, false);
      original.releaseLock();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(fetched.bodyUsed, true);
      assert.deepEqual(await selected.read(), { value: Uint8Array.of(2), done: false });
      assert.equal(cancelled, false);
    } finally {
      original.releaseLock();
      await Promise.all([selected.cancel(), fetched.body.cancel()]);
    }
    assert.equal(cancelled, true);
  });

  for (const [type, frozen] of [[undefined, false], ["bytes", false], [undefined, true], ["bytes", true]]) {
    const label = `${type ?? "default"}, frozen=${frozen}`;
    test(`returning a fixed native clone cancels the unread original during live SSE (${label})`, async () => {
      let cancelled = false;
      const fetched = new Response(new ReadableStream({
        type,
        start(controller) { controller.enqueue(Uint8Array.of(42)); },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
      Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
      if (frozen) Object.freeze(fetched);
      const client = clientFor(async () => fetched);
      client.interceptors.response.use(res => res.clone());
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const reader = data.getReader();
      try {
        assert.deepEqual(await reader.read(), { value: Uint8Array.of(42), done: false });
        assert.equal(fetched.bodyUsed, true);
        assert.equal(cancelled, false);
      } finally {
        await reader.cancel();
      }
      assert.equal(cancelled, true);
    });
  }

  for (const restriction of ["non-extensible", "fixed native clone", "fixed native SSE clone"]) {
    test(`a lazy wrapper can read the original branch after cloning (${restriction})`, async () => {
      const event = "data: still here\n\n";
      const fetched = new Response(event, restriction === "fixed native SSE clone"
        ? { headers: { "content-type": "text/event-stream; charset=utf-8" } } : {});
      if (restriction === "non-extensible") Object.preventExtensions(fetched);
      else Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
      const client = clientFor(async () => fetched);
      let independent;
      client.interceptors.response.use(res => {
        independent = res.clone();
        return new Response(new ReadableStream({
          async pull(controller) {
            for await (const chunk of res.body) controller.enqueue(chunk);
            controller.close();
          },
        }, { highWaterMark: 0 }), res);
      });
      const { response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      assert.equal(await independent.text(), event);
      assert.equal(await response.text(), event);
    });
  }

  for (const lock of [Object.preventExtensions, Object.freeze]) {
    test(`interceptor can apply ${lock.name} to a tracked response`, async () => {
      const fetched = new Response(Object.preventExtensions(new ReadableStream()));
      fetched.label = "original";
      const client = clientFor(async () => fetched);
      client.interceptors.response.use(res => {
        lock(res);
        assert.deepEqual(Reflect.ownKeys(res), Reflect.ownKeys(fetched));
        assert.equal(Object.isExtensible(res), false);
        assert.equal(Object.isExtensible(fetched), false);
        assert.equal(res.label, "original");
        return res;
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      await data.cancel();
    });
  }

  test("an interceptor can assign a writable property on a sealed response", async () => {
    const fetched = new Response("original");
    Object.defineProperty(fetched, "label", { value: "before", writable: true, configurable: true });
    Object.seal(fetched);
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(res => {
      res.label = "after";
      assert.equal(res.label, "after");
      return res;
    });
    const { response, data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    await data.cancel();
    assert.equal(response, fetched);
    assert.deepEqual(Object.getOwnPropertyDescriptor(response, "label"),
      { value: "after", writable: true, enumerable: false, configurable: false });
  });

  test("interceptors see own string and symbol descriptors on a sealed response", async () => {
    const fetched = new Response("original");
    const tag = Symbol("tag");
    fetched.label = "before";
    Object.defineProperty(fetched, tag, { value: 42 });
    Object.seal(fetched);
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(res => {
      for (const key of ["label", tag]) {
        assert.ok(key in res);
        assert.ok(Object.hasOwn(res, key));
        assert.deepEqual(Object.getOwnPropertyDescriptor(res, key), Object.getOwnPropertyDescriptor(fetched, key));
        assert.ok(Reflect.ownKeys(res).includes(key));
      }
      res.label = "after";
      assert.equal(Object.getOwnPropertyDescriptor(res, "label").value, "after");
      assert.equal(res.label, "after");
      assert.deepEqual(Object.keys(res), Object.keys(fetched));
      return res;
    });
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    await data.cancel();
  });

  test("pass-through interceptors preserve mutations on a Response with a non-extensible body", async () => {
    const fetched = new Response(Object.preventExtensions(new ReadableStream()));
    fetched.obsolete = true;
    const tag = Symbol("tag");
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(res => {
      res.label = "first";
      Object.defineProperty(res, tag, { value: 42 });
      delete res.obsolete;
      return res;
    });
    client.interceptors.response.use(async res => {
      res.label += " second";
      return res;
    });
    const { response, data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    await data.cancel();
    assert.equal(response, fetched);
    assert.equal(response.label, "first second");
    assert.deepEqual(Object.getOwnPropertyDescriptor(response, tag),
      { value: 42, writable: false, enumerable: false, configurable: false });
    assert.equal("obsolete" in response, false);
  });

  for (const source of ["fetched", "intermediate"]) {
    test(`a non-extensible ${source} body is cancelled when the interceptor releases its reader`, async () => {
      let reader;
      let cancelled = 0;
      const body = Object.preventExtensions(new ReadableStream({
        cancel() { cancelled++; },
      }));
      const client = clientFor(async () => new Response(source === "fetched" ? body : "original"));
      if (source === "intermediate") client.interceptors.response.use(() => new Response(body));
      client.interceptors.response.use(res => {
        reader = res.body.getReader();
        return new Response("replacement");
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      await data.cancel();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(body.locked, true);
      assert.equal(cancelled, 0);
      reader.releaseLock();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(body.locked, false);
      assert.equal(cancelled, 1);
    });
  }

  for (const method of ["values", Symbol.asyncIterator]) {
    test(`a discarded source with non-configurable ${String(method)} is cancelled on iterator release`, async () => {
      let iterator;
      let cancelled = 0;
      const body = new ReadableStream({
        start(controller) { controller.enqueue(Uint8Array.of(1)); },
        cancel() { cancelled++; },
      });
      Object.defineProperty(body, method, { value: body[method] });
      const client = clientFor(async () => new Response(body));
      client.interceptors.response.use(async res => {
        iterator = res.body[method]({ preventCancel: true });
        await iterator.next();
        return new Response("replacement");
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      await data.cancel();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, 0);
      await iterator.return();
      assert.equal(body.locked, false);
      assert.equal(cancelled, 1);
    });
  }

  test("an eager values iterator releases its source after wrapper cancellation settles", async () => {
    let iterator;
    let cancelled = false;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    client.interceptors.response.use(res => {
      iterator = res.body.values({ preventCancel: true });
      return new Response(new ReadableStream({}, { highWaterMark: 0 }), res);
    });
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    await data.cancel();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, false);
    await iterator.return();
    assert.equal(cancelled, true);
  });

  for (const method of ["pipeTo", "pipeThrough"]) {
    for (const fixed of [false, true]) {
      test(`an eager ${method} releases its source after replacement cancellation settles (fixed=${fixed})`, async () => {
        const ac = new AbortController();
        const reason = new Error("stop");
        let source, rejected;
        let cancelled = 0;
        const body = new ReadableStream({
          cancel() { cancelled++; },
        });
        if (fixed) Object.defineProperty(body, method, { value: body[method] });
        const client = clientFor(async () => new Response(body));
        client.interceptors.response.use(res => {
          source = res.body;
          const options = { preventCancel: true, signal: ac.signal };
          if (method === "pipeTo") {
            rejected = assert.rejects(source.pipeTo(new WritableStream(), options), err => err === reason);
          } else {
            const output = source.pipeThrough(new TransformStream(), options);
            rejected = assert.rejects(output.getReader().closed, err => err === reason);
          }
          return new Response("replacement");
        });
        const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
        await data.cancel();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(source.locked, true);
        assert.equal(cancelled, 0);
        ac.abort(reason);
        await rejected;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(source.locked, false);
        assert.equal(cancelled, 1);
      });
    }
  }

  for (const method of ["values", Symbol.asyncIterator]) {
    test(`${String(method)} reads preventCancel once before locking the replacement`, async () => {
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => new Response("replacement"));
      const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const failure = new Error("getter failed");
      assert.throws(() => data[method]({ get preventCancel() { throw failure; } }), err => err === failure);
      assert.equal(data.locked, false);
      let reads = 0;
      const iterator = data[method]({
        get preventCancel() {
          if (++reads > 1) throw failure;
          return true;
        },
      });
      await iterator.return();
      assert.equal(reads, 1);
      assert.equal(data.locked, false);
      assert.equal(await response.text(), "replacement");
    });
  }

  test("pipeThrough accepts callable options and cleans up after drain", async () => {
    let cancelled = false;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    client.interceptors.response.use(() => new Response("replacement"));
    const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    let reads = 0;
    const options = Object.defineProperty(() => {}, "preventCancel", {
      get() { reads++; return true; },
    });
    const output = data.pipeThrough(new TransformStream(), options);
    assert.equal(await new Response(output).text(), "replacement");
    assert.equal(reads, 1);
    assert.equal(cancelled, true);
    assert.equal(response.bodyUsed, true);
  });

  for (const lock of ["source", "destination"]) {
    test(`pipeThrough checks the ${lock} lock after reading options`, async () => {
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => new Response("replacement"));
      const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const transform = new TransformStream();
      let held, reads = 0;
      const options = {
        get preventClose() {
          reads++;
          held = lock === "source" ? data.getReader() : transform.writable.getWriter();
          return false;
        },
      };
      assert.throws(() => data.pipeThrough(transform, options), TypeError);
      assert.equal(reads, 1);
      held.releaseLock();
      assert.equal(response.bodyUsed, false);
      assert.equal(await response.text(), "replacement");
    });
  }

  for (const mode of ["drain", "aborted signal", "errored destination"]) {
    test(`pipeTo immediately disturbs a live replacement with ${mode}`, async () => {
      let cancelled = false;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancelled = true; },
      })));
      client.interceptors.response.use(() => new Response("replacement"));
      const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const reason = new Error(mode);
      // Keep the failed sink backpressured so the pipe cannot take a chunk
      // before the destination error is observed.
      const dest = new WritableStream({
        start(controller) { if (mode === "errored destination") controller.error(reason); },
      }, { highWaterMark: mode === "errored destination" ? 0 : 1 });
      const signal = mode === "aborted signal" ? AbortSignal.abort(reason) : undefined;
      const pipe = data.pipeTo(dest, { signal, preventCancel: true });
      const settled = mode === "drain" ? pipe : assert.rejects(pipe, err => err === reason);
      assert.equal(response.bodyUsed, true);
      await settled;
      assert.equal(data.locked, false);
      assert.equal(response.bodyUsed, true);
      await assert.rejects(response.text(), TypeError);
      if (mode !== "drain") {
        assert.equal(cancelled, false);
        const reader = data.getReader();
        assert.equal(new TextDecoder().decode((await reader.read()).value), "replacement");
        await reader.cancel();
      }
      assert.equal(cancelled, true);
    });
  }

  for (const mode of ["close", "abort", "preventClose", "preventAbort and preventCancel"]) {
    test(`replacement pipeTo honors ${mode} and locks both streams during shutdown`, async () => {
      const reason = new Error(mode);
      const calls = [];
      const drain = mode === "close" || mode === "preventClose";
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => new Response(new ReadableStream({
        start(controller) { if (drain) controller.close(); },
        cancel(error) { calls.push(["cancel", data.locked, dest.locked, error]); },
      })));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const dest = new WritableStream({
        close() { calls.push(["close", data.locked, dest.locked]); },
        abort(error) { calls.push(["abort", data.locked, dest.locked, error]); },
      });
      if (drain) {
        await data.pipeTo(dest, { preventClose: mode === "preventClose" });
        assert.deepEqual(calls, mode === "close" ? [["close", true, true]] : []);
      } else {
        const prevent = mode !== "abort";
        const pipe = data.pipeTo(dest, { signal: AbortSignal.abort(reason), preventAbort: prevent, preventCancel: prevent });
        await assert.rejects(pipe, err => err === reason);
        assert.deepEqual(calls, prevent ? [] : [["abort", true, true, reason], ["cancel", true, true, reason]]);
      }
      assert.equal(data.locked, false);
      assert.equal(dest.locked, false);
      if (!drain && mode !== "abort") await data.cancel();
      if (mode.startsWith("prevent")) await dest.close();
    });
  }

  for (const preventCancel of [false, true]) {
    test(`pipeTo into a closed destination respects preventCancel=${preventCancel} on a live replacement`, async () => {
      const cancellations = [];
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancellations.push("original"); },
      })));
      client.interceptors.response.use(() => new Response(new ReadableStream({
        cancel(reason) { cancellations.push(reason); },
      })));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const dest = new WritableStream();
      await dest.close();
      let rejection;
      await assert.rejects(data.pipeTo(dest, { preventCancel }), error => {
        rejection = error;
        return error instanceof TypeError;
      });
      assert.equal(data.locked, false);
      if (preventCancel) {
        assert.deepEqual(cancellations, []);
        await data.cancel();
      } else {
        assert.equal(cancellations[0], rejection);
      }
      assert.equal(cancellations.length, 2);
      assert.equal(cancellations[1], "original");
    });
  }

  test("pipeTo cancels an idle replacement while destination close waits for cancellation", async () => {
    const cancelled = deferred();
    let cancellation;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      cancel(reason) { cancellation = reason; cancelled.resolve(); },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const closing = deferred();
    const dest = new WritableStream({
      close() { closing.resolve(); return cancelled.promise; },
    });
    const closed = dest.close();
    await closing.promise;
    const rejected = assert.rejects(data.pipeTo(dest), err => err instanceof TypeError && err === cancellation);
    await new Promise(resolve => setImmediate(resolve));
    const cancelledBeforeClose = cancellation;
    cancelled.resolve(); // Unblock close even if the pipe waited for it.
    await Promise.all([closed, rejected]);
    assert.ok(cancelledBeforeClose instanceof TypeError);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  for (const buffered of [false, true]) {
    test(`pipeTo preserves the entire ${buffered ? "buffered" : "pull"} source during pending close with preventCancel`, async () => {
      const bytes = Array.from({ length: 10 }, (_, i) => i);
      let next = 0, cancelled = false;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancelled = true; },
      })));
      client.interceptors.response.use(() => new Response(new ReadableStream({
        start(controller) {
          if (!buffered) return;
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
        pull(controller) {
          controller.enqueue(Uint8Array.of(next++));
          if (next === bytes.length) controller.close();
        },
      }, { highWaterMark: 0 })));
      const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const release = deferred();
      const dest = new WritableStream({ close: () => release.promise });
      const closed = dest.close();
      const rejected = assert.rejects(data.pipeTo(dest, { preventCancel: true }), TypeError);
      await new Promise(resolve => setImmediate(resolve));
      const locks = [data.locked, dest.locked];
      release.resolve();
      await Promise.all([closed, rejected]);
      assert.deepEqual(locks, [false, false]);
      assert.equal(response.bodyUsed, true);
      assert.equal(cancelled, false);
      assert.equal(next, 0);
      const remaining = [];
      for await (const chunk of data) remaining.push(...chunk);
      assert.deepEqual(remaining, bytes);
      assert.equal(cancelled, true);
    });
  }

  for (const state of ["closed", "errored"]) {
    test(`pipeTo preserves native rejection and cleans up when the replacement is ${state} and the destination errored`, async () => {
      const sourceError = new Error("source");
      const destError = new Error("destination");
      const source = () => new ReadableStream({
        start(controller) {
          if (state === "closed") controller.close();
          else controller.error(sourceError);
        },
      });
      const dest = new WritableStream();
      await dest.abort(destError);
      // When both sides have failed, use this runtime's native error precedence.
      const expected = await source().pipeTo(dest).catch(error => error);
      let cancelled = 0;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancelled++; },
      })));
      client.interceptors.response.use(() => new Response(source()));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      await assert.rejects(data.pipeTo(dest), error => error === expected);
      assert.equal(cancelled, 1);
    });
  }

  test("pipeTo keeps both locks continuously until destination close completes", async () => {
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response("last chunk"));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const finishClose = deferred();
    let closing = false;
    const dest = new WritableStream({
      close() { closing = true; return finishClose.promise; },
    });
    const pipe = data.pipeTo(dest);
    // Check between promise reactions, including the turn just before close().
    for (let i = 0; i < 100 && !closing && data.locked && dest.locked; i++) await Promise.resolve();
    const locks = [data.locked, dest.locked];
    const closeStarted = closing;
    finishClose.resolve();
    await pipe;
    assert.deepEqual(locks, [true, true]);
    assert.equal(closeStarted, true);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  test("pipeTo preserves the final replacement chunk's write error", async () => {
    const failure = new Error("last write failed");
    let cancelled = false;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    client.interceptors.response.use(() => new Response("last chunk"));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({ write() { throw failure; } });
    await assert.rejects(data.pipeTo(dest), error => error === failure);
    assert.equal(cancelled, true);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  test("pipeTo writes a replacement chunk before propagating an immediate source error", async () => {
    const failure = new Error("source failed after enqueue");
    const events = [];
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      pull(controller) {
        controller.enqueue(Uint8Array.of(42));
        controller.error(failure);
      },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    await assert.rejects(data.pipeTo(new WritableStream({
      write(chunk) { events.push(...chunk); },
      abort(reason) { events.push(reason); },
    })), err => err === failure);
    assert.deepEqual(events, [42, failure]);
  });

  test("pipeTo accepts a synchronous push followed by an error before the first microtask", async () => {
    const failure = new Error("push failed");
    const events = [];
    let source;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) { source = controller; },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) { events.push(...chunk); },
      abort(reason) { events.push(reason); },
    });
    const pipe = data.pipeTo(dest);
    source.enqueue(Uint8Array.of(42));
    source.error(failure);
    await assert.rejects(pipe, err => err === failure);
    assert.deepEqual(events, [42, failure]);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  for (const [type, prefix] of [["bytes", 0], [undefined, 63]]) {
    test(`pipeTo drains a ${type ?? "default"} pull batch starting at write ${prefix + 1}`, async () => {
      const failure = new Error("after batch");
      const events = [];
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => new Response(new ReadableStream({
        type,
        start(controller) {
          for (let i = 0; i < prefix; i++) controller.enqueue(Uint8Array.of(0));
        },
        pull(controller) {
          controller.enqueue(Uint8Array.of(1));
          controller.enqueue(Uint8Array.of(0, 2, 3).subarray(1));
          queueMicrotask(() => controller.error(failure));
        },
      }, { highWaterMark: 0 })));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const dest = new WritableStream({
        write(chunk) { events.push(...chunk); },
        abort(reason) { events.push(reason); },
      }, { highWaterMark: 100 });
      await assert.rejects(data.pipeTo(dest), err => err === failure);
      assert.deepEqual(events, [...Array(prefix).fill(0), 1, 2, 3, failure]);
    });
  }

  test("pipeTo consumes a ready backlog without timer delays", async t => {
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < 256; i++) controller.enqueue(Uint8Array.of(i));
        controller.close();
      },
    })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const timer = t.mock.method(globalThis, "setTimeout");
    await data.pipeTo(new WritableStream());
    assert.equal(timer.mock.callCount(), 0);
  });

  test("inspecting a frozen response preserves its own native clone method", async () => {
    const fetched = new Response("original");
    fetched.clone = Response.prototype.clone;
    Object.freeze(fetched);
    const client = clientFor(async () => fetched);
    let copy;
    client.interceptors.response.use(res => {
      assert.equal(Object.isExtensible(res), false);
      assert.equal(Object.isFrozen(res), true);
      assert.equal(Object.getOwnPropertyDescriptor(res, "clone").value, res.clone);
      copy = res.clone();
      return res;
    });
    const { response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    assert.deepEqual(await Promise.all([copy.text(), response.text()]), ["original", "original"]);
  });

  test("an SSE interceptor can reapply the frozen native clone descriptor", async () => {
    const fetched = new Response("data: original\n\n", { headers: { "content-type": "text/event-stream" } });
    Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
    Object.freeze(fetched);
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(res => {
      assert.equal(Object.isFrozen(res), true);
      const descriptor = Object.getOwnPropertyDescriptor(fetched, "clone");
      assert.equal(Reflect.defineProperty(res, "clone", descriptor), true);
      assert.equal(Object.defineProperty(res, "clone", { value: fetched.clone }), res);
      assert.equal(Reflect.defineProperty(res, "clone", { value: () => {} }), false);
      assert.equal(Object.getOwnPropertyDescriptor(res, "clone").value, res.clone);
      return res.clone();
    });
    const { response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    assert.equal(await response.text(), "data: original\n\n");
  });

  test("redefining a frozen native clone with its original value is a no-op", async () => {
    const fetched = new Response("original");
    Object.defineProperty(fetched, "clone", { value: Response.prototype.clone });
    Object.freeze(fetched);
    const client = clientFor(async () => fetched);
    let copy;
    client.interceptors.response.use(res => {
      assert.equal(Object.isFrozen(res), true);
      const descriptor = Object.getOwnPropertyDescriptor(fetched, "clone");
      assert.equal(Reflect.defineProperty(res, "clone", descriptor), true);
      assert.equal(Object.defineProperty(res, "clone", { value: fetched.clone }), res);
      assert.equal(Reflect.defineProperty(res, "clone", { value: () => {} }), false);
      copy = res.clone();
      return res;
    });
    const { response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    assert.deepEqual(await Promise.all([copy.text(), response.text()]), ["original", "original"]);
  });

  test("an interceptor sees an already frozen response as frozen", async () => {
    const fetched = Object.freeze(new Response("original"));
    const client = clientFor(async () => fetched);
    client.interceptors.response.use(res => {
      assert.equal(Object.isExtensible(res), false);
      assert.equal(Object.isFrozen(res), true);
      return res;
    });
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    await data.cancel();
  });

  test("pipeTo drains a pull batch before a queued microtask error", async () => {
    const failure = new Error("after pull");
    const events = [];
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      pull(controller) {
        for (const byte of [1, 2, 3]) controller.enqueue(Uint8Array.of(byte));
        queueMicrotask(() => controller.error(failure));
      },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) { events.push(...chunk); },
      abort(reason) { events.push(reason); },
    }, { highWaterMark: 3 });
    await assert.rejects(data.pipeTo(dest), err => err === failure);
    assert.deepEqual(events, [1, 2, 3, failure]);
  });

  test("pipeTo drains the queue behind a pending read before a microtask errors the source", async () => {
    const failure = new Error("push failed in a microtask");
    const events = [];
    let source;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) { source = controller; },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) { events.push(...chunk); },
      abort(reason) { events.push(reason); },
    }, { highWaterMark: 2 });
    const pipe = data.pipeTo(dest);
    source.enqueue(Uint8Array.of(1));
    source.enqueue(Uint8Array.of(2));
    queueMicrotask(() => source.error(failure));
    await assert.rejects(pipe, err => err === failure);
    assert.deepEqual(events, [1, 2, failure]);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  for (const [capacity, sealed] of [[2, false], [65, false], [2, true]]) {
    test(`pipeTo drains ${capacity} buffered chunks before a synchronous error (sealed=${sealed})`, async () => {
      const failure = new Error("buffered source failed");
      const events = [];
      const bytes = Array.from({ length: capacity }, (_, i) => i);
      let source;
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => {
        const body = new ReadableStream({
          start(controller) {
            source = controller;
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          },
        });
        return new Response(sealed ? Object.preventExtensions(body) : body);
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const dest = new WritableStream({
        write(chunk) { events.push(...chunk); },
        abort(reason) { events.push(reason); },
      }, { highWaterMark: capacity });
      const pipe = data.pipeTo(dest);
      source.error(failure);
      await assert.rejects(pipe, err => err === failure);
      assert.deepEqual(events, [...bytes, failure]);
      assert.equal(data.locked, false);
      assert.equal(dest.locked, false);
    });
  }

  test("pipeTo drains the buffered batch before a refill pull errors the source", async () => {
    const failure = new Error("refill failed");
    const events = [];
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
        controller.enqueue(Uint8Array.of(2));
      },
      pull(controller) { controller.error(failure); },
    }, { highWaterMark: 2 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) { events.push(...chunk); },
      abort(reason) { events.push(reason); },
    }, { highWaterMark: 2 });
    await assert.rejects(data.pipeTo(dest), err => err === failure);
    assert.deepEqual(events, [1, 2, failure]);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  for (const size of [0, 1]) {
    for (const callback of ["size", "write"]) {
      test(`pipeTo yields to abort when a sink of size ${size} refills the source from ${callback}()`, async () => {
        const ac = new AbortController();
        const reason = new Error("stop refilling");
        let source, cancelled;
        let refills = 0;
        const client = clientFor(async () => new Response("original"));
        client.interceptors.response.use(() => new Response(new ReadableStream({
          start(controller) {
            source = controller;
            controller.enqueue(Uint8Array.of(1));
          },
          cancel(error) { cancelled = error; },
        })));
        const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
        const refill = chunk => {
          // Stop a broken implementation deterministically instead of hanging the test process.
          if (++refills === 4096) source.close();
          else source.enqueue(chunk);
        };
        const dest = new WritableStream({
          write(chunk) { if (callback === "write") refill(chunk); },
        }, {
          size(chunk) {
            if (callback === "size") refill(chunk);
            return size;
          },
        });
        const timer = setTimeout(() => ac.abort(reason), 0);
        try {
          const pipe = data.pipeTo(dest, { signal: ac.signal });
          assert.ok(refills < 4096, "pipeTo must return before exhausting the refill guard");
          await assert.rejects(pipe, error => error === reason);
          assert.ok(refills > 0 && refills < 4096);
          assert.equal(cancelled, reason);
          assert.equal(data.locked, false);
          assert.equal(dest.locked, false);
        } finally {
          clearTimeout(timer);
        }
      });
    }
  }

  test("pipeTo drains a synchronous sink refill before the next pull errors the source", async () => {
    const failure = new Error("pull after write failed");
    const events = [];
    let source;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) {
        source = controller;
        controller.enqueue(Uint8Array.of(1));
        controller.enqueue(Uint8Array.of(2));
      },
      pull(controller) { controller.error(failure); },
    }, { highWaterMark: 2 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) {
        events.push(...chunk);
        if (chunk[0] === 1) source.enqueue(Uint8Array.of(3));
      },
      abort(reason) { events.push(reason); },
    }, { highWaterMark: 3 });
    await Promise.resolve(); // Start the sink before the first write.
    await assert.rejects(data.pipeTo(dest), err => err === failure);
    assert.deepEqual(events, [1, 2, 3, failure]);
  });

  for (const callback of ["size", "write"]) {
    test(`pipeTo exposes dequeued capacity to a live sink ${callback}() callback`, async () => {
      const bytes = [];
      let source, capacity;
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => new Response(new ReadableStream({
        start(controller) {
          source = controller;
          controller.enqueue(Uint8Array.of(1));
        },
      })));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const refill = () => {
        capacity = source.desiredSize;
        if (capacity > 0) source.enqueue(Uint8Array.of(2));
        source.close();
      };
      const dest = new WritableStream({
        write(chunk) {
          bytes.push(...chunk);
          if (callback === "write" && chunk[0] === 1) refill();
        },
      }, {
        size(chunk) {
          if (callback === "size" && chunk[0] === 1) refill();
          return 1;
        },
      });
      await Promise.resolve();
      await data.pipeTo(dest);
      assert.equal(capacity, 1);
      assert.deepEqual(bytes, [1, 2]);
    });
  }

  test("pipeTo drains a refilled queue before the next pull errors the source", async () => {
    const failure = new Error("second pull failed");
    const events = [];
    let pulls = 0;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
        controller.enqueue(Uint8Array.of(2));
      },
      pull(controller) {
        if (++pulls > 1) return controller.error(failure);
        controller.enqueue(Uint8Array.of(3));
        controller.enqueue(Uint8Array.of(4));
      },
    }, { highWaterMark: 2 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) { events.push(...chunk); },
      abort(reason) { events.push(reason); },
    }, { highWaterMark: 4 });
    await assert.rejects(data.pipeTo(dest), err => err === failure);
    assert.deepEqual(events, [1, 2, 3, 4, failure]);
  });

  test("pipeTo drains a large mid-turn refill before the next pull errors the source", async () => {
    const failure = new Error("second pull failed");
    const events = [];
    let pulls = 0;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < 70; i++) controller.enqueue(Uint8Array.of(i));
      },
      pull(controller) {
        if (++pulls > 1) return controller.error(failure);
        for (let i = 70; i < 170; i++) controller.enqueue(Uint8Array.of(i));
      },
    }, { highWaterMark: 70 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) { events.push(...chunk); },
      abort(reason) { events.push(reason); },
    }, { highWaterMark: 1000 });
    await assert.rejects(data.pipeTo(dest), err => err === failure);
    assert.deepEqual(events, [...Array.from({ length: 170 }, (_, i) => i), failure]);
  });

  for (const callback of ["size", "write"]) {
    test(`pipeTo closes before the final buffered chunk reaches sink ${callback}()`, async () => {
      const failure = new Error("too late to error the source");
      const events = [];
      let source;
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => new Response(new ReadableStream({
        start(controller) {
          source = controller;
          controller.enqueue(Uint8Array.of(42));
          controller.close();
        },
      })));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const dest = new WritableStream({
        write(chunk) {
          if (callback === "write") source.error(failure);
          events.push(...chunk);
        },
        close() { events.push("closed"); },
        abort(reason) { events.push(reason); },
      }, {
        size() {
          if (callback === "size") source.error(failure);
          return 1;
        },
      });
      await Promise.resolve(); // Let the sink start so write() can run synchronously.
      await data.pipeTo(dest);
      assert.deepEqual(events, [42, "closed"]);
    });
  }

  test("pipeTo preserves unread bytes after a failed write with preventCancel", async () => {
    const failure = new Error("write failed");
    let cancelled = false;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2));
        controller.enqueue(Uint8Array.of(3, 4));
        controller.close();
      },
    })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write() { throw failure; },
    }, new ByteLengthQueuingStrategy({ highWaterMark: 2 }));
    await assert.rejects(data.pipeTo(dest, { preventCancel: true }), err => err === failure);
    assert.equal(cancelled, false);
    const reader = data.getReader();
    assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(3, 4) });
    await reader.closed;
    reader.releaseLock();
    assert.equal(cancelled, true);
  });

  test("pipeTo stops reading at a custom strategy's high water mark on abort", async () => {
    const ac = new AbortController();
    const failure = new Error("abort during write");
    const started = deferred();
    const release = deferred();
    const writes = [];
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) {
        for (const byte of [1, 2, 3]) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) {
        writes.push(...chunk);
        started.resolve();
        return release.promise;
      },
    }, { highWaterMark: 4, size: () => 4 });
    const pipe = data.pipeTo(dest, { preventCancel: true, signal: ac.signal });
    await started.promise;
    ac.abort(failure);
    release.resolve();
    await assert.rejects(pipe, err => err === failure);
    assert.deepEqual(writes, [1]);
    const remaining = [];
    for await (const chunk of data) remaining.push(...chunk);
    assert.deepEqual(remaining, [2, 3]);
  });

  for (const byob of [false, true]) {
    test(`non-extensible replacement closes its reader on the last chunk (BYOB=${byob})`, async () => {
      let cancelled = 0;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancelled++; },
      })));
      client.interceptors.response.use(() => new Response(Object.preventExtensions(new ReadableStream({
        type: byob ? "bytes" : undefined,
        start(controller) {
          controller.enqueue(Uint8Array.of(42));
          controller.close();
        },
      }))));
      const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      assert.equal(data, response.body);
      const reader = byob ? data.getReader({ mode: "byob" }) : data.getReader();
      const result = byob ? await reader.read(new Uint8Array(4)) : await reader.read();
      assert.deepEqual(result, { done: false, value: Uint8Array.of(42) });
      const closed = await Promise.race([
        reader.closed.then(() => true),
        new Promise(resolve => setImmediate(() => resolve(false))),
      ]);
      assert.equal(closed, true);
      assert.equal(cancelled, 1);
      assert.equal(response.bodyUsed, true);
      reader.releaseLock();
    });
  }

  test("pipeTo preserves a source error before an abort in the next microtask", async () => {
    const ac = new AbortController();
    const failure = new Error("source failed first");
    let source, aborted;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) { source = controller; },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({ abort(reason) { aborted = reason; } });
    const pipe = data.pipeTo(dest, { signal: ac.signal });
    source.error(failure);
    queueMicrotask(() => ac.abort(new Error("later abort")));
    await assert.rejects(pipe, err => err === failure);
    assert.equal(aborted, failure);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  for (const buffered of [false, true]) {
    test(`pipeTo preserves abort before a synchronous source error (buffered=${buffered})`, async () => {
      const ac = new AbortController();
      const reason = new Error("abort first");
      let source, aborted;
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => new Response(new ReadableStream({
        start(controller) {
          source = controller;
          if (buffered) controller.enqueue(Uint8Array.of(1));
        },
      }, { highWaterMark: 0 })));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const dest = new WritableStream({ abort(error) { aborted = error; } });
      const pipe = data.pipeTo(dest, { signal: ac.signal });
      ac.abort(reason);
      source.error(new Error("source failed later"));
      await assert.rejects(pipe, err => err === reason);
      assert.equal(aborted, reason);
      assert.equal(data.locked, false);
      assert.equal(dest.locked, false);
    });
  }

  test("pipeTo writes a fulfilled read before aborting and cancelling by default", async () => {
    const ac = new AbortController();
    const reason = new Error("abort after enqueue");
    const events = [];
    let cancelled;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      pull(controller) {
        controller.enqueue(Uint8Array.of(42));
        ac.abort(reason);
      },
      cancel(error) { cancelled = error; },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      write(chunk) { events.push(...chunk); },
      abort(error) { events.push(error); },
    });
    await assert.rejects(data.pipeTo(dest, { signal: ac.signal }), err => err === reason);
    assert.deepEqual(events, [42, reason]);
    assert.equal(cancelled, reason);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  test("pipeTo still aborts after an outstanding write when source cancellation rejects", async () => {
    const ac = new AbortController();
    const reason = new Error("stop writing");
    const failure = new Error("cancellation failed");
    const started = deferred();
    const release = deferred();
    const events = [];
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1)); },
      cancel(error) { events.push(["cancel", error]); throw failure; },
    })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({
      async write() { started.resolve(); await release.promise; events.push("written"); },
      abort(error) { events.push(["abort", error, data.locked, dest.locked]); },
    });
    const rejected = assert.rejects(data.pipeTo(dest, { signal: ac.signal }), err => err === failure);
    await started.promise;
    ac.abort(reason);
    await new Promise(resolve => setImmediate(resolve));
    const duringWrite = [data.locked, dest.locked, ...events];
    release.resolve();
    await rejected;
    assert.deepEqual(duringWrite, [true, true, ["cancel", reason]]);
    assert.deepEqual(events, [["cancel", reason], "written", ["abort", reason, true, true]]);
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  test("preventCancel releases a stalled pipe even when an earlier listener stops abort propagation", async () => {
    const ac = new AbortController();
    ac.signal.addEventListener("abort", event => event.stopImmediatePropagation());
    const reason = new Error("stop stalled read");
    const pulling = deferred();
    let source;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) { source = controller; },
      pull() { pulling.resolve(); },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream();
    const rejected = assert.rejects(data.pipeTo(dest, { signal: ac.signal, preventCancel: true }), err => err === reason);
    await pulling.promise;
    ac.abort(reason);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
    await rejected;
    source.enqueue(Uint8Array.of(42));
    source.close();
    const reader = data.getReader();
    assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(42) });
    assert.equal((await reader.read()).done, true);
    reader.releaseLock();
  });

  test("pipeTo leaves a backpressured replacement unread until the destination is ready", async () => {
    const ac = new AbortController();
    const reason = new Error("stop before first read");
    let pulls = 0;
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      pull(controller) { pulls++; controller.enqueue(Uint8Array.of(42)); },
    }, { highWaterMark: 0 })));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({}, { highWaterMark: 0 });
    const pipe = data.pipeTo(dest, { signal: ac.signal, preventCancel: true });
    await new Promise(resolve => setImmediate(resolve));
    ac.abort(reason);
    await assert.rejects(pipe, err => err === reason);
    assert.equal(pulls, 0);
    await data.cancel();
  });

  for (const abortFirst of [false, true]) {
    test(`preventCancel keeps a chunk enqueued ${abortFirst ? "after" : "before"} an in-flight abort`, async () => {
      const ac = new AbortController();
      const reason = new Error("stop");
      const written = [];
      let cancelled = false;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancelled = true; },
      })));
      client.interceptors.response.use(() => new Response(new ReadableStream({
        pull(controller) {
          if (abortFirst) ac.abort(reason);
          controller.enqueue(Uint8Array.of(42));
          if (!abortFirst) ac.abort(reason);
          controller.enqueue(Uint8Array.of(43));
          controller.close();
        },
      }, { highWaterMark: 0 })));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const dest = new WritableStream({ write(chunk) { written.push(...chunk); } });
      await assert.rejects(data.pipeTo(dest, { preventCancel: true, signal: ac.signal }), err => err === reason);
      assert.equal(cancelled, false);
      assert.deepEqual(written, abortFirst ? [] : [42]);
      const remaining = [];
      for await (const chunk of data) remaining.push(...chunk);
      assert.deepEqual([...written, ...remaining], [42, 43]);
      assert.equal(cancelled, true);
    });
  }

  // Keep the native signal's slots and methods but give it a distinct prototype,
  // as with a signal from a different realm.
  function foreignSignal(ac) {
    const proto = Object.create(EventTarget.prototype, Object.getOwnPropertyDescriptors(AbortSignal.prototype));
    return Object.setPrototypeOf(ac.signal, proto);
  }

  function foreignStream(stream) {
    const proto = Object.getPrototypeOf(stream);
    return Object.setPrototypeOf(stream, Object.create(Object.getPrototypeOf(proto), Object.getOwnPropertyDescriptors(proto)));
  }

  for (const side of ["readable", "writable"]) {
    test(`pipeThrough tracks drain with a foreign ${side}`, async () => {
      let cancelled = false;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancelled = true; },
      })));
      client.interceptors.response.use(() => new Response("replacement"));
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const transform = new TransformStream();
      const stream = foreignStream(transform[side]);
      assert.equal(stream instanceof (side === "readable" ? ReadableStream : WritableStream), false);
      const output = data.pipeThrough(transform);
      assert.equal(output, transform.readable);
      const reader = output.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), "replacement");
      assert.equal((await reader.read()).done, true);
      reader.releaseLock();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true);
    });
  }

  test("pipeTo releases a discarded sibling while a foreign destination awaits its cancellation", async () => {
    const ac = new AbortController();
    const reason = new Error("stop");
    let sibling, cancelled = false;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    client.interceptors.response.use(res => {
      sibling = res.clone();
      return new Response(new ReadableStream({}, { highWaterMark: 0 }));
    });
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = foreignStream(new WritableStream({ abort() { return sibling.body.cancel(); } }));
    assert.equal(dest instanceof WritableStream, false);
    const rejected = assert.rejects(data.pipeTo(dest, { signal: ac.signal }), err => err === reason);
    ac.abort(reason);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, true);
    await rejected;
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  test("pipeThrough tracks drain with a foreign signal", async () => {
    const signal = foreignSignal(new AbortController());
    assert.equal(signal instanceof AbortSignal, false);
    let cancelled = false;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    client.interceptors.response.use(() => new Response("replacement"));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const output = data.pipeThrough(new TransformStream(), { signal });
    assert.equal(await new Response(output).text(), "replacement");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, true);
  });

  test("pipeTo with a foreign signal releases the original while abort awaits a sibling", async () => {
    const ac = new AbortController();
    const signal = foreignSignal(ac);
    const reason = new Error("stop");
    let sibling, cancelled = false;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    client.interceptors.response.use(res => {
      sibling = res.clone();
      return new Response(new ReadableStream({}, { highWaterMark: 0 }));
    });
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream({ abort() { return sibling.body.cancel(); } });
    const rejected = assert.rejects(data.pipeTo(dest, { signal }), err => err === reason);
    ac.abort(reason);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, true);
    await rejected;
    assert.equal(data.locked, false);
    assert.equal(dest.locked, false);
  });

  test("a non-extensible replacement can cancel through a live clone without waiting on its sibling", async () => {
    const reason = new Error("stop");
    let cancelled;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel(reasons) { cancelled = reasons; },
    })));
    client.interceptors.response.use(res => {
      const clone = res.clone();
      const body = new ReadableStream({
        cancel(error) { return clone.body.cancel(error); },
      }, { highWaterMark: 0 });
      return new Response(Object.preventExtensions(body), res);
    });
    const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    assert.equal(data, response.body);
    assert.equal(response.bodyUsed, false);
    assert.equal(cancelled, undefined);
    const pending = data.cancel(reason);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(cancelled, [undefined, reason]);
    await pending;
    assert.equal(response.bodyUsed, true);
  });

  for (const method of ["pipeTo", "pipeThrough", "values", Symbol.asyncIterator]) {
    test(`consuming a replacement with non-configurable ${String(method)} cancels its discarded source`, async () => {
      let cancelled = 0;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancelled++; },
      })));
      client.interceptors.response.use(res => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.of(1));
            controller.close();
          },
        });
        Object.defineProperty(body, method, { value: body[method] });
        return new Response(body, res);
      });
      const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      assert.equal(data, response.body);
      assert.equal(cancelled, 0);
      const bytes = [];
      const dest = new WritableStream({ write(chunk) { bytes.push(...chunk); } });
      if (method === "pipeTo") await data.pipeTo(dest);
      else if (method === "pipeThrough") await data.pipeThrough(new TransformStream()).pipeTo(dest);
      else for await (const chunk of data[method]()) bytes.push(...chunk);
      assert.deepEqual(bytes, [1]);
      assert.equal(cancelled, 1);
    });
  }

  for (const method of ["clone", "cancel", "tee"]) {
    test(`an extensible replacement with non-configurable ${method} tracks cancellation`, async () => {
      let cancelled;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel(reasons) { cancelled = reasons; },
      })));
      client.interceptors.response.use(res => {
        const upstream = res.clone();
        const body = new ReadableStream({
          cancel(reason) { return upstream.body.cancel(reason); },
        }, { highWaterMark: 0 });
        const replacement = new Response(body, res);
        const owner = method === "clone" ? replacement : body;
        Object.defineProperty(owner, method, { value: owner[method] });
        assert.equal(Object.isExtensible(owner), true);
        return replacement;
      });
      const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      assert.equal(data, response.body);
      const clone = method === "clone" ? response.clone() : undefined;
      const [left, right] = method === "tee" ? data.tee() : [response.body, clone?.body];
      const first = left.cancel("first");
      if (right) {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(cancelled, undefined);
      }
      const second = right?.cancel("second");
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(cancelled, [undefined, right ? ["first", "second"] : "first"]);
      await Promise.all([first, second]);
    });
  }

  test("invalid JSON on a non-extensible replacement cancels the discarded upstream", async () => {
    let cancelled = 0;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled++; },
    })));
    client.interceptors.response.use(() => Object.preventExtensions(new Response("{")));
    const { response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    assert.equal(cancelled, 0);
    await assert.rejects(response.json(), SyntaxError);
    assert.equal(response.bodyUsed, true);
    assert.equal(cancelled, 1);
  });

  test("a rejected JSON read on a locked replacement leaves its active reader in control", async () => {
    let cancelled = 0;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled++; },
    })));
    client.interceptors.response.use(() => Object.preventExtensions(new Response(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1)); },
    }))));
    const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const reader = data.getReader();
    await reader.read();
    await assert.rejects(response.json(), TypeError);
    assert.equal(cancelled, 0);
    await reader.cancel();
    reader.releaseLock();
    assert.equal(cancelled, 1);
  });

  test("a non-extensible replacement Response tracks cancellation of both cloned branches", async () => {
    let cancelled;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel(reasons) { cancelled = reasons; },
    })));
    client.interceptors.response.use(res => {
      const upstream = res.clone();
      const body = new ReadableStream({
        cancel(reason) { return upstream.body.cancel(reason); },
      }, { highWaterMark: 0 });
      return Object.preventExtensions(new Response(body, res));
    });
    const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    assert.equal(data, response.body);
    const clone = response.clone();
    const first = response.body.cancel("first");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, undefined);
    const second = clone.body.cancel("second");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(cancelled, [undefined, ["first", "second"]]);
    await Promise.all([first, second]);
  });

  for (const method of ["pipeThrough", "pipeTo"]) {
    test(`${method} validates the first invalid stream before reading later getters`, async () => {
      const client = clientFor(async () => new Response("original"));
      client.interceptors.response.use(() => new Response("replacement"));
      const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const reads = [];
      if (method === "pipeThrough") {
        assert.throws(() => data.pipeThrough({
          get readable() { reads.push("readable"); return {}; },
          get writable() { reads.push("writable"); throw new Error("unexpected writable"); },
        }), TypeError);
        assert.deepEqual(reads, ["readable"]);
      } else {
        await assert.rejects(data.pipeTo({}, {
          get preventAbort() { reads.push("preventAbort"); throw new Error("unexpected options"); },
        }), TypeError);
        assert.deepEqual(reads, []);
      }
      assert.equal(data.locked, false);
      assert.equal(response.bodyUsed, false);
      assert.equal(await response.text(), "replacement");
    });
  }

  test("pipeTo rejects throwing option getters without locking or disturbing the replacement", async () => {
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response("replacement"));
    const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const dest = new WritableStream();
    for (const key of ["signal", "preventCancel", "preventAbort", "preventClose"]) {
      const failure = new Error(key);
      const options = { get [key]() { throw failure; } };
      await assert.rejects(data.pipeTo(dest, options), err => err === failure);
      assert.equal(data.locked, false);
      assert.equal(dest.locked, false);
      assert.equal(response.bodyUsed, false);
    }
    assert.equal(await response.text(), "replacement");
  });

  test("piping an already-closed replacement disturbs the response body", async () => {
    const client = clientFor(async () => new Response("original"));
    client.interceptors.response.use(() => new Response(new ReadableStream({
      start(controller) { controller.close(); },
    })));
    const { data, response } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    assert.equal(response.bodyUsed, false);
    const pipe = data.pipeTo(new WritableStream());
    assert.equal(response.bodyUsed, true);
    await pipe;
    await assert.rejects(response.text(), TypeError);
  });

  test("pipeTo reads a callable options object's signal once and cleans up on drain", async () => {
    let reads = 0;
    let cancelled = false;
    const client = clientFor(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    client.interceptors.response.use(() => new Response("replacement"));
    const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
    const options = Object.defineProperty(() => {}, "signal", {
      get() {
        reads++;
        return new AbortController().signal;
      },
    });
    await data.pipeTo(new WritableStream(), options);
    assert.equal(reads, 1);
    assert.equal(cancelled, true);
  });

  for (const preventCancel of [false, true]) {
    test(`pipeTo source error cleans up before destination abort awaits a clone (preventCancel=${preventCancel})`, async () => {
      const failure = new Error("source failed");
      let sibling;
      let cancelled = false;
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel() { cancelled = true; },
      })));
      client.interceptors.response.use(res => {
        sibling = res.clone();
        return new Response(new ReadableStream({
          pull(controller) { controller.error(failure); },
        }, { highWaterMark: 0 }), res);
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const dest = new WritableStream({
        async abort(reason) {
          assert.equal(reason, failure);
          await sibling.body.cancel();
        },
      });
      const rejected = assert.rejects(data.pipeTo(dest, { preventCancel }), err => err === failure);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true);
      await rejected;
      assert.equal(data.locked, false);
    });
  }

  for (const method of ["pipeTo", "pipeThrough"]) {
    test(`cancelling an independent clone during a healthy ${method} preserves lazy input`, async () => {
      const pulling = deferred();
      const resume = deferred();
      let independent;
      const client = clientFor(async () => new Response("data: still here\n\n"));
      client.interceptors.response.use(res => {
        independent = res.clone();
        let reader;
        return new Response(new ReadableStream({
          async pull(controller) {
            pulling.resolve();
            await resume.promise;
            reader ??= res.body.getReader();
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          },
        }, { highWaterMark: 0 }), res);
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const chunks = [];
      const sink = new WritableStream({ write(chunk) { chunks.push(chunk); } });
      const pipe = method === "pipeTo" ? data.pipeTo(sink) : data.pipeThrough(new TransformStream()).pipeTo(sink);
      await pulling.promise;
      const cancelled = independent.body.cancel();
      resume.resolve();
      await Promise.all([pipe, cancelled]);
      assert.equal(Buffer.concat(chunks).toString(), "data: still here\n\n");
    });

    test(`a cloned ${method} cancels its source while destination abort awaits it`, async () => {
      const cancelled = deferred();
      const aborted = deferred();
      const client = clientFor(async () => new Response(new ReadableStream({
        cancel(reason) { cancelled.resolve(reason); },
      })));
      client.interceptors.response.use(res => res.clone());
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const ac = new AbortController();
      const reason = new Error("stop piping");
      const writable = new WritableStream({
        async abort() {
          await cancelled.promise;
          aborted.resolve();
        },
      });
      const options = { signal: ac.signal };
      let pipe;
      if (method === "pipeTo") pipe = assert.rejects(data.pipeTo(writable, options), err => err === reason);
      else data.pipeThrough({ writable, readable: new ReadableStream() }, options);
      const timeout = setTimeout(() => cancelled.resolve("timed out"), 1000);
      try {
        ac.abort(reason);
        await Promise.all([pipe, aborted.promise]);
        assert.deepEqual(await cancelled.promise, [undefined, reason]);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(data.locked, false);
      } finally {
        clearTimeout(timeout);
      }
    });
  }

  test("pipeThrough with null options releases the lazy clone and its discarded sibling", async () => {
    for (const innerPipe of [false, true]) {
      let cancelled = false;
      const client = clientFor(async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1])); },
        cancel() { cancelled = true; },
      })));
      client.interceptors.response.use(res => {
        const clone = res.clone();
        const body = innerPipe ? clone.body.pipeThrough(new TransformStream(), null) : clone.body;
        let reader;
        return new Response(new ReadableStream({
          async pull(controller) {
            reader ??= body.getReader();
            const step = await reader.read();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          },
          cancel(reason) { return reader.cancel(reason); },
        }, { highWaterMark: 0 }), res);
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const reader = data.pipeThrough(new TransformStream(), null).getReader();
      assert.deepEqual((await reader.read()).value, new Uint8Array([1]));
      await reader.cancel();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true);
      assert.equal(data.locked, false);
    }
  });

  test("deferred cancellation preserves lazy-wrapped original stream across nonterminal pipeTo/cancel/reader failures", async () => {
    const decoder = new TextDecoder();
    const makeLazyStreamCall = async ({ failSource = false, closeSource = false } = {}) => {
      let origCancelled = false;
      const origSource = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("first\n"));
          controller.enqueue(new TextEncoder().encode("second\n"));
          if (closeSource) controller.close();
        },
        cancel() { origCancelled = true; },
      });
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => new Response(origSource, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      }));
      client.interceptors.response.use(res => {
        let inner;
        return new Response(new ReadableStream({
          async pull(controller) {
            if (failSource) {
              controller.error(new Error("source boom"));
              return;
            }
            inner ??= res.body.getReader();
            const step = await inner.read();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          },
          cancel(reason) {
            return inner ? inner.cancel(reason) : res.body.cancel(reason);
          },
        }, { highWaterMark: 0 }), res);
      });
      const result = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      return { stream: result.data, isOrigCancelled: () => origCancelled };
    };

    // 1. pipeTo with preventCancel: true rejected by aborted signal leaves stream readable and preserves original response.
    {
      const { stream, isOrigCancelled } = await makeLazyStreamCall({ closeSource: true });
      const abort = new AbortController();
      abort.abort(new Error("pipe aborted"));
      const dest = new WritableStream({ write() {} });
      await assert.rejects(stream.pipeTo(dest, { preventCancel: true, signal: abort.signal }), /pipe aborted/);
      assert.equal(isOrigCancelled(), false, "aborted pipeTo with preventCancel:true must not cancel original stream");
      const reader = stream.getReader();
      const chunks = [];
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        chunks.push(decoder.decode(step.value));
      }
      assert.deepEqual(chunks, ["first\n", "second\n"]);
    }

    // 2. pipeTo with preventCancel: true rejected by destination error leaves stream readable and preserves original response.
    {
      const { stream, isOrigCancelled } = await makeLazyStreamCall();
      let writes = 0;
      const failingDest = new WritableStream({
        write() {
          writes++;
          throw new Error("dest write fail");
        },
      });
      await assert.rejects(stream.pipeTo(failingDest, { preventCancel: true }), /dest write fail/);
      assert.equal(writes, 1);
      assert.equal(isOrigCancelled(), false, "failed pipeTo with preventCancel:true must not cancel original stream");
      const reader = stream.getReader();
      const next = await reader.read();
      assert.equal(next.done, false);
      assert.equal(decoder.decode(next.value), "second\n");
      await reader.cancel();
      assert.equal(isOrigCancelled(), true, "original stream cancels once remaining branch cancels");
    }

    // 3. pipeTo with preventCancel: true rejected because selected stream itself errored DOES cancel discarded original.
    {
      const { stream, isOrigCancelled } = await makeLazyStreamCall({ failSource: true });
      const okDest = new WritableStream({ write() {} });
      await assert.rejects(stream.pipeTo(okDest, { preventCancel: true }), /source boom/);
      assert.equal(isOrigCancelled(), true, "errored selected stream must still cancel discarded original response");
    }

    // 4. pipeTo with default preventCancel: false rejected by destination error DOES cancel discarded original.
    {
      const { stream, isOrigCancelled } = await makeLazyStreamCall();
      const failingDest = new WritableStream({ write() { throw new Error("dest fail"); } });
      await assert.rejects(stream.pipeTo(failingDest), /dest fail/);
      assert.equal(isOrigCancelled(), true, "pipeTo without preventCancel cancels discarded original on failure");
    }

    // 5. pipeTo into a locked destination does not cancel original stream.
    {
      const { stream, isOrigCancelled } = await makeLazyStreamCall();
      const dest = new WritableStream({ write() {} });
      const writer = dest.getWriter();
      await assert.rejects(stream.pipeTo(dest), TypeError);
      writer.releaseLock();
      assert.equal(isOrigCancelled(), false, "pipeTo into locked destination must not cancel original stream");
      await stream.cancel();
      assert.equal(isOrigCancelled(), true);
    }

    // 6. cancel() on a locked stream rejects without cancelling the original response; reader still reads all chunks.
    {
      const { stream, isOrigCancelled } = await makeLazyStreamCall();
      const reader = stream.getReader();
      await assert.rejects(stream.cancel(), TypeError);
      assert.equal(isOrigCancelled(), false, "rejected cancel() on locked stream must not cancel original stream");
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.equal(decoder.decode(first.value), "first\n");
      const second = await reader.read();
      assert.equal(second.done, false);
      assert.equal(decoder.decode(second.value), "second\n");
      await reader.cancel();
      assert.equal(isOrigCancelled(), true);
    }

    // 7. releaseLock() followed by rejected reader.cancel() / reader.read() preserves original stream.
    {
      const { stream, isOrigCancelled } = await makeLazyStreamCall();
      const reader = stream.getReader();
      reader.releaseLock();
      await assert.rejects(reader.cancel(), TypeError);
      await assert.rejects(reader.read(), TypeError);
      assert.equal(isOrigCancelled(), false, "rejected operations on released reader must not cancel original stream");
      const reader2 = stream.getReader();
      const first = await reader2.read();
      assert.equal(first.done, false);
      assert.equal(decoder.decode(first.value), "first\n");
      await reader2.cancel();
      assert.equal(isOrigCancelled(), true);
    }

    const waitFor = async (predicate, timeoutMs = 500) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      return predicate();
    };

    // 8. Cancelling a lazy wrapper that forwards cancel() to a cloned response does not deadlock,
    // regardless of whether the wrapper reads the clone via getReader(), ReadableStream.from(),
    // an async generator tap, async iterator pull, values(), pipeThrough(), pipeTo(), or tee().
    const cloneWrappers = [
      ["getReader", (cloned) => {
        let inner;
        return new ReadableStream({
          async pull(controller) {
            inner ??= cloned.body.getReader();
            const step = await inner.read();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          },
          cancel(reason) {
            return inner ? inner.cancel(reason) : cloned.body.cancel(reason);
          },
        }, { highWaterMark: 0 });
      }],
      ["ReadableStream.from", (cloned) => ReadableStream.from(cloned.body)],
      ["async-generator-tap", (cloned) => {
        async function* tap(body) {
          for await (const chunk of body) yield chunk;
        }
        return ReadableStream.from(tap(cloned.body));
      }],
      ["async-iterator-return", (cloned) => {
        let iter;
        return new ReadableStream({
          async pull(controller) {
            iter ??= cloned.body[Symbol.asyncIterator]();
            const step = await iter.next();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          },
          cancel() {
            return iter ? iter.return() : cloned.body.cancel();
          },
        }, { highWaterMark: 0 });
      }],
      ["values-return", (cloned) => {
        let iter;
        return new ReadableStream({
          async pull(controller) {
            iter ??= cloned.body.values();
            const step = await iter.next();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          },
          cancel() {
            return iter ? iter.return() : cloned.body.cancel();
          },
        }, { highWaterMark: 0 });
      }],
      ["pipeThrough", (cloned) => cloned.body.pipeThrough(new TransformStream())],
      ["pipeTo-await-cancel", (cloned) => {
        const ts = new TransformStream();
        const pipe = cloned.body.pipeTo(ts.writable);
        const reader = ts.readable.getReader();
        return new ReadableStream({
          async pull(controller) {
            const step = await reader.read();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          },
          async cancel(reason) {
            await reader.cancel(reason);
            await pipe.catch(() => {});
          },
        }, { highWaterMark: 0 });
      }],
      ["tee-wrapper", (cloned) => {
        const [a, b] = cloned.body.tee();
        void b.cancel().catch(() => {});
        return ReadableStream.from(a);
      }],
    ];
    for (const [wrapperName, wrapClone] of cloneWrappers) {
      const modes = wrapperName === "getReader"
        ? ["stream.cancel", "reader.cancel", "for-await-break", "pipeThrough.cancel", "pipeTo-dest-error", "pipeTo-signal-abort", "tee-branches-cancel"]
        : ["pipeTo-dest-error", "pipeThrough.cancel", "for-await-break", "stream.cancel"];
      for (const mode of modes) {
        let origController;
        let origCancelled = false;
        const origSource = new ReadableStream({
          start(controller) {
            origController = controller;
            controller.enqueue(new TextEncoder().encode("event-1\n"));
          },
          cancel() { origCancelled = true; },
        });
        const cloneWrapClient = createClient(createConfig({
          baseUrl: "https://admin.example",
          fetch: async () => new Response(origSource, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        }));
        cloneWrapClient.interceptors.response.use(res => {
          const cloned = res.clone();
          return new Response(wrapClone(cloned), cloned);
        });
        const { data } = await sdk.getApiV1AdminAuditStream({ client: cloneWrapClient, throwOnError: true });
        const deadline = setTimeout(() => {
          try { origController.close(); } catch {}
        }, 1500);
        let raceTimer;
        try {
          const raced = Promise.race([
            (async () => {
              if (mode === "stream.cancel") {
                if (wrapperName === "async-generator-tap") {
                  // An async generator only enters `for await (const c of cloned.body)` on first pull.
                  const r = data.getReader();
                  await r.read();
                  r.releaseLock();
                }
                await data.cancel();
              } else if (mode === "reader.cancel") {
                const reader = data.getReader();
                await reader.cancel();
              } else if (mode === "for-await-break") {
                for await (const _chunk of data) break;
              } else if (mode === "pipeThrough.cancel") {
                const piped = data.pipeThrough(new TransformStream());
                await piped.cancel();
                await waitFor(() => origCancelled);
              } else if (mode === "pipeTo-dest-error") {
                const failing = new WritableStream({ write() { throw new Error("dest boom"); } });
                await assert.rejects(data.pipeTo(failing), /dest boom/);
                await waitFor(() => origCancelled);
              } else if (mode === "pipeTo-signal-abort") {
                const ac = new AbortController();
                ac.abort(new Error("aborted pipe"));
                const okDest = new WritableStream({ write() {} });
                await assert.rejects(data.pipeTo(okDest, { signal: ac.signal }), /aborted pipe/);
              } else if (mode === "tee-branches-cancel") {
                const [a, b] = data.tee();
                const cancelA = a.cancel();
                await Promise.resolve();
                assert.equal(origCancelled, false, "cancelling one tee branch must not cancel original before sibling finishes");
                await Promise.all([cancelA, b.cancel()]);
              }
              return "completed";
            })(),
            new Promise((_, reject) => {
              raceTimer = setTimeout(() => reject(new Error(`deadlocked on ${wrapperName}/${mode}`)), 1000);
            }),
          ]);
          assert.equal(await raced, "completed");
          assert.equal(await waitFor(() => origCancelled), true, `${wrapperName}/${mode} must cancel original stream without deadlocking`);
        } finally {
          clearTimeout(deadline);
          clearTimeout(raceTimer);
        }
      }
    }

    // 8b. Multiple discarded sibling clones do not recursively cancel each other on pipe failure.
    for (const wrapperKind of ["getReader", "ReadableStream.from"]) {
      let origController;
      let origCancelled = false;
      const origSource = new ReadableStream({
        start(controller) {
          origController = controller;
          controller.enqueue(new TextEncoder().encode("event-1\n"));
        },
        cancel() { origCancelled = true; },
      });
      const multiCloneClient = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => new Response(origSource, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      }));
      // Interceptor 1 returns a clone (leaves original + clone1 both observed),
      // Interceptor 2 clones again (leaves original + clone1 + clone2 all observed),
      // Interceptor 3 wraps clone3 lazily so original, clone1, and clone2 are all discarded siblings.
      multiCloneClient.interceptors.response.use(res => res.clone());
      multiCloneClient.interceptors.response.use(res => res.clone());
      multiCloneClient.interceptors.response.use(res => {
        const cloned = res.clone();
        if (wrapperKind === "ReadableStream.from") {
          return new Response(ReadableStream.from(cloned.body), cloned);
        }
        let inner;
        return new Response(new ReadableStream({
          async pull(controller) {
            inner ??= cloned.body.getReader();
            const step = await inner.read();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          },
          cancel(reason) {
            return inner ? inner.cancel(reason) : cloned.body.cancel(reason);
          },
        }, { highWaterMark: 0 }), cloned);
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client: multiCloneClient, throwOnError: true });
      const deadline = setTimeout(() => { try { origController.close(); } catch {} }, 1500);
      try {
        const failing = new WritableStream({ write() { throw new Error("dest boom multi-clone"); } });
        await assert.rejects(data.pipeTo(failing), (err) => {
          assert.equal(err?.message, "dest boom multi-clone", `expected destination error, got ${err}`);
          return true;
        });
        assert.equal(await waitFor(() => origCancelled), true, `${wrapperKind} multi-clone must cancel original cleanly`);
      } finally {
        clearTimeout(deadline);
      }
    }

    // 9. Releasing a reader immediately after a completed read (or on an already-closed/errored replacement stream)
    // still cancels the discarded live original response, while releasing on a live readable stream keeps it open.
    {
      const makeClosedReplacementCall = async (makeReplacementBody) => {
        let origCancelled = false;
        const origSource = new ReadableStream({
          cancel() { origCancelled = true; },
        });
        const client = createClient(createConfig({
          baseUrl: "https://admin.example",
          fetch: async () => new Response(origSource, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        }));
        client.interceptors.response.use(() => new Response(makeReplacementBody(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }));
        const result = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
        return { stream: result.data, isOrigCancelled: () => origCancelled };
      };

      // 9a. Immediate releaseLock() right after starting read() on already-closed stream.
      {
        const { stream, isOrigCancelled } = await makeClosedReplacementCall(
          () => new ReadableStream({ start(c) { c.close(); } }),
        );
        const reader = stream.getReader();
        const readPromise = reader.read();
        reader.releaseLock();
        const step = await readPromise;
        assert.equal(step.done, true);
        assert.equal(isOrigCancelled(), true, "immediate releaseLock after closed read must cancel original");
      }

      // 9b. releaseLock() without read() on already-closed stream.
      {
        const { stream, isOrigCancelled } = await makeClosedReplacementCall(
          () => new ReadableStream({ start(c) { c.close(); } }),
        );
        const reader = stream.getReader();
        reader.releaseLock();
        assert.equal(isOrigCancelled(), true, "releaseLock on already-closed stream must cancel original");
      }

      // 9c. releaseLock() immediately after draining the final queued chunk of a closed stream.
      {
        const { stream, isOrigCancelled } = await makeClosedReplacementCall(
          () => new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("only\n"));
              c.close();
            },
          }),
        );
        const reader = stream.getReader();
        const step = await reader.read();
        assert.equal(step.done, false);
        assert.equal(decoder.decode(step.value), "only\n");
        reader.releaseLock();
        assert.equal(isOrigCancelled(), true, "releaseLock after final chunk of closed stream must cancel original");
      }

      // 9d. releaseLock() on already-errored stream cancels original.
      {
        const { stream, isOrigCancelled } = await makeClosedReplacementCall(
          () => new ReadableStream({ start(c) { c.error(new Error("already failed")); } }),
        );
        const reader = stream.getReader();
        reader.closed.catch(() => {});
        reader.releaseLock();
        assert.equal(isOrigCancelled(), true, "releaseLock on already-errored stream must cancel original");
      }

      // 9e. Synchronous releaseLock() -> getReader() on a live readable stream neither locks nor cancels original.
      {
        const { stream, isOrigCancelled } = await makeLazyStreamCall();
        const r1 = stream.getReader();
        r1.releaseLock();
        const r2 = stream.getReader();
        assert.equal(isOrigCancelled(), false, "releasing reader on live stream must not cancel original");
        const first = await r2.read();
        assert.equal(first.done, false);
        assert.equal(decoder.decode(first.value), "first\n");
        await r2.cancel();
        assert.equal(isOrigCancelled(), true);
      }
    }

    // 10. pipeThrough(ts, { preventCancel: true }) cancels discarded original once the internal pipe settles on drain,
    // preserves original on early cancel of output, and cancels original if source errors.
    {
      // 10a. Drain via getReader() and via Response.text().
      for (const drainMode of ["getReader", "responseText"]) {
        let origCancelled = false;
        const origSource = new ReadableStream({
          cancel() { origCancelled = true; },
        });
        const client = createClient(createConfig({
          baseUrl: "https://admin.example",
          fetch: async () => new Response(origSource, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        }));
        client.interceptors.response.use(() => new Response("data: ok\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }));
        const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
        const piped = data.pipeThrough(new TransformStream(), { preventCancel: true });
        if (drainMode === "getReader") {
          const reader = piped.getReader();
          const chunks = [];
          for (;;) {
            const step = await reader.read();
            if (step.done) break;
            chunks.push(decoder.decode(step.value));
          }
          assert.equal(chunks.join(""), "data: ok\n\n");
        } else {
          assert.equal(await new Response(piped).text(), "data: ok\n\n");
        }
        assert.equal(await waitFor(() => origCancelled), true, `draining pipeThrough({ preventCancel: true }) via ${drainMode} must cancel original`);
      }

      // 10b. Early cancel of pipeThrough({ preventCancel: true }) preserves unread source and original.
      {
        const { stream, isOrigCancelled } = await makeLazyStreamCall();
        const piped = stream.pipeThrough(
          new TransformStream(undefined, { highWaterMark: 1 }, { highWaterMark: 0 }),
          { preventCancel: true },
        );
        const pipedReader = piped.getReader();
        const first = await pipedReader.read();
        assert.equal(first.done, false);
        assert.equal(decoder.decode(first.value), "first\n");
        await pipedReader.cancel();
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(isOrigCancelled(), false, "cancelling pipeThrough({ preventCancel: true }) output must preserve original");
        assert.equal(stream.locked, false);
        const reader = stream.getReader();
        const step = await reader.read();
        assert.equal(step.done, false);
        assert.equal(decoder.decode(step.value), "second\n");
        await reader.cancel();
        assert.equal(isOrigCancelled(), true);
      }

      // 10c. Source error during pipeThrough({ preventCancel: true }) cancels discarded original.
      {
        const { stream, isOrigCancelled } = await makeLazyStreamCall({ failSource: true });
        const piped = stream.pipeThrough(new TransformStream(), { preventCancel: true });
        await assert.rejects(piped.getReader().read(), /source boom/);
        assert.equal(await waitFor(() => isOrigCancelled()), true, "errored source in pipeThrough({ preventCancel: true }) must cancel original");
      }
    }

    // 11. Calling iterator.return() while iterator.next() is pending does not prematurely cancel
    // the lazy source and preserves the pending chunk(s).
    {
      let origCancelled = false;
      const origSource = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("pending-1\n"));
          c.enqueue(new TextEncoder().encode("pending-2\n"));
        },
        cancel() { origCancelled = true; },
      });
      const gates = [];
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => new Response(origSource, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      }));
      client.interceptors.response.use(res => {
        let reader;
        return new Response(new ReadableStream({
          async pull(controller) {
            await new Promise(resolve => gates.push(resolve));
            reader ??= res.body.getReader();
            const step = await reader.read();
            if (step.done) controller.close();
            else controller.enqueue(step.value);
          },
          cancel(reason) {
            return reader ? reader.cancel(reason) : res.body.cancel(reason);
          },
        }, { highWaterMark: 0 }), res);
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const iter = data[Symbol.asyncIterator]();
      const p1 = iter.next();
      const p2 = iter.next();
      const pRet = iter.return("stopped");
      await waitFor(() => gates.length >= 1);
      assert.equal(origCancelled, false, "iterator.return() while next() is pending must not prematurely cancel original");
      gates.shift()();
      const r1 = await p1;
      assert.equal(r1.done, false);
      assert.equal(decoder.decode(r1.value), "pending-1\n");
      await waitFor(() => gates.length >= 1);
      assert.equal(origCancelled, false, "original must remain open until all queued pending next() calls finish");
      gates.shift()();
      const r2 = await p2;
      assert.equal(r2.done, false);
      assert.equal(decoder.decode(r2.value), "pending-2\n");
      const rRet = await pRet;
      assert.deepEqual(rRet, { value: "stopped", done: true });
      assert.equal(await waitFor(() => origCancelled), true, "original must cancel once pending next() and return() complete");
    }

    // 12. Deferred cleanup retries when an original body's reader lock is released asynchronously
    // during (or after) wrapper cancellation.
    for (const variant of [
      "lazy-async-release-on-cancel",
      "lazy-async-gen-finally-release",
      "lazy-preventCancel-values-gen",
      "eager-async-release-on-cancel",
      "eager-post-cancel-timer-release",
      "lazy-post-cancel-timer-release",
    ]) {
      for (const trigger of (variant === "lazy-async-release-on-cancel"
        ? ["stream.cancel", "reader.cancel", "for-await-break", "pipeTo-dest-error", "pipeTo-signal-abort", "pipeThrough.cancel"]
        : ["stream.cancel", "reader.cancel"])) {
        let origCancelled = false;
        const origSource = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("chunk-1\n"));
            c.enqueue(new TextEncoder().encode("chunk-2\n"));
          },
          cancel() { origCancelled = true; },
        });
        const client = createClient(createConfig({
          baseUrl: "https://admin.example",
          fetch: async () => new Response(origSource, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        }));
        client.interceptors.response.use(res => {
          if (variant === "lazy-async-gen-finally-release") {
            async function* tap(body) {
              const r = body.getReader();
              try {
                for (;;) {
                  const step = await r.read();
                  if (step.done) return;
                  yield step.value;
                }
              } finally {
                r.releaseLock();
              }
            }
            return new Response(ReadableStream.from(tap(res.body)), res);
          }
          if (variant === "lazy-preventCancel-values-gen") {
            async function* tap(body) {
              for await (const chunk of body.values({ preventCancel: true })) yield chunk;
            }
            return new Response(ReadableStream.from(tap(res.body)), res);
          }
          let reader = variant.startsWith("eager-") ? res.body.getReader() : undefined;
          return new Response(new ReadableStream({
            async pull(controller) {
              reader ??= res.body.getReader();
              const step = await reader.read();
              if (step.done) controller.close();
              else controller.enqueue(step.value);
            },
            async cancel() {
              if (variant.endsWith("-post-cancel-timer-release")) {
                const r = reader;
                setTimeout(() => r?.releaseLock(), 10);
                return;
              }
              await new Promise(resolve => setTimeout(resolve, 5));
              reader?.releaseLock();
            },
          }, { highWaterMark: 0 }), res);
        });
        const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
        if (trigger === "stream.cancel") {
          const r = data.getReader();
          const first = await r.read();
          assert.equal(first.done, false);
          r.releaseLock();
          await data.cancel();
        } else if (trigger === "reader.cancel") {
          const r = data.getReader();
          const first = await r.read();
          assert.equal(first.done, false);
          await r.cancel();
        } else if (trigger === "for-await-break") {
          for await (const _chunk of data) break;
        } else if (trigger === "pipeTo-dest-error") {
          const failing = new WritableStream({ write() { throw new Error("dest fail"); } });
          await assert.rejects(data.pipeTo(failing), /dest fail/);
        } else if (trigger === "pipeTo-signal-abort") {
          const ac = new AbortController();
          const dest = new WritableStream({
            async write() {
              ac.abort(new Error("mid-pipe abort"));
              await new Promise(resolve => setTimeout(resolve, 5));
            },
          });
          await assert.rejects(data.pipeTo(dest, { signal: ac.signal }), /mid-pipe abort/);
        } else if (trigger === "pipeThrough.cancel") {
          const piped = data.pipeThrough(new TransformStream());
          const r = piped.getReader();
          await r.read();
          await r.cancel();
        }
        assert.equal(
          await waitFor(() => origCancelled),
          true,
          `${variant} (${trigger}) must cancel original once reader lock is released asynchronously`,
        );
      }
    }

    // 13. pipeThrough({ writable, readable }) with an independent already-closed or cancelled readable
    // does not prematurely cancel the lazy source or drop pending writable input.
    for (const readableMode of ["already-closed", "early-cancelled"]) {
      let origClosedOrCancelled = false;
      const origSource = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("part-1\n"));
          c.enqueue(new TextEncoder().encode("part-2\n"));
          c.close();
        },
        cancel() { origClosedOrCancelled = true; },
      });
      const client = createClient(createConfig({
        baseUrl: "https://admin.example",
        fetch: async () => new Response(origSource, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      }));
      const pullGates = [];
      client.interceptors.response.use(res => {
        let reader;
        return new Response(new ReadableStream({
          async pull(controller) {
            await new Promise(resolve => pullGates.push(resolve));
            reader ??= res.body.getReader();
            const step = await reader.read();
            if (step.done) {
              origClosedOrCancelled = true;
              controller.close();
            } else {
              controller.enqueue(step.value);
            }
          },
          cancel(reason) {
            return reader ? reader.cancel(reason) : res.body.cancel(reason);
          },
        }, { highWaterMark: 0 }), res);
      });
      const { data } = await sdk.getApiV1AdminAuditStream({ client, throwOnError: true });
      const received = [];
      let writableClosed = false;
      const writable = new WritableStream({
        write(chunk) { received.push(decoder.decode(chunk)); },
        close() { writableClosed = true; },
      });
      const readable = readableMode === "already-closed"
        ? new ReadableStream({ start(c) { c.close(); } })
        : new ReadableStream({ start(c) { c.enqueue("independent"); } });

      const out = data.pipeThrough({ writable, readable });
      if (readableMode === "already-closed") {
        const step = await out.getReader().read();
        assert.equal(step.done, true);
      } else {
        await out.cancel();
      }
      // Give the pipe a turn; the lazy source must NOT have been cancelled by out finishing.
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(origClosedOrCancelled, false, `${readableMode} independent readable must not prematurely cancel lazy source`);

      // Release all pulls and verify every chunk reaches writable intact.
      for (let i = 0; i < 3; i++) {
        await waitFor(() => pullGates.length >= 1);
        pullGates.shift()();
      }
      assert.equal(await waitFor(() => writableClosed), true, `${readableMode} writable must finish receiving all chunks`);
      assert.deepEqual(received, ["part-1\n", "part-2\n"]);
    }
  });
}
