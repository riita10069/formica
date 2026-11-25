import * as cedar from "@cedar-policy/cedar-wasm/nodejs";
import type { Actor, CandidateKind, FixedLayerRules, Loop, Role } from "@formica/core";

/** ツールの性質。Cedar の Tool の属性になる。 */
export interface ToolDescriptor {
  readonly name: string;
  readonly group: string;
  readonly location: "sandbox" | "harness";
  readonly readsHoldout: boolean;
}

export interface Decision {
  readonly allowed: boolean;
  /** 決定に効いたポリシーの id。拒否の理由をモデルとログに残すために使う。 */
  readonly reasons: readonly string[];
  readonly errors: readonly string[];
}

const uid = (type: string, id: string) => ({ type: `Formica::${type}`, id });

/**
 * 固定層の Cedar のポリシーを harness の中で評価する。schema で検証してから読み込み、
 * 検証に通らないポリシーでは起動しない。採点を甘くする余地を残さないよう、評価の誤りは拒否として扱う。
 */
export class TrustPolicy {
  readonly #policies: string;
  readonly #schema: string;
  readonly #rules: FixedLayerRules;
  readonly #tools: Map<string, ToolDescriptor>;

  private constructor(policies: string, schema: string, rules: FixedLayerRules, tools: readonly ToolDescriptor[]) {
    this.#policies = policies;
    this.#schema = schema;
    this.#rules = rules;
    this.#tools = new Map(tools.map((tool) => [tool.name, tool]));
  }

  static load(options: {
    readonly policies: string;
    readonly schema: string;
    readonly rules: FixedLayerRules;
    readonly tools: readonly ToolDescriptor[];
  }): TrustPolicy {
    const answer = cedar.validate({
      validationSettings: { mode: "strict" },
      schema: options.schema,
      policies: { staticPolicies: options.policies },
    });
    if (answer.type === "failure") {
      throw new Error(`Cedar policy could not be validated: ${answer.errors.map((e) => e.message).join("; ")}`);
    }
    if (answer.validationErrors.length > 0) {
      throw new Error(
        `Cedar policy does not match the schema: ${answer.validationErrors.map((e) => e.error.message).join("; ")}`,
      );
    }
    return new TrustPolicy(options.policies, options.schema, options.rules, options.tools);
  }

  tool(name: string): ToolDescriptor | undefined {
    return this.#tools.get(name);
  }

  /** ツール呼び出しを許すか。カタログに無いツールは、どの役割にも許さない。 */
  authorizeTool(request: { readonly role: Role; readonly tool: string; readonly loop: Loop; readonly stopped: boolean }): Decision {
    const tool = this.#tools.get(request.tool);
    if (tool === undefined) return { allowed: false, reasons: [], errors: [`unknown tool ${request.tool}`] };
    return this.#authorize(
      uid("Role", request.role),
      "call_tool",
      uid("Tool", tool.name),
      { loop: request.loop, stopped: request.stopped },
      [],
    );
  }

  /** イベントの送信元が、この種類の候補を作ってよいか。allowlist の人がラベルを付けたものは、その人の名で判定する。 */
  authorizeCandidate(sender: Actor, kind: CandidateKind, labelers: readonly Actor[] = []): Decision {
    const decision = this.#authorize(this.#actorUid(sender), "create_candidate", uid("CandidateKind", kind), {}, []);
    if (decision.allowed) return decision;
    for (const labeler of labelers) {
      if (!this.isTrusted(labeler)) continue;
      const byLabel = this.#authorize(this.#actorUid(labeler), "create_candidate", uid("CandidateKind", kind), {}, []);
      if (byLabel.allowed) return byLabel;
    }
    return decision;
  }

  authorizeOutput(
    request:
      | {
          readonly role: Role;
          readonly action: "github_push" | "github_create_pr" | "github_merge_pr" | "github_create_issue" | "github_label" | "github_assign" | "github_review";
          readonly repo: string;
        }
      | {
          readonly role: Role;
          readonly action: "github_comment";
          readonly repo: string;
          readonly ownPullRequest: boolean;
          readonly originIssue: boolean;
        }
      | {
          readonly role: Role;
          readonly action: "slack_post";
          readonly channel: string;
          readonly involvedThread: boolean;
          readonly weeklyProgress: boolean;
          readonly consultation: boolean;
        }
      | { readonly role: Role; readonly action: "outlook_send"; readonly mailbox: string },
  ): Decision {
    const principal = uid("Role", request.role);
    switch (request.action) {
      case "github_comment":
        return this.#authorize(
          principal,
          request.action,
          uid("Repo", request.repo),
          { ownPullRequest: request.ownPullRequest, originIssue: request.originIssue },
          [],
        );
      case "slack_post":
        return this.#authorize(
          principal,
          request.action,
          uid("Channel", request.channel),
          {
            involvedThread: request.involvedThread,
            weeklyProgress: request.weeklyProgress,
            consultation: request.consultation,
          },
          [],
        );
      case "outlook_send":
        return this.#authorize(principal, request.action, uid("Mailbox", request.mailbox), {}, []);
      default:
        return this.#authorize(principal, request.action, uid("Repo", request.repo), {}, []);
    }
  }

  /** allowlist の人か。人ごとに GitHub の login と Slack の user ID で照らす。 */
  isTrusted(actor: Actor): boolean {
    if (actor.kind !== "person") return false;
    return this.#rules.allowlist.people.some(
      (person) =>
        (actor.github !== undefined && person.github === actor.github) ||
        (actor.slack !== undefined && person.slack === actor.slack),
    );
  }

  #actorUid(actor: Actor): { type: string; id: string } {
    if (actor.kind === "system") return uid("System", actor.name);
    return uid("Person", actor.github !== undefined ? `github:${actor.github}` : `slack:${actor.slack ?? "unknown"}`);
  }

  #entities(): cedar.EntityJson[] {
    const entities: cedar.EntityJson[] = [{ uid: uid("Group", "allowlist"), attrs: {}, parents: [] }];
    for (const person of this.#rules.allowlist.people) {
      for (const id of [person.github && `github:${person.github}`, person.slack && `slack:${person.slack}`]) {
        if (!id) continue;
        entities.push({ uid: uid("Person", id), attrs: {}, parents: [uid("Group", "allowlist")] });
      }
    }
    const groups = new Set<string>();
    for (const tool of this.#tools.values()) {
      groups.add(tool.group);
      entities.push({
        uid: uid("Tool", tool.name),
        attrs: { location: tool.location, readsHoldout: tool.readsHoldout },
        parents: [uid("ToolGroup", tool.group)],
      });
    }
    for (const group of groups) entities.push({ uid: uid("ToolGroup", group), attrs: {}, parents: [] });
    for (const repo of this.#rules.allowlist.repos) {
      entities.push({ uid: uid("Repo", repo), attrs: { allowlisted: true }, parents: [] });
    }
    for (const channel of this.#rules.allowlist.channels) {
      entities.push({ uid: uid("Channel", channel), attrs: { allowlisted: true }, parents: [] });
    }
    return entities;
  }

  #authorize(
    principal: { type: string; id: string },
    action: string,
    resource: { type: string; id: string },
    context: cedar.Context,
    extra: cedar.EntityJson[],
  ): Decision {
    const entities = this.#entities();
    // allowlist に無いリポジトリやチャンネルも、属性を持つ entity として渡す。属性が無いと評価が誤りになるため。
    for (const missing of [principal, resource]) {
      if (entities.some((e) => sameUid(e.uid, missing))) continue;
      if (missing.type === "Formica::Repo" || missing.type === "Formica::Channel") {
        entities.push({ uid: missing, attrs: { allowlisted: false }, parents: [] });
      } else if (missing.type === "Formica::Person" || missing.type === "Formica::System" || missing.type === "Formica::Role") {
        entities.push({ uid: missing, attrs: {}, parents: [] });
      }
    }
    const answer = cedar.isAuthorized({
      principal,
      action: uid("Action", action),
      resource,
      context,
      schema: this.#schema,
      validateRequest: true,
      policies: { staticPolicies: this.#policies },
      entities: [...entities, ...extra],
    });
    if (answer.type === "failure") {
      return { allowed: false, reasons: [], errors: answer.errors.map((error) => error.message) };
    }
    const { decision, diagnostics } = answer.response;
    return {
      allowed: decision === "allow" && diagnostics.errors.length === 0,
      reasons: diagnostics.reason,
      errors: diagnostics.errors.map((error) => error.error.message),
    };
  }
}

const sameUid = (a: cedar.EntityUidJson, b: { type: string; id: string }): boolean => {
  const value = "__entity" in a ? a.__entity : a;
  return value.type === b.type && value.id === b.id;
};
