// rig の manifest の schema。rig は固定層に属し、Ralph が流す確かめと judge が使う probe を決める。
package formica

#Probe: {
	name: string & =~"^[a-z][a-z0-9_-]*$"
	kind: "exec" | "http"
	if kind == "exec" {
		command: string & !=""
	}
	if kind == "http" {
		baseUrl: string & =~"^http://(localhost|127\\.0\\.0\\.1)(:[0-9]+)?(/.*)?$"
	}
}

#Rig: {
	name: string & !=""
	pool: string & =~"^[a-z0-9-]+$"
	setup: [...string]
	// 確かめは一つ以上要る。Ralph が止めるかどうかを決める材料になる。
	// timeoutSeconds を書かなければ、確かめ一つを六百秒で止める。
	checks: [#Check, ...#Check]
	// 製品と周りの部品に渡す環境変数。秘密は置かない。
	env?: [=~"^[A-Z_][A-Z0-9_]*$"]: string
	// 製品より先に起動する周りの部品。DB、queue、外部サービスの twin など。
	services?: [...#Launch]
	// 製品を起動する command。builder と judge が動作確認の前に流し、コードが変わっていれば起動し直す。
	launch?: #Launch
	probes: [...#Probe]
	// 動作確認の手順。builder は起動した製品でこれが通るまで仕上げ、judge も最終確認で流す。
	playbook?: [...#PlaybookStep]
}

#Check: {
	name:            string
	command:         string & !=""
	timeoutSeconds?: int & >0 & <=3600
}

#Launch: {
	name?:           string & =~"^[a-z][a-z0-9_-]*$"
	command:         string & !=""
	ready?:          string
	timeoutSeconds?: int & >0 & <=600
}

#PlaybookStep: {
	name:  string & =~"^[a-z][a-z0-9_-]*$"
	probe: string & =~"^[a-z][a-z0-9_-]*$"
	args?: [...string]
	expect: {
		exitCode?: int
		status?:   int & >=100 & <600
		contains?: string
	}
}
