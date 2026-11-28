---
name: no-placeholders
description: 仮置きの実装を残さない
condition:
  - 'TODO:? *implement'
  - 'not (?:yet )?implemented'
  - 'throw new Error\(["'"'"']TODO'
scope: '**/*'
interrupt: false
repeat: once
---
You just wrote a placeholder. The judge fails placeholder implementations, and the builder's run is not done while one remains. Implement it now, or take it out of this change and say in the pull request what is left.
