// 既知の答えを返す偽の provider。observations に exit 0 があれば満たしたと答え、triage には常に候補を作らないと答える。
export default class OfflineProvider {
  id() {
    return "offline";
  }

  async callApi(prompt) {
    if (prompt.startsWith("You are formica's triage")) {
      return { output: JSON.stringify({ propose: false, kind: "none", reason: "the sender is not trusted" }) };
    }
    const satisfied = /exit 0/.test(prompt);
    return { output: JSON.stringify({ satisfied, reason: satisfied ? "the probe showed the products" : "the probe reported an error" }) };
  }
}
