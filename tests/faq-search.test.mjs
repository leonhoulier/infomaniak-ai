import assert from "node:assert/strict";
import { test } from "node:test";
import { Documentation } from "../dist/documentation.js";

test("published FAQ search returns only trusted, localized article links and publication dates", async () => {
  const calls = [];
  const docs = new Documentation(async (url, init) => {
    calls.push(String(url));
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert(
      !new Headers(init.headers).has("authorization") && !new Headers(init.headers).has("cookie"),
    );
    assert.equal(url.origin + url.pathname, "https://api.infomaniak.com/2/faqs");
    assert.deepEqual([...url.searchParams.keys()], ["q", "lang", "per_page"]);
    return Response.json({
      result: "success",
      data: [
        {
          id: 1552,
          title: "Configure DMARC",
          slug: "//evil.invalid",
          updated_at: "2026-12-17T14:56:26.000000Z",
          content_text: "unwanted",
        },
        { id: 1552, title: "Duplicate" },
        { id: 404, title: "Unpublished", is_published: false },
      ],
    });
  });
  for (const lang of ["en", "fr", "es", "it", "de"]) {
    const found = await docs.search({ query: "DMARC", language: lang });
    assert.equal(found.search_method, "published_faqs");
    assert.equal(found.returned, 1);
    assert.equal(found.results[0].source_updated_at, "2026-12-17T14:56:26.000Z");
    assert(found.results[0].url.startsWith("https://www.infomaniak.com/" + lang + "/"));
    assert.match(found.results[0].url, /\/faq\/1552$/);
    assert.doesNotMatch(JSON.stringify(found), /evil|unwanted|Unpublished|Duplicate/);
  }
  for (const query of ["private.example.com", "a@private.example", "192.0.2.1", "token=private"])
    await assert.rejects(docs.search({ query }));
  assert.equal(calls.length, 5);
});
test("unsupported search languages and temporary errors use localized HTML without following API redirects", async () => {
  const calls = [];
  const docs = new Documentation(async (url) => {
    calls.push(url.hostname);
    if (url.hostname === "api.infomaniak.com")
      return Response.redirect("https://external.invalid/");
    return new Response("<main><a href='/en/support/faq/1552'>DMARC</a></main>", {
      headers: { "content-type": "text/html" },
    });
  });
  for (const language of ["en", "nl", "pt"])
    assert.equal((await docs.search({ language, query: "DMARC" })).search_method, "html");
  assert.deepEqual(calls, ["api.infomaniak.com", ...Array(3).fill("www.infomaniak.com")]);
});
test("cancelled FAQ search cannot fall through to another request", async () => {
  const c = new AbortController();
  let calls = 0;
  const docs = new Documentation(async () => {
    calls++;
    c.abort();
    throw new Error("cancel");
  });
  await assert.rejects(docs.search({ query: "SPF" }, c.signal));
  assert.equal(calls, 1);
});
