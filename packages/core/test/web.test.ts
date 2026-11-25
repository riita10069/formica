import { describe, expect, it } from "vitest";
import { domainMatches, fetchRefusal, htmlText } from "../src/index.ts";

describe("web", () => {
  const domains = ["nodejs.org", "*.readthedocs.io"];

  it("reads only https pages on the sites the fixed layer lists", () => {
    expect(fetchRefusal("https://nodejs.org/api/fs.html", domains)).toBeUndefined();
    expect(fetchRefusal("https://pino.readthedocs.io/en/latest/", domains)).toBeUndefined();
    expect(fetchRefusal("http://nodejs.org/", domains)).toMatch(/https/);
    expect(fetchRefusal("https://evil.example/?q=secret", domains)).toMatch(/not on the fixed layer/);
    // 名前に見せかけた別のサイト、IP、localhost、認証情報付きの URL は読まない。
    expect(fetchRefusal("https://nodejs.org.evil.example/", domains)).toBeDefined();
    expect(fetchRefusal("https://169.254.169.254/latest/meta-data", ["169.254.169.254"])).toMatch(/public name/);
    expect(fetchRefusal("https://localhost/", ["localhost"])).toMatch(/public name/);
    expect(fetchRefusal("https://user:pw@nodejs.org/", domains)).toMatch(/credentials/);
    expect(fetchRefusal("not a url", domains)).toMatch(/Not a URL/);
    expect(fetchRefusal("https://nodejs.org/", [])).toBeDefined();
  });

  it("matches a wildcard only below its name", () => {
    expect(domainMatches("a.readthedocs.io", "*.readthedocs.io")).toBe(true);
    expect(domainMatches("readthedocs.io", "*.readthedocs.io")).toBe(false);
    expect(domainMatches("xreadthedocs.io", "*.readthedocs.io")).toBe(false);
  });

  it("turns HTML into its text without scripts, styles or tags", () => {
    const page = htmlText("<html><head><title>fs &amp; you</title><style>p{}</style></head><body><script>alert(1)</script><h1>File system</h1><p>Read&nbsp;files.</p><ul><li>a</li><li>b</li></ul></body></html>");
    expect(page.title).toBe("fs & you");
    expect(page.text).toBe("File system\nRead files.\n- a\n- b");
    // header の要素は head と取り違えず、中身を残す。
    expect(htmlText("<header>Docs</header><p>x</p>").text).toBe("Docs\nx");
  });
});
