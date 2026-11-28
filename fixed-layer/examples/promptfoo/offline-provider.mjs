// 既知の答えを返す偽の provider。設定の形と assert が動くことだけを確かめる。observations に exit 0 があれば満たしたと答え、
// triage には常に Issue を受けないと答え、QA には決まった feature を返す。
export default class OfflineProvider {
  id() {
    return "offline";
  }

  async callApi(prompt) {
    // 役割の会話は、自分の番の知らせなら決まった道具を、そうでなければ何も呼ばないと答える。
    if (prompt.includes("formica's judge, working as a colleague")) {
      return { output: JSON.stringify({ call: prompt.includes("review_requested") ? "review_pull_request" : "none", reason: "offline" }) };
    }
    if (prompt.includes("formica's QA, working as a colleague")) {
      return { output: JSON.stringify({ call: prompt.includes("label formica:ready") ? "write_scenarios" : "none", reason: "offline" }) };
    }
    if (prompt.includes("You are formica's QA")) {
      return { output: "Feature: search\n  Scenario: find a product\n    When I search for shoe\n    Then I see running shoe" };
    }
    if (prompt.includes("You are formica's triage")) {
      return { output: JSON.stringify({ triage: false, kind: "none", reason: "the sender is not trusted" }) };
    }
    const satisfied = /exit 0/.test(prompt);
    return { output: JSON.stringify({ satisfied, reason: satisfied ? "the probe showed the products" : "the probe reported an error" }) };
  }
}
