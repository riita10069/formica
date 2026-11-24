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
	checks: [{name: string, command: string & !=""}, ...{name: string, command: string & !=""}]
	launch?: {
		command:         string & !=""
		ready?:          string
		timeoutSeconds?: int & >0 & <=600
	}
	probes: [...#Probe]
}
