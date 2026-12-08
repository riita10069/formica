// rig の manifest の schema。rig は固定層に属し、Ralph が流す確かめと judge が使う probe を決める。
package formica

#Probe: {
	name: string & =~"^[a-z][a-z0-9_-]*$"
	// 一回の上限。書かなければ三十秒。E2E の script のように長く流れる probe は長くする。
	timeoutSeconds?: int & >0 & <=1800
	// 何を見て何を用意するかの説明。QA と judge が読む probe の一覧に、コマンドと並べて載る。
	description?: string & !=""
	kind: "exec" | "http" | "browser"
	if kind == "exec" {
		command: string & !=""
	}
	// http と browser は、sandbox の中で起動した製品だけを見る。
	if kind == "http" || kind == "browser" {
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
	// 固定層の playbooks/<owner>__<repo>/ から sandbox に入れる file。結合テストと E2E の script、テストのデータ、手作業のテストの手順書。
	files?: [...#PlaybookFile]
	// 探索のテストの charter。builder と judge がブラウザや probe で歩き回り、見たことをスクショと一緒に記録する。
	explore?: [...#Charter]
}

// 確かめ、動作確認の手順、charter が当てはまるかを決める command。sandbox の作業ツリーで rig の env を付けて流し、0 で終われば
// 当てはまる。書かなければいつも当てはまる。まだ作っていない機能の確かめを、その機能ができるまで求めないために使う。
#When: string & !=""

#PlaybookFile: string & =~"^[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$" & !~"(^|/)\\.\\.(/|$)"

#Charter: {
	name: string & =~"^[a-z0-9][a-z0-9-]{0,63}$"
	goal: string & !=""
	start?: string
	steps?: [...string]
	lookFor?: [...string]
	file?:        #PlaybookFile
	screenshots?: int & >=1 & <=20
	when?:        #When
	// 確かめる画面や振る舞いにかかわるファイルの glob。変えたファイルが一つでも当たるときだけ歩く。
	touches?: [...string & !=""]
}

#BrowserStep: {
	action: "open" | "snapshot" | "click" | "fill" | "press" | "select" | "check" | "hover" | "wait" | "screenshot" | "back" | "reload" | "console" | "close"
	url?:      string
	ref?:      int & >=1
	selector?: string
	text?:     string
	label?:    string
	value?:    string
	key?:      string
	name?:     string & =~"^[A-Za-z0-9_-]{1,64}$"
	fullPage?: bool
	ms?:       int & >=0 & <=10000
}

#Check: {
	name:    string
	command: string & !=""
	// unit は周りの部品を待たずに先に流し、integration は services を起動してから流す。
	level?:          "unit" | "integration"
	timeoutSeconds?: int & >0 & <=3600
	when?:           #When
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
	// browser の probe で、ページを開いたあとに順に流す操作と、終わりに撮るスクショの名前。
	actions?: [...#BrowserStep]
	screenshot?: string & =~"^[A-Za-z0-9_-]{1,64}$"
	when?:       #When
	// charter の touches と同じ。変えたファイルが一つでも当たるときだけ流す。
	touches?: [...string & !=""]
	expect: {
		exitCode?:        int
		status?:          int & >=100 & <600
		contains?:        string
		noConsoleErrors?: bool
	}
}
