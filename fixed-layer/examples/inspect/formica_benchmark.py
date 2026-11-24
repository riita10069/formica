"""formica を試す Inspect AI の task。

ベンチマークの spec を formica に流し、judge を scorer にして結果を集め、それを OPA の採用条件に渡す。
formica の benchmark の Job が書いた結果を読み、case ごとの satisfaction を score にする。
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
    return [Sample(input=case["issue"]["title"], id=f"{case['repo']}:{i}", metadata=case) for i, case in enumerate(cases)]


@solver
def formica_result(result: str):
    """formica の benchmark の結果を読み、case の satisfaction を state に置く。"""

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        data = json.loads(Path(result).read_text())
        state.metadata["satisfaction"] = data["satisfaction"]
        state.metadata["cost"] = data["cost"]
        state.output.completion = json.dumps(data)
        return state

    return solve


@scorer(metrics=[mean()])
def judge_satisfaction():
    """judge が出した satisfaction を、そのまま score にする。"""

    async def score(state: TaskState, target: Target) -> Score:
        return Score(value=float(state.metadata["satisfaction"]), explanation=f"cost {state.metadata['cost']}")

    return score


@task
def formica_benchmark(fixed: str = "fixed-layer/examples", result: str = "result.json") -> Task:
    return Task(dataset=MemoryDataset(_cases(Path(fixed))), solver=formica_result(result), scorer=judge_satisfaction())
