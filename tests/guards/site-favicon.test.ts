import { describe, it, expect } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The site's favicon is a CRAWLABLE FILE, and this guard is what keeps it one.
 *
 * `docs/index.html` shipped its icon as `<link rel="icon" href="data:image/svg+xml,…">`. Every
 * browser rendered it, so nothing looked wrong from the inside — and Google, which fetches the
 * icon with its crawler, had no URL to fetch and showed the generic globe in the search result
 * instead of the brand. The defect was invisible in review and invisible locally: it exists only
 * in the gap between "the page shows an icon" and "the crawler can reach one".
 *
 * So the rule asserted here is the one Google documents ("Define a favicon to show in search
 * results"): the icon is a URL under `docs/`, it is SQUARE, and it is bigger than 48px on a side,
 * which is the size it RECOMMENDS (the hard minimum is 8x8). The multiple-of-48 rule asserted
 * below is this repo's own tidy convention for picking the size, not a Google requirement. Note
 * also what the format list says: BMP, GIF, ICO, PNG, JPEG, PPM, TIFF — SVG is NOT a supported
 * favicon format for Search, so an SVG-only icon would be eligible for browsers and invisible to
 * the crawler. A `data:` URI is refused outright — it is the exact regression this file exists
 * for.
 */

const ROOT = join(__dirname, "..", "..");
const SITE = join(ROOT, "docs");
const INDEX = join(SITE, "index.html");

/** The `<link rel="icon"|"apple-touch-icon" …>` tags, as written. */
function iconLinks(html: string): string[] {
  return [...html.matchAll(/<link\b[^>]*\brel="(?:icon|apple-touch-icon)"[^>]*>/g)].map((m) => m[0]);
}

/** The value of one attribute in a tag, or undefined. */
function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`${name}="([^"]*)"`).exec(tag);
  return m?.[1];
}

/** Width and height off a PNG's IHDR — the file's own answer, not the tag's claim. */
function pngSize(path: string): { width: number; height: number } {
  const buf = readFileSync(path);
  expect(buf.subarray(0, 8).toString("hex"), `${path} is not a PNG`).toBe("89504e470d0a1a0a");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe("the site's favicon", () => {
  const links = iconLinks(readFileSync(INDEX, "utf8"));

  it("is declared with a real URL, never a data: URI", () => {
    expect(links.length).toBeGreaterThan(0);
    for (const tag of links) {
      const href = attr(tag, "href") ?? "";
      expect(href, `a data: URI has no address a crawler can fetch: ${tag}`).not.toMatch(/^data:/i);
      expect(href, `empty href in ${tag}`).not.toBe("");
    }
  });

  it("points at files that exist, inside docs/", () => {
    for (const tag of links) {
      const href = attr(tag, "href")!;
      expect(href, "an absolute URL would leave this guard blind").not.toMatch(/^https?:|^\//);
      const path = join(SITE, href);
      expect(existsSync(path), `${href} is linked but not in the tree`).toBe(true);
      expect(statSync(path).isFile(), `${href} is not a file`).toBe(true);
    }
  });

  it("ships a square PNG at the size the tag claims, bigger than 48px, on our own 48px grid", () => {
    const pngs = links.filter((tag) => attr(tag, "type") === "image/png");
    expect(pngs.length, "the site declares no PNG icon").toBeGreaterThan(0);
    for (const tag of pngs) {
      const href = attr(tag, "href")!;
      const { width, height } = pngSize(join(SITE, href));
      expect(width, `${href} is not square`).toBe(height);
      expect(attr(tag, "sizes"), `${href} does not declare its size`).toBe(`${width}x${height}`);
      expect(width, `${href}: the recommended size is bigger than 48x48`).toBeGreaterThan(48);
      expect(width % 48, `${href}: the repo picks icon sizes on a 48px grid`).toBe(0);
    }
  });

  it("answers the bare /favicon.ico every browser probes, with a large enough entry", () => {
    const ico = join(SITE, "favicon.ico");
    expect(existsSync(ico), "docs/favicon.ico is what /favicon.ico resolves to on Pages").toBe(true);
    const buf = readFileSync(ico);
    expect(buf.readUInt16LE(2), "not an .ico directory").toBe(1);
    const count = buf.readUInt16LE(4);
    expect(count).toBeGreaterThan(0);
    const sizes = Array.from({ length: count }, (_, n) => buf[6 + 16 * n]); // 0 means 256
    expect(Math.max(...sizes.map((s) => (s === 0 ? 256 : s)))).toBeGreaterThanOrEqual(48);
  });

  it("has an apple-touch-icon big enough to be one", () => {
    const tag = links.find((t) => /rel="apple-touch-icon"/.test(t));
    expect(tag, "iOS gets no home-screen icon").toBeTruthy();
    const { width, height } = pngSize(join(SITE, attr(tag!, "href")!));
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(180);
  });
});
