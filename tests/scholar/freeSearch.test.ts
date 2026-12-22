import { afterAll, beforeAll, describe, it, expect, vi, beforeEach } from "vitest";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { searchYahooFree, scrapeArticleLocal } from "../../src/scholar/freeSearch.js";

// Mock the global fetch API
const originalFetch = global.fetch;

describe("Free Local Search & Scraping (Zero-Config Fallback)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("searchYahooFree", () => {
    it("should parse standard Yahoo Search HTML results and extract links", async () => {
      // Create a mock Yahoo Search HTML response using the `.algo` class
      const mockYahooHtml = `
        <html>
          <body>
            <div class="algo">
              <h3 class="title"><a href="https://example.com/result1">Result 1 Title</a></h3>
              <div class="compText">Snippet 1 text</div>
            </div>
            <div class="algo">
              <h3 class="title"><a href="https://example.com/result2">Result 2 Title</a></h3>
              <div class="compText">Snippet 2 text</div>
            </div>
          </body>
        </html>
      `;

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(mockYahooHtml, { status: 200, statusText: "OK" })
      );

      const results = await searchYahooFree("test query", 2);
      
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("https://search.yahoo.com/search?p=test%20query"),
        expect.any(Object)
      );

      expect(results.length).toBe(2);
      expect(results[0].url).toBe("https://example.com/result1");
      expect(results[0].title).toBe("Result 1 Title");
      expect(results[1].url).toBe("https://example.com/result2");
    });

    // Expected values below were measured with cheerio 1.2.0, the parser 20.23.0 used, on the same HTML.
    const parse = async (html: string, limit = 5) => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response(html, { status: 200, statusText: "OK" }));
      return (await searchYahooFree("q", limit)).map(result => [result.title, result.url, result.snippet]);
    };
    const result = (href: string, title: string, snippet = "") =>
      `<div class="algo"><h3><a href="${href}">${title}</a></h3><div class="compText">${snippet}</div></div>`;

    it("reads <noscript> as text, as 20.23.0 did: no help link, no fallback duplicate, its text kept", async () => {
      expect(await parse(`<noscript>${result("https://e.com/x", "X")}</noscript>${result("https://e.com/a", "A", "a")}`))
        .toEqual([["A", "https://e.com/a", "a"]]);
      expect(await parse(`<body><div class="algo"><noscript><a href="https://help.e.com">help</a></noscript>
        <noscript><a href="https://r.y.com/RU=%E0%A4%A/RK=0">bad</a></noscript><h3><a href="https://e.com/a">A</a></h3></div></body>`))
        .toEqual([["A", "https://e.com/a", ""]]);
      expect(await parse(`<body><div class="algo"><h3><a href="https://e.com/a"><noscript>A &amp; <b>B</b></noscript></a></h3></div></body>`))
        .toEqual([["A &amp; <b>B</b>", "https://e.com/a", ""]]);
    });

    it("treats <template> as 20.23.0 did", async () => {
      // A page-level search finds results inside a template.
      expect(await parse(`<body><template>${result("https://e.com/t", "T")}</template>${result("https://e.com/a", "A")}</body>`))
        .toEqual([["T", "https://e.com/t", ""], ["A", "https://e.com/a", ""]]);
      // Inside an ordinary result, a template's link is not taken, but its text counts.
      expect(await parse(`<body><div class="algo"><template><a href="https://e.com/t">t</a></template><h3><a href="https://e.com/a">A<template>B</template></a></h3></div></body>`))
        .toEqual([["AB", "https://e.com/a", ""]]);
      // A result sitting directly in a template's contents searches nested templates too.
      expect(await parse(`<template><div class="algo"><h3><template>T <a href="https://e.com/n">`))
        .toEqual([["T", "https://e.com/n", ""]]);
      // A template inside SVG is an ordinary element.
      expect(await parse(`<body><div class="algo"><svg><template><a href="https://e.com/s">S</a></template></svg><h3>Title</h3></div></body>`))
        .toEqual([["Title", "https://e.com/s", ""]]);
    });

    it("takes the last of an SVG or MathML link's href attributes, as 20.23.0 did", async () => {
      const after = result("https://e.com/b", "B");
      expect(await parse(`<div class="algo"><svg><a href="https://e.com/H" xlink:href="https://e.com/X"></a></svg><h3>A</h3></div>${after}`, 2))
        .toEqual([["A", "https://e.com/X", ""], ["B", "https://e.com/b", ""]]);
      expect(await parse(`<div class="algo"><svg><a xlink:href="https://e.com/X" href="https://e.com/H"></a></svg><h3>A</h3></div>${after}`, 2))
        .toEqual([["A", "https://e.com/H", ""], ["B", "https://e.com/b", ""]]);
      expect(await parse(`<div class="algo"><svg><a href="" xlink:href="https://e.com/X"></a></svg><h3>A</h3></div>${after}`, 2))
        .toEqual([["A", "https://e.com/X", ""], ["B", "https://e.com/b", ""]]);
      expect(await parse(`<div class="algo"><svg><a href="https://r.y.com/RU=%E0%A4%A/RK=0" xlink:href="https://e.com/X"></a></svg><h3>A</h3></div>${after}`, 2))
        .toEqual([["A", "https://e.com/X", ""], ["B", "https://e.com/b", ""]]);
      expect(await parse(`<div class="algo"><math><a href="https://e.com/H" xlink:href="https://e.com/X"></a></math><h3>A</h3></div>${after}`, 2))
        .toEqual([["A", "https://e.com/X", ""], ["B", "https://e.com/b", ""]]);
    });

    it("finds nothing inside a <template> that is itself a result, as 20.23.0 did", async () => {
      expect(await parse(`<template><template class="algo"><h3><a href="https://e.com/N">N</a></h3></template></template>${result("https://e.com/b", "B")}`, 1))
        .toEqual([["B", "https://e.com/b", ""]]);
      expect(await parse(`<template><template class="algo"><h3><a href="https://r.y.com/RU=%E0%A4%A/RK=0">N</a></h3></template></template>${result("https://e.com/b", "B")}${result("https://e.com/c", "C")}`, 2))
        .toEqual([["B", "https://e.com/b", ""], ["C", "https://e.com/c", ""]]);
    });

    it("keeps nested results, class matching and entities as 20.23.0 did", async () => {
      expect(await parse(`<div class="algo"><h3><a href="https://e.com/o">O</a></h3><div class="algo"><h3><a href="https://e.com/i">I</a></h3></div></div>`))
        .toEqual([["OI", "https://e.com/o", ""], ["I", "https://e.com/i", ""]]);
      expect(await parse(`<div class="x\talgo"><h3><a href="https://e.com/tab">T</a></h3></div><div class="algo\u00a0x"><h3><a href="https://e.com/nbsp">N</a></h3></div><div class="ALGO"><h3><a href="https://e.com/up">U</a></h3></div><div class="algox"><h3><a href="https://e.com/no">no</a></h3></div>`))
        .toEqual([["T", "https://e.com/tab", ""], ["N", "https://e.com/nbsp", ""]]);
      expect(await parse(result("https://e.com/a?x=1&amp;y=2", "A &amp; B &lt;c&gt;", "s&eacute;")))
        .toEqual([["A & B <c>", "https://e.com/a?x=1&y=2", "sé"]]);
    });

    it("no longer installs cheerio or css-what (GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff)", () => {
      const root = new URL("../../", import.meta.url);
      const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
      const lock = JSON.parse(readFileSync(new URL("package-lock.json", root), "utf8"));
      expect(manifest.dependencies).not.toHaveProperty("cheerio");
      expect(Object.keys(lock.packages).filter(path => /node_modules\/(cheerio|cheerio-select|css-what|css-select)$/.test(path))).toEqual([]);
    });

    it("installs one parse5, with the fix for GHSA-wp8c-jm64-5g84, and survives the input that crashed it", async () => {
      const root = new URL("../../", import.meta.url);
      const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
      const lock = JSON.parse(readFileSync(new URL("package-lock.json", root), "utf8"));
      expect(manifest.dependencies.parse5).toBe("^8.1.1");
      const copies = Object.entries<{ version: string }>(lock.packages).filter(([path]) => /node_modules\/parse5$/.test(path));
      expect(copies.map(([path]) => path)).toEqual(["node_modules/parse5"]);
      const [major, minor, patch] = copies[0][1].version.split(".").map(Number);
      expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThanOrEqual(8_001_001);
      const html = "\uDC00\uDC00" + '<div class="algo"><h3><a href="https://example.com/1">Result</a></h3><div class="compText">Text</div></div>';
      global.fetch = vi.fn().mockResolvedValue({ ok: true, text: async () => html });
      expect(await searchYahooFree("q")).toEqual([{ title: "Result", url: "https://example.com/1", snippet: "Text" }]);
    });

    it("should handle Yahoo redirect URLs and extract the clean destination URL", async () => {
      // Yahoo often wraps URLs in redirects like:
      // https://r.search.yahoo.com/_ylt=.../RU=https://real-site.com/article/RK=...
      const mockYahooHtml = `
        <html>
          <body>
            <div class="algo">
              <h3 class="title"><a href="https://r.search.yahoo.com/_ylt=abc/RU=https://real-site.com/article/RK=0">Redirect Title</a></h3>
              <div class="compText">Snippet 1</div>
            </div>
            <div class="algo">
              <h3 class="title"><a href="https://r.search.yahoo.com/_ylt=def/RU=http%3A%2F%2Fencoded-site.com%2Fpath/RK=0">Encoded Title</a></h3>
              <div class="compText">Snippet 2</div>
            </div>
          </body>
        </html>
      `;

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(mockYahooHtml, { status: 200, statusText: "OK" })
      );

      const results = await searchYahooFree("redirect test", 2);
      
      expect(results.length).toBe(2);
      // The logic should extract the 'RU=' part and decode it
      expect(results[0].url).toBe("https://real-site.com/article");
      expect(results[1].url).toBe("http://encoded-site.com/path");
    });

    it("should elegantly handle empty search results", async () => {
      // HTML without any matching class names
      const mockYahooHtml = `<html><body><div>No results found for your query.</div></body></html>`;

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(mockYahooHtml, { status: 200, statusText: "OK" })
      );

      const results = await searchYahooFree("empty query", 3);
      
      expect(results.length).toBe(0);
    });

    it("should throw an error if Yahoo Search fails (e.g. 429 Too Many Requests)", async () => {
      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response("Too Many Requests", { status: 429, statusText: "Too Many Requests" })
      );

      await expect(searchYahooFree("blocked query", 3)).rejects.toThrow("Yahoo Search failed with status: 429");
    });

    it("should handle malformed Yahoo Search HTML without crashing", async () => {
      // If Yahoo changes their HTML structure significantly, it should return an empty array, not crash.
      const malformedHtml = `<html><body><div class="algo">just some text no tags</div></body></html>`;

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(malformedHtml, { status: 200, statusText: "OK" })
      );

      const results = await searchYahooFree("malformed query", 3);
      
      expect(results.length).toBe(0);
    });

    it("should correctly limit the number of search results returned", async () => {
      const mockYahooHtml = `
        <html>
          <body>
            <div class="algo"><h3 class="title"><a href="https://example.com/1">Result 1</a></h3></div>
            <div class="algo"><h3 class="title"><a href="https://example.com/2">Result 2</a></h3></div>
            <div class="algo"><h3 class="title"><a href="https://example.com/3">Result 3</a></h3></div>
            <div class="algo"><h3 class="title"><a href="https://example.com/4">Result 4</a></h3></div>
          </body>
        </html>
      `;

      vi.spyOn(global, "fetch").mockResolvedValueOnce(
        new Response(mockYahooHtml, { status: 200, statusText: "OK" })
      );

      // Request only LIMIT=2
      const results = await searchYahooFree("limit query", 2);
      
      expect(results.length).toBe(2);
      expect(results[0].url).toBe("https://example.com/1");
      expect(results[1].url).toBe("https://example.com/2");
    });
  });

  // scrapeArticleLocal no longer uses global.fetch: it resolves the host,
  // validates every answer, then connects over a pinned lookup so the name
  // cannot be re-resolved to a local address (DNS rebinding). A fetch spy
  // therefore intercepts nothing — these serve real HTML over loopback
  // instead, which exercises resolution, pinning and parsing together.
  describe("scrapeArticleLocal", () => {
    const ARTICLE_HTML = `
      <!DOCTYPE html>
      <html>
        <head><title>My Awesome Article</title></head>
        <body>
          <nav>This is a menu, it should be ignored by Readability.</nav>
          <article>
            <h1>Main Article Heading</h1>
            <p>This is the first paragraph with some <strong>bold</strong> text.</p>
            <div class="ads">Buy our product!</div>
            <p>This is the second paragraph.</p>
          </article>
          <footer>Copyright 2026</footer>
        </body>
      </html>
    `;
    const NO_TITLE_HTML = `
      <!DOCTYPE html>
      <html>
        <head></head>
        <body>
          <article>
            <p>This article has plenty of content but absolutely no title tags or headings!</p>
            <p>Just some paragraphs for readability to latch onto.</p>
          </article>
        </body>
      </html>
    `;

    let server: Server;
    let origin: string;
    let previousDevMode: string | undefined;

    beforeAll(async () => {
      previousDevMode = process.env.PRISM_DEV_MODE;
      // Loopback targets are refused in production; this suite serves its
      // fixtures locally, so it opts in explicitly.
      process.env.PRISM_DEV_MODE = "1";

      server = createServer((req, res) => {
        if (req.url === "/forbidden") {
          res.writeHead(403, "Forbidden");
          res.end("Forbidden");
          return;
        }
        if (req.url === "/empty") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<html><head><title>Empty</title></head><body></body></html>`);
          return;
        }
        if (req.url === "/no-title") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(NO_TITLE_HTML);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(ARTICLE_HTML);
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      origin = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
      if (previousDevMode === undefined) delete process.env.PRISM_DEV_MODE;
      else process.env.PRISM_DEV_MODE = previousDevMode;
      await new Promise<void>((done) => server.close(() => done()));
    });

    it("should fetch an article, parse with Readability, and output clean Markdown", async () => {
      const scraped = await scrapeArticleLocal(`${origin}/article`);

      expect(scraped.title).toBe("My Awesome Article");
      expect(scraped.content).toContain("# Main Article Heading");
      expect(scraped.content).toContain("This is the first paragraph with some **bold** text.");
      expect(scraped.content).toContain("This is the second paragraph.");

      // Readability should strip out nav and footer, Turndown shouldn't see them
      expect(scraped.content).not.toContain("This is a menu");
      expect(scraped.content).not.toContain("Copyright");
    });

    it("should throw an error if the URL cannot be fetched (e.g., 403 Forbidden cloudflare block)", async () => {
      await expect(scrapeArticleLocal(`${origin}/forbidden`))
        .rejects.toThrow(/Failed to fetch article HTML: 403/);
    });

    it("should throw an error if Readability cannot parse the main content", async () => {
      await expect(scrapeArticleLocal(`${origin}/empty`))
        .rejects.toThrow("Readability could not parse the article content.");
    });

    it("should handle articles with missing titles gracefully, reverting to Unknown Title", async () => {
      const scraped = await scrapeArticleLocal(`${origin}/no-title`);

      expect(scraped.title).toBe("Unknown Title");
      expect(scraped.content).toContain("This article has plenty of content");
    });

    it("refuses a public URL whose name resolves to this machine", async () => {
      // The rebinding shape: string checks pass, resolution betrays it.
      process.env.PRISM_DEV_MODE = "";
      await expect(scrapeArticleLocal(`${origin}/article`))
        .rejects.toThrow(/loopback/i);
      process.env.PRISM_DEV_MODE = "1";
    });
  });
});
