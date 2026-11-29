/**
 * 前の system prompt に出した section の中身。Pi Durable の shown は、tag を付けて描いた形の `<key>\n...\n</key>` を持つ。
 * そのまま section から返すと、もう一度 tag で包まれ、毎回の呼び出しで `<key>` が一段ずつ重なり、prompt cache も外れる。
 * 包みを外した中身を返す。
 */
export function shownBody(shown: Readonly<Record<string, string>>, key: string): string | undefined {
  const text = shown[key];
  if (text === undefined) return undefined;
  const open = `<${key}>\n`;
  const close = `\n</${key}>`;
  return text.startsWith(open) && text.endsWith(close) ? text.slice(open.length, text.length - close.length) : text;
}
