/**
 * エージェントの context に入る文章から、秘密に見える値を消す。Issue の本文やコメントに貼られたトークン、web のページ、MCP の
 * 応答、sandbox で読んだファイルの中身は、どれもモデルに渡れば会話の記録に残り、モデルがそれを PR やコメントに書き写せる。
 * gitleaks の規則に倣い、形の決まった鍵は形で見つけ、`password=` のような汎用の代入は値の乱雑さ (entropy) で見分ける。
 * 汎用の規則を形だけで当てると、`token = config.token` や `password: hunter2` の説明まで消し、文章が読めなくなるため。
 */

export interface Redaction {
  readonly text: string;
  /** 消した値の種類。一つの値に一つずつ、見つけた順に並ぶ。 */
  readonly found: string[];
}

/** 文字ごとの Shannon entropy (bit)。乱数から作った鍵は 4 を超え、英単語やパスは 3 前後に留まる。 */
export function entropy(value: string): number {
  if (value === "") return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  const length = [...value].length;
  for (const count of counts.values()) {
    const p = count / length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * 文書や試験に載る見本の値。AWS の文書の AKIAIOSFODNN7EXAMPLE のように、見本と分かる語を含む値は消さない。消すと、文書を
 * 読んで説明する役割が、どこに何を書けばよいかを読めなくなる。
 */
const PLACEHOLDER = /example|sample|dummy|placeholder|changeme|your[_-]?|xxxx|\*{3,}|<[^>]*>|\$\{|\{\{|redacted/i;

type Rule = {
  readonly kind: string;
  readonly pattern: RegExp;
  /** 消す値の捕獲の番号。無ければ一致の全体を消す。前後の鍵の名前や区切りは残し、何が消えたかを読めるようにする。 */
  readonly group?: number;
  /** 一致を秘密とみなすか。汎用の規則で、見本や変数の参照を外すために使う。 */
  readonly accept?: (value: string) => boolean;
};

/** 汎用の代入の値が、乱数から作った秘密らしいか。 */
function randomLooking(value: string): boolean {
  if (PLACEHOLDER.test(value)) return false;
  // 変数や関数の参照、メンバーの参照、環境変数の展開は秘密そのものではない。
  if (/^[$%@&]|[()]/.test(value) || /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/.test(value)) return false;
  // 小文字の単語をつないだだけの値は、設定の名前や秘密の置き場の名前。
  if (/^[a-z]+(?:[-_.][a-z]+)*$/.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((c) => c.test(value)).length;
  if (value.length >= 16) return entropy(value) >= 3.5 && classes >= 2;
  return value.length >= 10 && entropy(value) >= 3.2 && classes >= 3;
}

const notPlaceholder = (value: string) => !PLACEHOLDER.test(value);

/** 秘密の値が終わる文字。引用符、空白、区切りの記号で値は終わる。 */
const VALUE = "[^\\s\"'`,;<>()\\[\\]{}]";

/**
 * 規則の繰り返しには上限を付ける。道具の結果は数十万文字になりうり、上限の無い繰り返しは、一致しない長い並びの各位置から
 * 末尾まで探し直して、時間が文字数の二乗で延びる。上限は本物の鍵の長さより十分に長く取る。
 */
const RULES: readonly Rule[] = [
  // 鍵の全体を消す。BEGIN から END までを一つの値とし、END が切れて無ければ、続く base64 の行までを消す。base64 の行は行の
  // 終わりまで base64 のものだけを数え、鍵のあとに続く文章の語を巻き込まない。
  {
    kind: "private-key",
    pattern: /-----BEGIN[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]{0,16384}?-----END[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----|(?:\r?\n(?:[A-Za-z0-9+/=]{16,}|[A-Za-z0-9+/]{1,15}={1,2}|[A-Za-z-]+: [^\n]*)?(?=\r?\n|$))*)/g,
  },
  { kind: "anthropic-api-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{32,300}/g, accept: notPlaceholder },
  // OpenAI の鍵。古い形は T3BlbkFJ (OpenAI の base64) を含み、新しい形は sk-proj- のように種類の頭が付く。
  { kind: "openai-api-key", pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,300}/g, accept: notPlaceholder },
  { kind: "openai-api-key", pattern: /\bsk-[A-Za-z0-9_-]{20,100}T3BlbkFJ[A-Za-z0-9_-]{20,100}/g, accept: notPlaceholder },
  { kind: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g, accept: notPlaceholder },
  { kind: "github-token", pattern: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g, accept: notPlaceholder },
  { kind: "slack-token", pattern: /\bxox[abprs]-(?:[A-Za-z0-9]{1,64}-){1,8}[A-Za-z0-9]{1,64}\b/g, accept: (v) => v.length >= 20 && notPlaceholder(v) },
  { kind: "slack-token", pattern: /\bxapp-\d-[A-Z0-9]+-\d+-[a-z0-9]+\b/g, accept: notPlaceholder },
  { kind: "slack-webhook", pattern: /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/_-]{20,}/g, accept: notPlaceholder },
  { kind: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, accept: notPlaceholder },
  { kind: "stripe-key", pattern: /\b[rs]k_live_[A-Za-z0-9]{20,}\b/g, accept: notPlaceholder },
  { kind: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, accept: notPlaceholder },
  // JWT は頭と中身の二つが base64url の JSON ({"...) で始まるので、eyJ が二度続く。
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: "aws-access-key-id", pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g, accept: notPlaceholder },
  // AWS の secret は形が決まらない 40 文字なので、名前の付いた代入のときだけ形で消す。名前の無いものは、鍵の ID の近くで探す。
  {
    kind: "aws-secret-access-key",
    pattern: /(aws_?secret_?(?:access_?)?key|secret_?access_?key|SecretAccessKey)(["']?\s*(?:[:=]|=>)\s*["']?)([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi,
    group: 3,
    accept: notPlaceholder,
  },
  { kind: "bearer-token", pattern: /\b(Bearer|Basic|token)(\s+)([A-Za-z0-9._~+/-]{20,2048}=*)/g, group: 3, accept: randomLooking },
  // URL に埋めた利用者の password。user:pass@host の pass だけを消す。
  { kind: "url-password", pattern: /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]{1,256}:)([^\s@/]{3,256})(?=@)/gi, group: 2, accept: notPlaceholder },
  // 汎用の代入。鍵の名前に秘密らしい語を含み、値が乱数らしいものだけを消す。鍵の名前は名前の文字の並びの頭から始める。頭を
  // 決めないと、長い一続きの文字のどの位置からも名前を探し直し、大きな道具の結果で時間が文字数の二乗で延びる。
  {
    kind: "generic-secret",
    pattern: new RegExp(
      `(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,64}(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|credentials?)[A-Za-z0-9_.-]{0,64})(["']?\\s*(?::=|=>|[:=])\\s*["']?)(${VALUE}{8,512})`,
      "gi",
    ),
    group: 3,
    accept: randomLooking,
  },
];

/** AWS の鍵の ID のあとに置かれた、名前の無い 40 文字の secret。credentials の CSV や、ID と secret を並べて貼った文章に出る。 */
const AWS_PAIR = /\b((?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16})\b([\s\S]{1,200}?)(?<![A-Za-z0-9/+])([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/g;

const marker = (kind: string) => `[redacted ${kind}]`;

/**
 * 秘密に見える値を `[redacted <種類>]` に替える。何度通しても同じ結果になり、二度目は何も見つけない。替えた印は空白と括弧を
 * 含むので、どの規則にも当たらない。
 */
export function redactSecrets(text: string): Redaction {
  const found: string[] = [];
  let out = text;
  // 鍵の ID と対になった secret は、ID を消す前に探す。ID が消えると、対を見分けられない。
  out = out.replace(AWS_PAIR, (whole, id: string, between: string, secret: string) => {
    if (!/[0-9]/.test(secret) || !/[A-Z]/.test(secret) || !/[a-z]/.test(secret) || PLACEHOLDER.test(secret) || PLACEHOLDER.test(id)) return whole;
    found.push("aws-secret-access-key");
    return `${id}${between}${marker("aws-secret-access-key")}`;
  });
  for (const rule of RULES) {
    out = out.replace(rule.pattern, (...args: unknown[]) => {
      const whole = args[0] as string;
      const groups = args.slice(1, -2) as (string | undefined)[];
      const value = rule.group === undefined ? whole : (groups[rule.group - 1] ?? "");
      if (rule.accept !== undefined && !rule.accept(value)) return whole;
      found.push(rule.kind);
      if (rule.group === undefined) return marker(rule.kind);
      return `${groups.slice(0, rule.group - 1).join("")}${marker(rule.kind)}${groups.slice(rule.group).filter((g) => g !== undefined).join("")}`;
    });
  }
  return { text: out, found };
}

/** 消したことを知らせる一行。モデルが値を推し量ったり、消えた値を探しに行ったりしないよう、消した数だけを伝える。 */
export const redactionNote = (count: number): string => `[formica] removed ${count} secret-looking value(s) from this text.`;
