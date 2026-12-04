import { describe, expect, it } from "vitest";
import { entropy, redactSecrets } from "../src/secrets.ts";

// 試験の値は実在しない。形だけを本物に合わせ、ソースに本物の鍵の形を置いて secret scanning に当たらないよう、つないで作る。
const join = (...parts: string[]) => parts.join("");
const AWS_ID = join("AKIA", "Q3EGHT2NWZPLX7RD");
const AWS_SECRET = join("wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYzq9Xk2LmNo");
const GH = join("ghp_", "R8f3kQz9LmN2pX7vT4wY6sB1cD5eF0gH9jK2");
const PAT = join("github_pat_", "11ABCDEFG0aBcDeFgHiJkL_mNoPqRsTuVwXyZ0123456789abcdefghijKLMNOPQRSTUV");
const SLACK = join("xoxb-", "1234567890-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx");
const ANTHROPIC = join("sk-ant-", "api03-", "Zq8Xw7Vu6Ts5Rq4Po3Nm2Lk1Jh0Gf9Ed8Cb7Aa6Zz5Yy4Xx3Ww2Vv1");
const OPENAI = join("sk-proj-", "Ab3De6Gh9Jk2Mn5Pq8St1Vw4Yz7Bc0Ef3Hi6Kl9No2Qr5Tu8");
const GOOGLE = join("AIza", "SyD3k9Qx7Lm2Np5Rt8Vw1Yz4Bc6Ef0Gh3Jk");
const BEARER = join("Zk3m9QxL", "7vB2nR8t", "W4yP6sD1");
const CLIENT_SECRET = join("Qm8vXr2L", "p9Zt4Kw7Bn3Y");
const JWT = join("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk");
const PEM = [join("-----BEGIN ", "RSA PRIVATE KEY-----"), "MIIEpAIBAAKCAQEA3Tz2mr7SZiAMfQyuvBjM2r8hgRmNvQ", "q4Xk3Lp0Zr9Wt2Yb8Vc1Nf6Hj", join("-----END ", "RSA PRIVATE KEY-----")].join("\n");

describe("redactSecrets", () => {
  it.each([
    ["aws-access-key-id", `key ${AWS_ID} here`],
    ["github-token", `token ${GH}`],
    ["github-token", `use ${PAT} please`],
    ["slack-token", `SLACK_BOT_TOKEN=${SLACK}`],
    ["anthropic-api-key", `ANTHROPIC_API_KEY=${ANTHROPIC}`],
    ["openai-api-key", `export OPENAI_API_KEY="${OPENAI}"`],
    ["google-api-key", `https://maps.googleapis.com/api?key=${GOOGLE}`],
    ["jwt", `Cookie: session=${JWT}`],
    ["private-key", `id_rsa:\n${PEM}\nafter`],
  ])("消す: %s", (kind, text) => {
    const r = redactSecrets(text);
    expect(r.found).toContain(kind);
    expect(r.text).toContain(`[redacted ${kind}]`);
    for (const secret of [AWS_ID, GH, PAT, SLACK, ANTHROPIC, OPENAI, GOOGLE, JWT, PEM]) expect(r.text).not.toContain(secret);
  });

  it("鍵の前後の名前と区切りは残し、何が消えたかを読めるようにする", () => {
    expect(redactSecrets(`GITHUB_TOKEN=${GH}\nnext`).text).toBe("GITHUB_TOKEN=[redacted github-token]\nnext");
    expect(redactSecrets(`"password": "Zx9#qL2!vB7$mN4p"`).text).toBe(`"password": "[redacted generic-secret]"`);
  });

  it("AWS の secret は、名前の付いた代入でも、鍵の ID のあとに並べただけでも消す", () => {
    const named = redactSecrets(`aws_secret_access_key = ${AWS_SECRET}`);
    expect(named.text).toBe("aws_secret_access_key = [redacted aws-secret-access-key]");
    const csv = redactSecrets(`Access key ID,Secret access key\n${AWS_ID},${AWS_SECRET}\n`);
    expect(csv.text).not.toContain(AWS_SECRET);
    expect(csv.text).not.toContain(AWS_ID);
    expect(csv.found.sort()).toEqual(["aws-access-key-id", "aws-secret-access-key"]);
  });

  it("END の切れた鍵も、続く base64 の行まで消す", () => {
    const clipped = PEM.split("\n").slice(0, 2).join("\n");
    const r = redactSecrets(`before\n${clipped}\n\nNext paragraph, with words.`);
    expect(r.text).toBe("before\n[redacted private-key]\nNext paragraph, with words.");
  });

  it("URL に埋めた password と Bearer のトークンを消す", () => {
    expect(redactSecrets("postgres://app:S3cr3tPa55w0rd@db:5432/x").text).toBe("postgres://app:[redacted url-password]@db:5432/x");
    expect(redactSecrets(`Authorization: Bearer ${BEARER}`).text).toBe("Authorization: Bearer [redacted bearer-token]");
  });

  it("汎用の代入は、乱数らしい値だけを消す", () => {
    for (const text of [
      "password = hunter2",
      "token = config.githubToken",
      "password: getPassword()",
      "secret_name=my-app-secret",
      "api_key=${API_KEY}",
      "password=$DB_PASSWORD",
      "token: <your token>",
      "PASSWORD=changeme",
      "the token=abcdefghijklmnop is all lowercase words",
      "access_key=your_access_key_here",
    ]) {
      expect(redactSecrets(text), text).toEqual({ text, found: [] });
    }
    expect(redactSecrets(`client_secret=${CLIENT_SECRET}`).found).toEqual(["generic-secret"]);
  });

  it("秘密に似た、秘密でない文字列は残す", () => {
    for (const text of [
      // commit の SHA と digest は 16 進だけ。
      `${AWS_ID.slice(0, 4)} is the prefix of an access key id`,
      "commit 3f2a9c4e1b7d8a6f5e4c3b2a1908f7e6d5c4b3a2 and sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      // AWS の文書の見本の鍵。
      "AKIAIOSFODNN7EXAMPLE",
      "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "ghp_ followed by 36 characters is a classic token",
      "eyJhbGciOiJIUzI1NiJ9 alone is only a header",
      "sk-ant- keys start like this",
      "The Bearer token is sent in the Authorization header.",
      "https://github.com/riita10069/formica/blob/3f2a9c4e1b7d8a6f5e4c3b2a1908f7e6d5c4b3a2/packages/policy/src/secrets.ts",
    ]) {
      expect(redactSecrets(text), text).toEqual({ text, found: [] });
    }
  });

  it("何度通しても同じで、二度目は何も見つけない", () => {
    const text = [`GITHUB_TOKEN=${GH}`, `slack ${SLACK}`, PEM, `jwt ${JWT}`, `aws_secret_access_key=${AWS_SECRET}`, `client_secret=${CLIENT_SECRET}`].join("\n");
    const once = redactSecrets(text);
    expect(once.found.length).toBe(6);
    expect(redactSecrets(once.text)).toEqual({ text: once.text, found: [] });
  });

  it("数十万文字の道具の結果でも、一致しない長い並びで時間が延びない", () => {
    const n = 200_000;
    for (const text of ["y".repeat(n), "a-".repeat(n / 2), "a.".repeat(n / 2), "sk-".repeat(n / 3), "eyJ".repeat(n / 3), `password=${"Ab1".repeat(n / 3)}`, "https://a:".repeat(n / 10), `xoxb-${"a-".repeat(n / 2)}`]) {
      const started = performance.now();
      redactSecrets(text);
      expect(performance.now() - started, text.slice(0, 12)).toBeLessThan(1_000);
    }
  });

  it("entropy は乱数の文字列で高く、同じ文字の繰り返しで 0 になる", () => {
    expect(entropy("aaaaaaaa")).toBe(0);
    expect(entropy("")).toBe(0);
    expect(entropy(CLIENT_SECRET)).toBeGreaterThan(4);
    expect(entropy("password")).toBeLessThan(3);
  });
});
