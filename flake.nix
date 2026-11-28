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
      devShells.${system}.default = pkgs.mkShell {
        packages = with pkgs; [
          nodejs_24
          pnpm
          go
          golangci-lint
          kubeconform
          terraform
          tflint
          open-policy-agent
          cue
          postgresql_17
          kubernetes
          etcd
          nats-server
          hadolint
          git
          jq
          # 手元から EKS の private の API に、Session Manager の踏み台を通してつなぐ。
          ssm-session-manager-plugin
          awscli2
          kubernetes-helm
          # sandbox の browser の試験で動かす。sandbox のイメージは Playwright の版に合う Chromium を入れる。
          chromium
          # Inspect AI の段で、固定の版の Python と inspect-ai を立てる。
          uv
          # session の workflow の試験で、手元に Temporal の dev server を立てる。
          temporal-cli
        ];
        GOPROXY = "direct";
      };
    };
}
