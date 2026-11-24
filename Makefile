# 検査の入口。道具は nix の devShell にそろえてあるので、その中で tools/check.sh を流す。
.PHONY: check
check:
	nix develop -c tools/check.sh
