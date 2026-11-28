"""formica のベンチマークの結果を、Inspect AI の task として case ごとに並べる。

採点するのは formica の採点する Job で、judge が固定層の scenario を step definition で確かめた結果から、case ごとの
satisfaction を数えて結果の works に書く。この task はその結果を読み、固定層の case ごとに一つの Sample と score にして、
Inspect AI の log と画面で case ごとに見比べられるようにする。採否は採点する Job が固定層の Rego で決め、この task は決めない。
--model には mockllm/model を渡す。モデルを呼ぶのは formica の中の役割で、この task ではない。
"""

import json
from pathlib import Path

from inspect_ai import Task, task
from inspect_ai.dataset import MemoryDataset, Sample
from inspect_ai.scorer import Score, Target, mean, scorer
from inspect_ai.solver import Generate, TaskState, solver


def _cases(fixed: Path) -> list[Sample]:
    cases = json.loads((fixed / "benchmark" / "cases.json").read_text())
    return [Sample(input=case["issue"]["title"], id=f"{case['repo']}:{i}", metadata={**case, "index": i}) for i, case in enumerate(cases)]


@solver
def formica_result(result: str):
    """採点する Job の結果から、この case の点を state に置く。結果に case が無ければ 0 点にする。"""

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        data = json.loads(Path(result).read_text())
        works = data.get("works") or []
        index = state.metadata["index"]
        work = works[index] if index < len(works) else None
        if work is not None and work.get("repo") != state.metadata["repo"]:
            work = None
        state.metadata["satisfaction"] = 0.0 if work is None else float(work["satisfaction"])
        state.metadata["cost"] = data["cost"]
        state.output.completion = json.dumps(work)
        return state

    return solve


@scorer(metrics=[mean()])
def judge_satisfaction():
    """judge の判定から採点する Job が数えた、この case の satisfaction を score にする。"""

    async def score(state: TaskState, target: Target) -> Score:
        return Score(value=float(state.metadata["satisfaction"]), explanation=f"run cost {state.metadata['cost']}")

    return score


@task
def formica_benchmark(fixed: str = "fixed-layer/examples", result: str = "result.json") -> Task:
    return Task(dataset=MemoryDataset(_cases(Path(fixed))), solver=formica_result(result), scorer=judge_satisfaction())
