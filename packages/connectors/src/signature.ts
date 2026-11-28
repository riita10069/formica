import { createHmac, timingSafeEqual } from "node:crypto";

/** 二つの文字列を、長さの違いも含めて時間差の出ないやり方で比べる。 */
function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** GitHub の webhook の X-Hub-Signature-256。本文の HMAC-SHA256 を sha256= に続けた 16 進で送ってくる。 */
export function verifyGitHubSignature(secret: string, body: string | Uint8Array, header: string | undefined): boolean {
  if (secret === "" || header === undefined || !header.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return same(expected, header);
}

export function signGitHub(secret: string, body: string | Uint8Array): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** Sentry の webhook の Sentry-Hook-Signature。client secret による本文の HMAC-SHA256 の 16 進。 */
export function verifySentrySignature(secret: string, body: string | Uint8Array, header: string | undefined): boolean {
  if (secret === "" || header === undefined) return false;
  return same(createHmac("sha256", secret).update(body).digest("hex"), header);
}

export function signSentry(secret: string, body: string | Uint8Array): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}
