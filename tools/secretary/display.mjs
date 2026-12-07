// chat.mjs が端末に出す一行を作る。chat.mjs は読み込むと port-forward を始めるので、試験できる部分をここに分ける。

/**
 * 端末を操る文字を除く。secretary の発言には Web のページの文が混じりうるので、ESC や C1 の制御文字をそのまま出すと、画面を
 * 書き換えられたり、端末に文字を打ち込まれたりする。改行と tab だけを残す。
 */
// eslint-disable-next-line no-control-regex
export const clean = (text) => String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** 発言の主。note は formica が会話に入れた [Schedule] と [formica] の知らせで、話す人の発言ではない。 */
export const whoOf = (kind) => (kind === "user" ? "you" : kind === "note" ? "note" : "secretary");

export const lineOf = (message) => `${whoOf(message.kind)} (${clean(message.date).slice(0, 16).replace("T", " ")}): ${clean(message.text)}`;
