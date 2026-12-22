import { JSDOM } from 'jsdom';
import { parse as parseHtml, type DefaultTreeAdapterMap } from 'parse5';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { lookup as dnsLookupCb } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { promisify } from 'node:util';

const dnsLookup = promisify(dnsLookupCb) as (
    hostname: string,
    options: { all: true; verbatim: boolean },
) => Promise<{ address: string; family: number }[]>;

export interface FreeSearchResult {
    title: string;
    url: string;
    snippet: string;
}

export interface LocalArticle {
    title: string;
    content: string; // Markdown content
    excerpt?: string;
    byline?: string;
}

type HtmlNode = DefaultTreeAdapterMap['node'];
type HtmlElement = DefaultTreeAdapterMap['element'];

// Result pages are read as cheerio 1.x read them (Prism 20.23.0 and earlier), without its selector engine. parse5 8.1
// follows the HTML standard more closely on malformed pages (a foreign end tag, &#13; in a table).
// parse5 with scripting enabled, so <noscript> holds raw text. Measured against cheerio 1.2.0 (css-select): a
// page-level search reaches into <template> contents; a search inside a result reaches into them only when the result
// sits directly in a <template>'s contents (its parent is not an element), otherwise it stops at them; text includes
// them. A <template> inside <svg> or MathML is an ordinary foreign element. A class matches as css-select matches it.
const isElement = (node: HtmlNode): node is HtmlElement => 'tagName' in node;
const childNodesOf = (node: HtmlNode): HtmlNode[] => ('childNodes' in node ? node.childNodes : []);
const templateContentOf = (node: HtmlNode): HtmlNode[] | undefined =>
    node.nodeName === 'template' && 'content' in node ? (node as DefaultTreeAdapterMap['template']).content.childNodes : undefined;

/** Elements below `root` (never `root` itself), in document order. */
function descendantElements(root: HtmlNode, intoTemplates: boolean): HtmlElement[] {
    const found: HtmlElement[] = [];
    const childrenOf = (node: HtmlNode) => (intoTemplates && templateContentOf(node)) || childNodesOf(node);
    // Like cheerio's children(): a <template> result's own children are not its contents, so nothing lies below it.
    const stack = childNodesOf(root).slice().reverse();
    while (stack.length) {
        const node = stack.pop()!;
        if (!isElement(node)) continue;
        found.push(node);
        const children = childrenOf(node);
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    return found;
}

/** The text of `root` and everything below it. */
function textOf(root: HtmlNode): string {
    let text = '';
    const stack: HtmlNode[] = [root];
    while (stack.length) {
        const node = stack.pop()!;
        if (node.nodeName === '#text') { text += (node as DefaultTreeAdapterMap['textNode']).value; continue; }
        if (node.nodeName === '#comment') continue;
        const children = templateContentOf(node) ?? childNodesOf(node);
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    return text;
}

/** The last attribute with this name, as cheerio's tree keeps it (SVG and MathML can carry both href and xlink:href). */
const attributeOf = (element: HtmlElement, name: string) => {
    for (let i = element.attrs.length - 1; i >= 0; i--) if (element.attrs[i].name === name) return element.attrs[i].value;
    return undefined;
};
const hasClass = (element: HtmlElement, name: string) => {
    const value = attributeOf(element, 'class');
    // css-select's (?:^|\s)name(?:$|\s): one of the pieces between whitespace characters is the name.
    return value !== undefined && value.split(/\s/).includes(name);
};

/**
 * Searches Yahoo Web Search and parses the HTML results.
 * Yahoo provides a reliable HTML fallback that does not block basic automated browser requests.
 */
export async function searchYahooFree(query: string, limit: number = 5): Promise<FreeSearchResult[]> {
    const searchUrl = `https://search.yahoo.com/search?p=${encodeURIComponent(query)}`;

    const response = await fetch(searchUrl, {
        method: 'GET',
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
        throw new Error(`Yahoo Search failed with status: ${response.status}`);
    }

    const html = await response.text();
    const document = parseHtml(html, { scriptingEnabled: true });
    const results: FreeSearchResult[] = [];

    for (const elem of descendantElements(document, true).filter(element => hasClass(element, 'algo'))) {
        if (results.length >= limit) break;
        const inside = descendantElements(elem, !(elem.parentNode && isElement(elem.parentNode)));

        const link = inside.find(element => element.tagName === 'a');
        const rawUrl = (link && attributeOf(link, 'href')) || '';
        let url = rawUrl;
        
        // Yahoo wraps outbound links in a redirector. Decode the actual target URL.
        if (rawUrl.includes('/RU=')) {
            const afterRu = rawUrl.split('/RU=')[1];
            if (afterRu) {
                const targetUrl = afterRu.split('/RK=')[0];
                url = decodeURIComponent(targetUrl);
            }
        }

        const title = inside.filter(element => element.tagName === 'h3').map(textOf).join('').trim();
        const snippet = inside.filter(element => hasClass(element, 'compText')).map(textOf).join('').trim();

        if (url && title) {
            results.push({ title, url, snippet });
        }
    }

    return results;
}

/**
 * Fetches an article's HTML, extracts clean content via Readability, 
 * and converts it to Markdown using Turndown.
 */
/** Classification of a scrape target's host. */
export type HostClass = 'public' | 'loopback' | 'private';

function classifyIPv4(octets: number[]): HostClass {
    const [a, b] = octets;
    if (a === 127) return 'loopback';          // 127.0.0.0/8 — not just 127.0.0.1
    if (a === 0) return 'loopback';            // 0.0.0.0/8 routes to the local host
    if (a === 10) return 'private';            // RFC1918
    if (a === 172 && b >= 16 && b <= 31) return 'private';
    if (a === 192 && b === 168) return 'private';
    if (a === 169 && b === 254) return 'private'; // link-local + cloud metadata
    if (a === 100 && b >= 64 && b <= 127) return 'private'; // CGNAT
    if (a === 192 && b === 0) return 'private';   // IETF protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return 'private'; // benchmarking
    if (a >= 224) return 'private';            // multicast + reserved
    return 'public';
}

function parseIPv4(host: string): number[] | null {
    const parts = host.split('.');
    if (parts.length !== 4) return null;
    const octets: number[] = [];
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const value = Number(part);
        if (value > 255) return null;
        octets.push(value);
    }
    return octets;
}

/**
 * Classify a URL's host.
 *
 * Exported so the bypass table can be asserted directly. String-prefix checks
 * are not sufficient here: `URL.hostname` keeps the brackets on IPv6 literals,
 * 127.0.0.0/8 is far wider than 127.0.0.1, and 0.0.0.0 and IPv4-mapped IPv6
 * both reach the local host.
 */
export function classifyScrapeHost(rawHost: string): HostClass {
    // URL.hostname returns IPv6 literals bracketed — strip the brackets. Node
    // keeps a trailing '.' on named hosts (localhost. still resolves to
    // 127.0.0.1), and that dot otherwise defeats every suffix check below.
    const host = rawHost.toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.+$/, '');

    if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
    if (host.endsWith('.internal') || host.endsWith('.local')) return 'private';

    const ipv4 = parseIPv4(host);
    if (ipv4) return classifyIPv4(ipv4);

    if (host.includes(':')) {
        if (host === '::1') return 'loopback';
        if (host === '::' ) return 'loopback';

        // Prefixes that carry an IPv4 address in their low 32 bits. Node
        // rewrites ::ffff:127.0.0.1 to ::ffff:7f00:1, so both the dotted and
        // hex-pair spellings have to decode.
        const embedding = /^(?:::ffff|64:ff9b(?::1)?::?)[:]?(.+)$/.exec(host);
        if (embedding) {
            const suffix = embedding[1];
            const dotted = parseIPv4(suffix);
            if (dotted) return classifyIPv4(dotted);
            const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
            if (hexPair) {
                const high = parseInt(hexPair[1], 16);
                const low = parseInt(hexPair[2], 16);
                return classifyIPv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
            }
            // Reserved translation prefix with an undecodable tail — not public.
            return 'private';
        }
        if (/^64:ff9b:/.test(host)) return 'private';           // NAT64 (RFC 6052/8215)
        if (/^f[cd][0-9a-f]{2}:/.test(host)) return 'private';  // fc00::/7 unique-local
        if (/^fe[89ab][0-9a-f]:/.test(host)) return 'private';  // fe80::/10 link-local
        return 'public';
    }

    return 'public';
}

/**
 * Reject scrape targets that point at the local host or an internal network.
 *
 * The URL reaching here comes from search-engine output, so it is
 * attacker-influenceable via SEO poisoning. A successful fetch would be
 * persisted into the memory corpus, so this fails closed.
 */
export function assertSafeScrapeTarget(url: string, devMode: boolean): void {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error('Invalid URL: could not be parsed');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`Invalid URL: protocol ${parsed.protocol} is not allowed`);
    }
    const hostClass = classifyScrapeHost(parsed.hostname);
    if (hostClass === 'private') {
        // Never allowed, even in dev mode: on a shared LAN these can reach
        // other machines, and 169.254.169.254 is cloud metadata.
        throw new Error('Invalid URL: private network URLs not allowed');
    }
    if (hostClass === 'loopback' && !devMode) {
        throw new Error('Invalid URL: loopback URLs not allowed in production (set PRISM_DEV_MODE=1 to allow)');
    }
}

/** Max article HTML accepted, so a hostile endpoint cannot stream us to death. */
const MAX_ARTICLE_BYTES = 8 * 1024 * 1024;

/**
 * Resolve a hostname and validate every address it answers with.
 *
 * The string checks above only see the hostname, so a name the attacker
 * controls can pass them and still resolve to 127.0.0.1 (DNS rebinding).
 * Returns the address to connect to, which the caller pins so the name is
 * never resolved a second time.
 */
export async function resolveAndValidateHost(
    hostname: string,
    devMode: boolean,
): Promise<{ address: string; family: number }[]> {
    const bracketless = hostname.replace(/^\[|\]$/g, '');

    // A literal address needs no lookup; assertSafeScrapeTarget already ruled on it.
    if (net.isIP(bracketless) !== 0) {
        return [{ address: bracketless, family: net.isIP(bracketless) }];
    }

    let resolved: { address: string; family: number }[];
    try {
        resolved = await dnsLookup(hostname, { all: true, verbatim: true });
    } catch (err) {
        throw new Error(`Invalid URL: could not resolve ${hostname}`);
    }
    if (resolved.length === 0) {
        throw new Error(`Invalid URL: ${hostname} resolved to no addresses`);
    }

    // Reject if ANY answer is non-public. A name that resolves to both a
    // public and a private address is the rebinding shape itself, so picking
    // the "good" one would just make the attack racy instead of blocked.
    for (const entry of resolved) {
        const hostClass = classifyScrapeHost(entry.address);
        if (hostClass === 'private') {
            throw new Error(
                `Invalid URL: ${hostname} resolves to a private address (${entry.address})`,
            );
        }
        if (hostClass === 'loopback' && !devMode) {
            throw new Error(
                `Invalid URL: ${hostname} resolves to a loopback address (${entry.address})`,
            );
        }
    }
    // Every answer is validated, so returning all of them keeps Node's
    // dual-stack fallback working. Pinning only the first would fail whenever
    // a host's leading AAAA is unreachable, which plain fetch handles.
    return resolved;
}

/**
 * GET an article over a connection pinned to a pre-validated address.
 *
 * Node's fetch would resolve the name again inside the request, which
 * reopens the rebinding window between our check and the connection
 * (TOCTOU). Supplying `lookup` guarantees the socket goes to the address we
 * validated, while the URL still supplies the Host header and TLS SNI.
 */
function fetchPinned(url: URL, addresses: { address: string; family: number }[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const transport = url.protocol === 'https:' ? https : http;
        const req = transport.request(
            url,
            {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                },
                // Node calls this in two shapes: with { all: true } it wants an
                // array of { address, family } (autoSelectFamily, the default
                // since Node 20), otherwise the (err, address, family) form.
                // Answering the wrong one yields "Invalid IP address: undefined".
                lookup: (_hostname: string, options: { all?: boolean }, callback: Function) => {
                    if (options && options.all) {
                        callback(null, addresses);
                    } else {
                        callback(null, addresses[0].address, addresses[0].family);
                    }
                },
            },
            (res) => {
                const status = res.statusCode ?? 0;
                if (status >= 300 && status < 400) {
                    // Matches the previous redirect: 'error' behaviour — a
                    // redirect is a second target that was never validated.
                    res.destroy();
                    reject(new Error(`Failed to fetch article HTML: refusing redirect (${status})`));
                    return;
                }
                if (status < 200 || status >= 300) {
                    res.destroy();
                    reject(new Error(`Failed to fetch article HTML: ${status} ${res.statusMessage ?? ''}`.trim()));
                    return;
                }
                let size = 0;
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > MAX_ARTICLE_BYTES) {
                        res.destroy();
                        reject(new Error(`Failed to fetch article HTML: exceeded ${MAX_ARTICLE_BYTES} bytes`));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                res.on('error', reject);
            },
        );
        req.setTimeout(15_000, () => {
            req.destroy(new Error('Failed to fetch article HTML: timed out after 15000ms'));
        });
        req.on('error', reject);
        req.end();
    });
}

export async function scrapeArticleLocal(url: string): Promise<LocalArticle> {
    // SSRF protection: reject private/internal URLs.
    // Set PRISM_DEV_MODE=1 to allow loopback hosts during local dev (testing
    // against a local docs server, internal wiki, etc.). The flag is
    // intentionally OFF in production deploys.
    const devMode = process.env.PRISM_DEV_MODE === '1' || process.env.NODE_ENV === 'development';
    assertSafeScrapeTarget(url, devMode);

    // Then resolve, validate every answer, and pin the connection to it.
    const parsed = new URL(url);
    const addresses = await resolveAndValidateHost(parsed.hostname, devMode);
    const html = await fetchPinned(parsed, addresses);
    
    // Create a virtual DOM for Readability to traverse
    const doc = new JSDOM(html, { url });
    
    // Extract the article content like Firefox Reader View
    const reader = new Readability(doc.window.document as unknown as Document);
    const article = reader.parse();

    if (!article) {
        throw new Error("Readability could not parse the article content.");
    }

    // Convert the cleaned HTML to Markdown
    const turndownService = new TurndownService({
        headingStyle: 'atx',
        codeBlockStyle: 'fenced'
    });
    const markdown = turndownService.turndown(article.content || '');

    return {
        title: article.title || 'Unknown Title',
        content: markdown,
        excerpt: article.excerpt || undefined,
        byline: article.byline || undefined
    };
}
