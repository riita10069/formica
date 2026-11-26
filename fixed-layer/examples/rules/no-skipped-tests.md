---
name: no-skipped-tests
description: 試験を飛ばして通したことにしない
condition:
  - '\b(?:it|test|describe)\.(?:skip|todo)\('
  - '\bx(?:it|describe)\('
  - '@pytest\.mark\.skip'
  - 't\.Skip\('
scope: '**/*'
interrupt: true
repeat: always
---
Do not skip, disable or mark tests as todo to make the checks pass. Fix the code so the test passes. If the test itself is wrong for this issue's spec, change its expectation and say why in the pull request.
