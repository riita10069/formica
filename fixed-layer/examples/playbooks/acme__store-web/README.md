acme/store-web の動作確認の playbook。rig の files がこの下のファイルを sandbox の FORMICA_PLAYBOOK に置き、builder と judge が同じ手順で確かめる。builder は製品のリポジトリのコードは書き換えられるが、ここは固定層なので書き換えられない。

| 段 | 何で確かめるか | どこに書くか |
|---|---|---|
| 単体テスト | 製品のリポジトリの test/ を node --test で流す。周りの部品を待たずに先に流し、すぐに結果を返す | rig の checks の level unit |
| 結合テスト | 製品のコードを決済の twin につなぎ、注文で一度だけ請求すること、断られたら何も請求しないことを確かめる | integration/checkout.test.mjs と、rig の checks の level integration |
| E2E の API | 起動した製品に HTTP で端から端まで問い合わせ、入力の検証、検索、カート、注文の契約を確かめる | e2e/api-contract.sh と、rig の playbook の exec の probe |
| E2E の画面 | sandbox のブラウザで、利用者と同じ画面から検索してカートに入れ、注文する。スクショを証拠に残し、console の誤りがあれば落ちとする | rig の playbook の browser の probe |
| 探索のテスト | AI がブラウザで歩き回り、台本の無い崩れを探し、見えたものをスクショと一緒に記録する | rig の explore の charter と manual/search-exploration.md |
| 手作業のテスト | 人間が書いた手順を、AI が利用者として順に歩く | rig の explore の charter と manual/checkout.md |

周りの部品は本物に触れない twin で動かす。twins/payments.mjs は決済のサービスと同じ API の形で答え、カード番号の末尾で通る、断る、答えないを選べる。データは data/seed.json から入れる。
