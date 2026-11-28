<p align="center">
  <img src="docs/assets/brand/hero.svg" alt="formica — the software factory that improves itself" width="100%">
</p>

<p align="center">
  <a href="docs/tenets.md"><img alt="tenets" src="https://img.shields.io/badge/read-the%20tenets-F97316?style=for-the-badge&labelColor=0B1020"></a>
  <a href="docs/requirements.md"><img alt="requirements" src="https://img.shields.io/badge/requirements-270%2F270%20done-10B981?style=for-the-badge&labelColor=0B1020"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-8B5CF6?style=for-the-badge&labelColor=0B1020"></a>
</p>

<p align="center">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Go" src="https://img.shields.io/badge/Go-00ADD8?style=flat-square&logo=go&logoColor=white">
  <img alt="Kubernetes" src="https://img.shields.io/badge/Kubernetes-326CE5?style=flat-square&logo=kubernetes&logoColor=white">
  <img alt="Amazon EKS" src="https://img.shields.io/badge/Amazon%20EKS-FF9900?style=flat-square&logo=amazoneks&logoColor=white">
  <img alt="Amazon Bedrock" src="https://img.shields.io/badge/Amazon%20Bedrock-01A88D?style=flat-square&logo=amazonwebservices&logoColor=white">
  <img alt="Temporal" src="https://img.shields.io/badge/Temporal-000000?style=flat-square&logo=temporal&logoColor=white">
  <img alt="Terraform" src="https://img.shields.io/badge/Terraform-844FBA?style=flat-square&logo=terraform&logoColor=white">
  <img alt="Nix" src="https://img.shields.io/badge/Nix-5277C3?style=flat-square&logo=nixos&logoColor=white">
</p>

<p align="center">
  <b><a href="#-what-is-formica">What</a></b> ·
  <b><a href="#-how-it-works">How it works</a></b> ·
  <b><a href="#-three-loops-one-fixed-layer">Three loops</a></b> ·
  <b><a href="#-the-agents">Agents</a></b> ·
  <b><a href="#-trust-by-construction">Trust</a></b> ·
  <b><a href="#-getting-started">Getting started</a></b> ·
  <b><a href="#-docs">Docs</a></b>
</p>

<br>

> [!NOTE]
> The design documents under [`docs/`](docs) are written in Japanese. They are the source of truth: [`docs/tenets.md`](docs/tenets.md) wins over everything else, and [`docs/requirements.md`](docs/requirements.md) maps every requirement to the file that implements it and the test that proves it.

## 🐜 What is formica

**formica** (Latin for *ant*) is a *Dark Factory* for software: a colony of AI agents that runs a product's whole development cycle on its own, on AWS.

Nobody writes code, and nobody prompts an agent. Humans take part the way they would on any team. They file Issues, review pull requests and post in Slack threads. They also write the **fixed layer**: the product's vision, its tenets, the KPIs, the trust policy and how the product is verified. Everything else is done by agents that read GitHub, Slack, Sentry and CloudWatch and find their own work, like colleagues.

When a pull request is not good enough, a human does not fix it. They leave a review and close it. The closed PR and its review feed the loops that improve the **factory**, and the improved harness implements the same Issue again. What gets fixed is the factory, not the product.

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>🧑‍🤝‍🧑 Agents are colleagues</h3>
      Every agent holds a role and its own GitHub App. They hand work to each other only through labels, assignees, reviews, statuses and Slack threads, the same places a human can see and step into. There is no hidden channel between agents.
    </td>
    <td width="33%" valign="top">
      <h3>☸️ Kubernetes-native</h3>
      An agent is an <code>Agent</code> custom resource. The formica operator turns it into a Deployment, a ServiceAccount, an IAM role through Pod Identity, a KEDA ScaledObject and schedules. <code>kubectl get agents</code> shows the whole colony.
    </td>
    <td width="33%" valign="top">
      <h3>🔬 Verified for real</h3>
      Builder runs its code in a microVM sandbox until the unit tests pass and the whole product starts and works end to end. Then judge does it all again in a fresh sandbox, against hidden scenarios builder never sees.
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <h3>♻️ Self-improving</h3>
      An Outer Loop tunes prompts, skills and tool settings. A Harness Improvement Loop changes formica's own code. A new version is adopted only after it beats the current one on a benchmark or a replay of a real week.
    </td>
    <td width="33%" valign="top">
      <h3>🛡️ Trust by construction</h3>
      A Cedar trust policy decides whose words reach an agent's context and how. Holdout scenarios, the fixed layer and the scorer sit behind IAM and S3 bucket policies that no agent can change.
    </td>
    <td width="33%" valign="top">
      <h3>📈 Scales to zero</h3>
      KEDA sizes every role by its queued work, kept within the Bedrock TPM quota, Aurora connections and sandbox capacity. Sessions are handed to another pod before a pod stops, and idle roles shrink to zero.
    </td>
  </tr>
</table>

<p align="center"><img src="docs/assets/brand/divider.svg" width="100%" alt=""></p>

## ⚙️ How it works

<p align="center">
  <img src="docs/assets/brand/flow.svg" alt="The Inner Loop: signals → triage → PM → planner → QA → builder → judge → merged" width="100%">
</p>

1. **Signals arrive.** Connectors turn GitHub, Slack, Sentry and CloudWatch events into one shape, put the bodies in S3 and publish to EventBridge. An inbox delivers them to the right conversation.
2. **triage** decides what is work and labels it `formica:triaged`. **PM** writes the spec and marks it `formica:ready` within the WIP limit.
3. **planner** breaks the spec into a plan. **QA** writes Gherkin scenarios into a *holdout* that builder cannot read.
4. **builder** claims the Issue, builds in its sandbox until the rig and the playbook pass, and opens a PR on a `formica/` branch.
5. **judge** restores the PR's head in a fresh sandbox, launches the product, runs the hidden scenarios through probes and records a verdict. Builder gets back only a critique with the scenario text removed.
6. **merge** happens only when GitHub's ruleset is satisfied: CI, judge's approval and `formica/judge` status, and a Code Owner review for paths that need a human.

Under the hood each role is a long-lived Pi Durable (`@earendil-works/pi-durable`) conversation. Temporal handles everything that spans sessions: which worker drives a session, retries and hand-offs, waits for approvals and webhooks, schedules, priorities, and an operator's pause and resume. Everything inside a session (model calls, tool calls, hooks, checkpoints) is recorded by Pi Durable in Aurora PostgreSQL.

## ♾️ Three loops, one fixed layer

<p align="center">
  <img src="docs/assets/brand/loops.svg" alt="Inner Loop, Outer Loop and Harness Improvement Loop orbit a fixed layer that only humans write" width="100%">
</p>

| Loop | Changes | Adopted when |
|---|---|---|
| **Inner Loop** | the product | judge approves against the holdout, CI passes, and the ruleset allows the merge |
| **Outer Loop** | prompts, skills and tool config of planner and builder | the new version wins a benchmark scored with fixed-layer scenarios |
| **Harness Improvement Loop** (Meta) | formica's own code, through a weekly PR | a scoring Job replays a real week, and the Rego adoption policy plus `formica/scorer` let it through |

None of the loops can write the **fixed layer**. It lives in `.formica/` of the product repository, behind CODEOWNERS and a branch ruleset. CI validates it and a dedicated role applies it to S3 once it reaches main. Agents read only the S3 copy, so editing `.formica/` in a pull request changes nothing they are scored by, and judge sends any such pull request to a human. The benchmark scenarios that score new versions never go into a repository builder can read: the operator keeps them locally and applies them separately.

| The fixed layer holds | Written in |
|---|---|
| vision, constitution and tenets | Markdown (Spec Kit) |
| KPIs, budgets, WIP, scaling limits | CUE |
| who formica takes work from, and how their text is shown | Cedar |
| adoption rules for new versions | Rego / OPA |
| QA and judge prompts and their evals | Promptfoo |
| rigs, playbooks and benchmarks | JSON, Inspect AI |
| scenarios | Gherkin |
| rulesets and CODEOWNERS | GitHub |

## 🐜 The agents

<p align="center"><img src="docs/assets/brand/mark.svg" width="120" alt="formica mark"></p>

| Role | What it does | Its main tools |
|---|---|---|
| **triage** | Takes in Issues, alerts and Slack threads and decides whether they are work. Stays resident to read the bus. | `mark_triaged`, `open_incident_issue`, `open_issue_from_thread`, `report_formica_bug` |
| **PM** | Writes specs, keeps WIP in check, watches progress and posts the weekly status in Slack. | `write_spec`, `mark_ready`, `check_progress`, `wait_for_harness`, `wait_for_human` |
| **planner** | Turns a spec into a step-by-step plan comment. | `make_plan`, `write_plan` |
| **QA** | Writes scenarios and step definitions into the holdout. | `write_scenarios`, `append_scenario`, `append_steps`, `write_regression` |
| **builder** | Claims an Issue, builds until everything is green, opens and revises the PR. | `start_issue`, `revise_pull_request`, `release_issue`, coding · lsp · ralph · browser · provision |
| **judge** | Scores the PR in a fresh sandbox and records the verdict. | `review_pull_request`, `run_scenarios`, `run_final_checks`, `record_verdict` |
| **Outer improver** | Learns from closed PRs, reverts and reactions, and proposes new config versions. | `list_inner_results`, `record_hypothesis`, `propose_config` |
| **Meta** | Proposes changes to formica itself, once a week. | `propose_change`, `list_config_history` |

Every role is declared in YAML. An Agent you leave mostly empty runs with the defaults formica picked for that role:

```yaml
apiVersion: formica.dev/v1alpha1
kind: Agent
metadata:
  name: builder
  namespace: formica
spec:
  role: builder            # model, image, resources and secrets fall back to the role's defaults
  extensions: [web, coding, lsp, subagent, memory, context, review, ralph, provision, prune, rules, todo, browser]
  sandbox: { pool: node, idleSeconds: 600 }
  replicas: { min: 0, max: 16 }
```

## 🛡️ Trust by construction

- **What reaches an agent.** Text from people outside the allowlist never reaches an agent's context as an instruction. A Cedar policy decides what is shown, quoted or dropped, and text from other roles is quoted, not followed.
- **What counts as a signal.** A label counts only when the App of the role that gives it applied it. Reopening a closed Issue counts only from a trusted person or the PM App.
- **Holdout.** QA can only append to it. judge and the scoring Job can read it. builder never reads it, and critiques reach builder with the scenario text removed.
- **Sandboxes.** They run as Nitro microVMs with no ServiceAccount token and no credentials, and they reach only the package-registry proxy. formica pushes from the harness with the role's App, never from inside the sandbox.
- **Database.** builder and evaluated candidates connect as confined PostgreSQL users with row-level security, column-level grants and connection limits. Code that Meta is allowed to auto-merge cannot take capacity from the other roles.
- **Network.** Nothing is exposed to the internet. Mocks of GitHub, Slack, Sentry and Outlook live inside the cluster on ClusterIP only, and swapping in the real services does not change the connectors.

<details>
<summary><b>🏗️ Full architecture diagram</b></summary>
<br>
<p align="center"><img src="docs/assets/architecture.png" alt="formica architecture on AWS" width="100%"></p>
</details>

## 🚀 Getting started

You do not clone or fork formica, and you do not create a repository for it. Each release ships images and a Terraform module. The fixed layer goes into `.formica/` of your product repository. Everything that should not be published (your AWS setup, Terraform variables, the scoring benchmark) lives in a local **instance directory** that is not in any git repository; Terraform state lives in S3. The full guide (in Japanese) is [`docs/getting-started.md`](docs/getting-started.md).

```bash
# 1. write the instance directory and the product's fixed layer from a release image
mkdir ~/formica-acme && cd ~/formica-acme
sudo finch run --rm -u "$(id -u)" -v "$PWD:/out" -v ~/src/acme/web:/product ghcr.io/riita10069/formica/harness:<version> \
  init /out --product-dir /product --products acme/web --formica-repo riita10069/formica --org acme \
  --code-owner @acme/formica-maintainers --version <version> --registry ghcr.io/riita10069/formica

# 2. write the fixed layer (.formica/ in the product repository: tenets, vision, rules.cue, rigs, playbooks)
#    and the benchmark (benchmark/ here), then validate both
sudo finch run --rm -u "$(id -u)" -v ~/src/acme/web/.formica:/work -v "$PWD:/instance" ghcr.io/riita10069/formica/harness:<version> \
  validate-fixed-layer /work --formica-repo riita10069/formica --benchmark /instance

# 3. build the AWS foundation with Terraform; state goes to the S3 bucket bootstrap creates
terraform -chdir=infra/bootstrap init && terraform -chdir=infra/bootstrap apply
terraform -chdir=infra init -backend-config=backend.tfbackend && terraform -chdir=infra apply
```

After that, mirror the release images into your ECR, build your product's sandbox image, deploy, merge the fixed layer into the product repository's main so its CI applies it, and apply the benchmark from the instance directory. Each step is covered in the guide.

## 🧪 Developing formica

All tools come from the Nix dev shell. One command runs every check, with no AWS and no external services: PostgreSQL, nats-server and kube-apiserver run locally, and the model is replaced by a fake.

```bash
nix develop -c make check
```

| `make check` runs | |
|---|---|
| ESLint · `tsc` · Vitest | lint, type checks and unit tests |
| Pi Durable storage conformance | the PostgreSQL storage, lease and mailbox, against a real PostgreSQL |
| Inner Loop e2e | a fake model drives the whole loop on the mocks, from Issue to merge, plus a benchmark |
| operator envtest · Temporal server tests | Go vet, golangci-lint and integration tests |
| kubeconform | every CRD and manifest |
| Terraform | `fmt`, `validate`, `test` and `tflint` |
| CUE · Rego · hadolint · Promptfoo · Inspect AI | the fixed-layer schema, the adoption policy, Dockerfiles, prompt evals and scoring |

<details>
<summary><b>📁 Repository layout</b></summary>

| Path | What is inside |
|---|---|
| `packages/core` | shared types: events, the bus, fixed-layer rules, secrets |
| `packages/storage-postgres` | Pi Durable storage, leases and mailbox on Aurora PostgreSQL, plus the scaling metrics |
| `packages/harness` | the role harnesses, extensions and the three loops |
| `packages/orchestration` | Temporal workflows, the dispatcher and session operations |
| `packages/sandbox` | the light just-bash sandbox and the heavy Agent Sandbox microVMs |
| `packages/policy` | the Cedar trust policy and checks on what goes out |
| `packages/connectors` | intake and output for GitHub, Slack, Sentry, CloudWatch and Outlook |
| `packages/adapters` | EventBridge, SQS, NATS JetStream, S3, AgentCore |
| `packages/mocks` | in-cluster mocks of the external services |
| `operator` | the `Agent` CRD and its controller (Go) |
| `temporal-server` | Temporal's ClaimMapper, which checks Kubernetes tokens |
| `deploy` | the manifests for EKS |
| `terraform` | the AWS foundation |
| `fixed-layer` | schemas, templates and examples of the fixed layer |
| `e2e` | the end-to-end tests that run the Inner Loop and the benchmark with a fake model |

</details>

## 📚 Docs

| Document | What it covers |
|---|---|
| [tenets.md](docs/tenets.md) | formica's tenets. Every design decision comes back here |
| [architecture.md](docs/architecture.md) | how sessions, harnesses and sandboxes split, and how they sit on EKS |
| [orchestration.md](docs/orchestration.md) | Temporal and Pi Durable, scaling, hand-off and fault tolerance |
| [loops.md](docs/loops.md) | the Inner, Outer and Harness Improvement loops, and evaluation |
| [agents.md](docs/agents.md) | every role and the resident PM |
| [harness.md](docs/harness.md) | extensions, tools, skills and per-role defaults |
| [trust.md](docs/trust.md) | the trust boundary and the Cedar policy |
| [fixed-layer.md](docs/fixed-layer.md) | what the fixed layer holds and how it is protected |
| [events.md](docs/events.md) | event shapes and connectors |
| [getting-started.md](docs/getting-started.md) | running formica for your own product |
| [requirements.md](docs/requirements.md) | every requirement, the file that implements it and the test that proves it |

<br>

<p align="center">
  <img src="docs/assets/brand/logo.svg" alt="formica" width="360">
</p>
<p align="center">
  <sub>Built by a colony. Reviewed by humans. Released under the <a href="LICENSE">MIT License</a>.</sub>
</p>
