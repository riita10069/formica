/** web の検索の一件。text は検索の索引が返す抜粋で、ページの全文ではない。 */
export interface WebSearchResult {
  readonly title?: string;
  readonly url?: string;
  readonly text: string;
  readonly publishedAt?: string;
}

/** web の検索。本番は AgentCore Web Search で、問い合わせは Amazon の索引に送られ、ほかの検索エンジンには渡らない。 */
export interface WebSearch {
  search(query: string, options?: { readonly maxResults?: number; readonly domains?: readonly string[] }): Promise<readonly WebSearchResult[]>;
}

/** 読んだページ。text は本文の文字だけで、HTML の印は落とす。 */
export interface WebPage {
  readonly url: string;
  readonly title?: string;
  readonly text: string;
}

/** ページを読む道具。本番は AgentCore Browser で、cluster の外の AWS の環境で開くので、formica の VPC から外へ出ない。 */
export interface WebFetcher {
  fetch(url: string): Promise<WebPage>;
}

/**
 * 読んでよい URL か。固定層の web.fetchDomains に当たる https の名前だけを許す。IP アドレスや localhost は名前に当たっても拒む。
 * 読む先を固定層で絞るのは、builder がコードや秘密を URL に詰めて外へ送れないようにするため。
 */
export function fetchRefusal(url: string, domains: readonly string[]): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `Not a URL: ${url.slice(0, 120)}`;
  }
  if (parsed.protocol !== "https:") return "Only https URLs can be read.";
  if (parsed.username !== "" || parsed.password !== "") return "URLs with credentials cannot be read.";
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":") || host.endsWith(".internal") || host.endsWith(".local")) return `${host} is not a public name.`;
  if (!domains.some((d) => domainMatches(host, d))) return `${host} is not on the fixed layer's list of sites the agents may read.`;
  return undefined;
}

/** *.example.com は example.com の下の名前に、example.com はその名前だけに当たる。 */
export function domainMatches(host: string, domain: string): boolean {
  const d = domain.toLowerCase();
  if (d.startsWith("*.")) return host.endsWith(d.slice(1)) && host.length > d.length - 1;
  return host === d;
}

/** HTML から本文の文字を取り出す。script と style は中身ごと落とし、ブロックの区切りは改行にする。 */
export function htmlText(html: string): { title?: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const body = html
    .replace(/<(head|title|script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/pre|\/section|\/article|\/header|\/footer|\/nav|\/main|\/table|\/ul|\/ol|\/blockquote)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "");
  const decode = (s: string) =>
    s
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
      .replace(/&amp;/g, "&");
  const text = decode(body)
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, i, lines) => line !== "" || (i > 0 && lines[i - 1] !== ""))
    .join("\n")
    .trim();
  return { ...(title === undefined ? {} : { title: decode(title).trim() }), text };
}
