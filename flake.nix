{
  description = "formica の開発と検査に使う道具";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      # nixpkgs の terraform は unfree でバイナリキャッシュに無く、ソースからのビルドは
      # GOPROXY=direct で取れないモジュールがあって失敗する。公式のバイナリを固定の hash で取る。
      terraform = pkgs.stdenvNoCC.mkDerivation rec {
        pname = "terraform";
        version = "1.17.2";
        src = pkgs.fetchurl {
          url = "https://releases.hashicorp.com/terraform/${version}/terraform_${version}_linux_amd64.zip";
          sha256 = "e6f16b2f0b137ee5729caa8c4e79a3bae4ee261acd198a1fcfa8584a6296605b";
        };
        nativeBuildInputs = [ pkgs.unzip ];
        unpackPhase = "unzip $src";
        installPhase = "install -Dm755 terraform $out/bin/terraform";
      };
    in
    {
      # CI の job ごとに要る道具だけを入れた shell を分ける。全部を入れた default は 6 GB ほどあり、どの job でも取り寄せると
      # それだけで三十秒を越える。手元では default を使う。
      devShells.${system} = let
        nodeTools = with pkgs; [ nodejs_24 pnpm git jq ];
        # TypeScript の単体と PostgreSQL の試験。mock の bus と Temporal の dev server も試験の中で起こす。Inspect AI の段は uv で
        # 固定の版の Python と inspect-ai を立てる。sandbox のブラウザの試験は Chromium を使い、その依存だけで 3 GB ほどあるので、
        # ts の shell には入れない。CI は runner に入っている Chrome を FORMICA_CHROMIUM で渡す。
        # 採否と固定層の試験は opa と cue を呼ぶ。
        tsTools = with pkgs; [ postgresql_17 nats-server temporal-cli uv open-policy-agent cue ];
        # operator と Temporal の server の Go の試験。envtest は kube-apiserver と etcd を手元で立てる。
        goTools = with pkgs; [ go golangci-lint kubernetes etcd git ];
        # manifest、Terraform、固定層の CUE と Rego、Dockerfile、Promptfoo。
        infraTools = (with pkgs; [ kubeconform tflint open-policy-agent cue hadolint ]) ++ [ terraform ];
        # 手元から EKS の private の API に、Session Manager の踏み台を通してつなぐ。
        opsTools = with pkgs; [ ssm-session-manager-plugin awscli2 kubernetes-helm ];
        # stdenv の C の compiler は試験で使わないので入れない。Go は cgo を使わずにビルドする。
        shell = packages: pkgs.mkShellNoCC { inherit packages; GOPROXY = "direct"; CGO_ENABLED = "0"; };
      in {
        default = pkgs.mkShell { packages = nodeTools ++ tsTools ++ [ pkgs.chromium ] ++ goTools ++ infraTools ++ opsTools; GOPROXY = "direct"; };
        node = shell nodeTools;
        ts = shell (nodeTools ++ tsTools);
        go = shell goTools;
        infra = shell (nodeTools ++ infraTools);
      };
    };
}
