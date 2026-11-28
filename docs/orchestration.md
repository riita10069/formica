formica はエージェントの実行を二つの層に分けます。Temporal は session と、session や複数のサービスをまたぐオーケストレーションを受け持ちます。Pi Durable は一つの session の中のエージェントの実行を受け持ちます。役割の存在と数と道具は Agent カスタムリソースで宣言し、formica のカスタムコントローラが Kubernetes と Temporal の設定に変えます。

| 層 | 受け持つこと | 受け持たないこと |
|---|---|---|
| Agent カスタムリソースとコントローラ | どんな役割があり、何人まで動けて、どのモデルと道具を使い、いつ定期実行するか。Deployment、ServiceAccount、Pod Identity、KEDA の ScaledObject、Temporal の Schedule に変える | session の配置と実行 |
| Temporal | session ごとの workflow、worker への配送と再配置、実行の所有者、永続のキュー、優先度と公平性、session をまたぐ依存と親子のキャンセル、承認と webhook の待ちと期限、定期実行、検索と履歴と再実行、運用者の操作 | session の中のモデル呼び出しとツール呼び出しの手順 |
| Pi Durable | 一つの session の会話、モデル呼び出し、ツール呼び出し、hook、document、checkpoint。Aurora の上の storage に追記する | どの worker が動かすか、session をまたぐ流れ |

session は一つの Temporal workflow で表し、workflow の ID を session の ID にします。workflow は session を動かす activity を役割の task queue に出し、session に仕事が無くなれば activity を終えて、次の指示か期限を待ちます。待っている間は worker を一つも占めないので、仕事の無い役割の Pod は 0 まで縮められます。眠りの期限は Aurora の session の行の wake_at で持ち、dispatcher が期限の来た session を拾って、その workflow に知らせます。

Temporal の namespace は役割ごとに分けます。builder の worker が持つ権限は builder の namespace の writer だけで、judge の workflow に signal を送ることも、止めることもできません。役割の会話と、同じ役割の作業の session の間の依頼と返事は、今までどおり Aurora の mailbox に書きます。外の出来事と期限の知らせも mailbox で届けます。役割どうしは mailbox でやりとりせず、GitHub と Slack の上の合図で仕事を渡します。mailbox の行の決まりで縛るのは builder の利用者で、builder は自分の役割の session にしか書けないことを Aurora が守ります。Meta が自動で merge できるコードが動くのは builder の process だけなので、ほかの役割は同じ formica_app の利用者でつなぎます。期限と定期実行の workflow は役割の namespace で動き、期限が来ると dispatcher がその役割の session の mailbox に書きます。workflow が運ぶのは知らせの種類と値だけで、文は dispatcher が formica のコードで作ります。値のうち Issue のリポジトリは固定層の allowlist にあるものだけを受けます。前の版が文を運ばせて始めた待ちは、文を使わず、待ちの key から知らせに読み替えます。namespace の writer なら誰でも workflow を始められるので、文を運ばせると、運用者の token から役割の会話に指示を書けてしまうからです。dispatcher はすべての役割の mailbox に書けるので、名指された session がその namespace の役割のものでなければ書きません。役割は自分の namespace に workflow を始められるため、これが無いと dispatcher を通してほかの役割を騙れてしまいます。mailbox の id も宛先の session ごとに数えます。id が表全体で一つだと、役割は期限や定期実行の知らせの id を名前と時刻から読み、自分の session で先に取って、ほかの役割に届くはずの知らせを止められるからです。mailbox に指示が届くと、dispatcher がその session の workflow に signal を送り、workflow が無ければ始めます。役割の worker は signal を送りません。評価の Job は Temporal を使いません。流す Job と採点する Job は評価の schema の session を自分の process の中で動かし、一つの session を Aurora の lease で一つの process にだけ持たせるので、評価で動く候補の formica には Temporal の接続先もトークンも渡しません。

Temporal への接続は、Pod の projected ServiceAccount token で認めます。formica の Temporal の server は、公式の server に ClaimMapper を足して作ります。ClaimMapper は Kubernetes の TokenReview で token を確かめ、ServiceAccount から namespace ごとの権限を決めます。権限の対応は、コントローラが Agent カスタムリソースから作る ConfigMap に置きます。新しい役割を足せば、その役割の namespace と権限も Agent の YAML から決まります。認証の仕組みを自分で発明せず、Kubernetes の身元をそのまま使います。

session を動かす activity は、Pi Durable の session を開いて仕事がなくなるまで進めます。進めている間は heartbeat を送り、session の ID、動かしている Pod、activity が動いている時間、run が動いているかを載せます。worker が落ちて heartbeat が途切れると、Temporal は activity を別の worker に配り直し、その worker が Aurora の storage から session を resume します。Pi Durable の storage は一度に一つのプロセスしか書けないので、activity は session の lease を取ってから開きます。Temporal が同じ workflow の activity を同時に一つしか動かさないことに加えて、lease の token が古い書き込みを拒むので、所有者が二人になる隙はありません。

| 要件 | 作り方 |
|---|---|
| session を複数の worker に自動で分ける | session ごとの activity を役割の task queue に出し、Temporal がその queue を poll する worker に配る |
| 落ちた worker の session を別の worker に移す | activity の heartbeat が途切れたら Temporal が別の worker に配り直し、その worker が storage から resume する |
| 同じ session の実行の所有者を一つに保つ | workflow の ID を session の ID にし、activity は一度に一つ。storage の lease の token が古い書き込みを拒む |
| 大量の実行の要求を永続のキューで受ける | Temporal の task queue。Temporal の永続化は Aurora PostgreSQL に置く。session の workflow は dispatcher の Pod が進め、役割の Pod は activity だけを受ける |
| worker の処理能力に応じて配る | worker が同時に受ける activity の数を Agent の capacity で決める。Pod の CPU とメモリは Agent の resources で、その数の session を動かせる大きさにとる。空きの無い worker は poll しない |
| リアルタイムとバッチの優先度を分ける | 人間の Slack の呼びかけ、レビューと CI の知らせを受ける役割の会話は priorityKey 1、Issue の実装と PR の直しを進める作業の session は 3、評価の再生と Outer と Meta の改善は 5 |
| 人や製品ごとに公平に配る | fairnessKey を、dispatcher が allowlist と照らして決めた Issue のリポジトリにし、リポジトリの分からない session は役割ごとにまとめる。人は Issue と Slack を通して役割に頼むので、依頼した人では分けない。Temporal の matching.enableFairness は tools/install/temporal-values.yaml の dynamic config で、すべての queue に効かせる |
| LLM と道具ごとの実行数と呼び出しの速さを絞る | LLM の呼び出しは Aurora の上の呼び出しの窓で、モデルごとの TPM と同時の数を固定層の上限に収める。評価の Job は同じ quota を使うが記録が評価の schema に残るので、固定層の evaluationShare で本番と評価に上限を分け、合わせても上限を越えない。どちらの分も一つ以上の TPM と同時の呼び出しを持つ割合だけを受ける。それぞれの分は固定層の builderShare でさらに builder とほかの役割に分け、モデルの上限と重い sandbox の数を、同じ側の役割の行だけで数える。builder の利用者は builder の名の行なら書けるので、分けずに数えると、偽の呼び出しや sandbox の行でほかの役割の分を奪える。Meta の候補は分け方のコードも自分のソースで動かすので、この分け方を守るとは限らない。候補は一つずつしか流れず、越えた分は Bedrock が断り、使ったお金は採点する Job が数えて止める。窓の確かめは serializable の transaction で行い、誰でも取れる advisory lock は使わない。重い sandbox の数は、固定層の sandbox の数で Pod の数を抑えて絞る |
| 複数の agent を別の worker で並べて動かし、結果をまとめる | task のグラフの workflow が、依存の無い step の session を子の workflow として並べて始め、全部の結果を待ってまとめる |
| agent、ブラウザ、コード実行を別のサービスとしてつなぐ | コード実行とブラウザは Agent Sandbox の sandbox の Pod で、web の読み込みは web の proxy で、MCP は MCP の proxy で、それぞれ権限を分けた別のサービスとして動く。session をまたぐ制御は、dispatcher の Pod が制御の activity として受ける |
| task の依存を持つ (A と B のあとに C) | task のグラフの step に after を書き、そこに挙げた step がすべて終わってから始める |
| 親のキャンセルを子に伝える | 子の workflow は親が閉じたら止める設定で始め、activity はキャンセルを受けたら Pi Durable の session を止めて sandbox を手放す |
| 外の承認と webhook を待ち、期限が来たら別の処理に分ける | 期限付きの待ちの workflow が settle の signal を待ち、来ないまま期限が来たら、決めた session の mailbox に知らせを書く。PM は Issue で人に判断を求めたら wait_for_human で待ちを始め、答えが来たら stop_waiting で止める。答えを待つ Issue が ready のまま WIP を使い続けない |
| 定期実行と時刻指定で agent を起こす | Agent の schedules に書いた cron を、コントローラが ConfigMap に集め、dispatcher が Temporal の Schedule にそろえる |
| 長く動く道具の worker の生存と進み具合を見る | activity の heartbeat に、動かしている Pod、動いている時間、run が動いているかを載せる。heartbeat が途切れれば別の worker に移す |
| 動いている、落ちた、待っている task を横断で探す | workflow に検索の属性を付ける。役割、session、リポジトリ、今の状態 |
| 履歴からどこで落ちたかを追う | Temporal の event の履歴と、Pi Durable の session の記録を、同じ session の ID で引く |
| 落ちた workflow を指定した履歴の地点からやり直す | Temporal の reset を、formica の運用の CLI から呼ぶ。session の中は Pi Durable の checkpoint から続ける |
| 運用者が task を止め、キャンセルし、続ける | workflow への pause と resume の signal と、キャンセル。固定層の停止スイッチは今までどおり役割の外で効く。dispatcher は閉じた workflow を始め直さないので、止めた session は仕事が残っていても動かず、落ちた session は ops reset で戻す。始め直さない session には Aurora で印を付け、KEDA の仕事にも数えないので、Pod を起こしたままにしない。reset で workflow が動き直せば、dispatcher が印を外す |
| 多数の実行をまとめてキャンセル、終了、再処理する | 検索の属性で選んだ workflow に、Temporal の batch の操作を掛ける |
| 多数の workflow を見て、滞留と失敗を見つける | dispatcher が一分ごとに、配られずに待つ activity、heartbeat の途切れた activity、試し直しの続く activity と、落ちた workflow を探し、triage の mailbox に障害として知らせる。同じ滞りと同じ落ちの知らせは一度だけで、ops reset で戻したあとにまた落ちるか、直ったあとにまた滞れば、また知らせる |

スケールは KEDA で、やるべき仕事の量に合わせます。KEDA の trigger は大きい方の値で動くので、上限を trigger で表すことはできません。そこで Aurora の desired_replicas という一つの関数が、仕事の量から決めた Pod の数を上限で抑えてから返し、KEDA の postgresql の trigger はその値をそのまま Pod の数にします。KEDA は役割ごとに別々に聞くので、関数は一つの lock の下で順に答え、答えた Pod の数を役割ごとに残します。Aurora の接続と sandbox は役割どうしで分け合う上限なので、ほかの役割にすでに許した Pod の分を引いてから数えます。

| 指標 | 用途 | 取り方 |
|---|---|---|
| 未処理の session の数 | 追加の worker が要るかを決める | 仕事があり、どの worker も lease を持っていない session。Temporal の task queue に積まれている activity と同じもの |
| 動いている agent の数 | worker の負荷を見積もり、動いている間は縮めない | lease を持って動いている session の数と、worker が十五秒ごとに書く heartbeat |
| LLM の同時の呼び出しの数 | API の rate limit を守る | LLM の呼び出しの記録。呼び出しの窓が同時の数を絞る |
| 動いている道具の数 | sandbox の容量を守る | heartbeat の、使っている重い sandbox とツール呼び出しの数 |
| キューの滞留の時間 | 利用者の待ち時間を見る | Temporal の schedule-to-start の遅れ。決めた時間を越えたら alarm にする |
| Aurora の接続の数 | DB の限界を見る | pg_stat_activity の数と max_connections |

Pod の数は、未処理の session と動いている session を Agent の capacity で割った数で、session を動かしている Pod の数より少なくはしません。これを三つの上限で抑えます。Bedrock の TPM の quota のうち、本番の分を builderShare で分けたその役割の側の分から、同じ側のほかの役割が直近の一分に使った分を引き、一つの Pod が使う TPM で割った数。Aurora の max_connections のうち formica に回す割合から今の接続を引き、一つの Pod の接続の数で割った数。sandbox を使う役割では、固定層の sandbox の数を builderShare で分けたその役割の側の分から、同じ側のほかの役割に許したか使っている数を引き、capacity で割った数。一つの Pod が使う TPM は、その役割の直近の十分の記録から取り、まだ記録が無ければ固定層の見積もりを使います。上限は増やすときだけに効き、動いている session を持つ Pod を上限のために減らすことはしません。

道具が呼ぶ外の API の rate limit は、その API が示す待ち時間に従って守ります。GitHub が 429 か、残りが 0 の 403 で断ったら、GitHub の client は retry-after か x-ratelimit-reset の時間だけ、一度に一分まで待って三度まで送り直し、それでも断られれば誤りにして、役割の task の試し直しに任せます。

上限の計算は見積もりなので、実際の呼び出しは呼び出しの窓が守ります。LLM を呼ぶ前に、serializable の transaction の中で、同じ側の役割の直近の一分の token と動いている呼び出しの数が、固定層の上限のうちその側の分に収まるかを確かめ、収まらなければ間を空けて待ちます。答えが来たら、本当に使った token で記録を直します。増やしても TPM が足りずに待つだけの Pod には、お金を払いません。

縮めるときは、持っている session を引き継いでから止めます。KEDA が Pod を減らすと、その Pod は SIGTERM を受けて新しい activity の poll をやめ、開いている session を一つずつ閉じます。閉じると Pi Durable は動いている task を打ち切るので、途中のモデル呼び出しやツール呼び出しは終わるのを待ちません。終わっていない呼び出しは storage に残った続きから、次の worker がやり直します。閉じた session は眠りの期限を書き戻して lease を手放し、activity は引き継いだことを成功の結果として返します。worker はすべての session を手放してから戻り、Pod はそのあとでデータベースの接続を閉じます。workflow がすぐに次の activity を出して別の worker に配り、その worker が storage から続けます。引き継ぎは試し直しに数えません。固定層の停止スイッチが入っている間は、activity が間を延ばしながら試し直し、見張りはそれを試し直しの滞りに数えません。役割の Pod の terminationGracePeriodSeconds は、session を閉じて重い sandbox を眠らせ終えるのに足りる長さにとり、builder と judge は十五分にします。減らす速さは一分に一つまでにし、五分続けて仕事が少ないときだけ減らします。増やすときは三十秒に四つまで速く増やします。仕事が無い役割は、動いている session も未処理の session も無くなってから五分で 0 になります。session の workflow は常に動く dispatcher の Pod が進めるので、役割の Pod が 0 でも仕事の知らせは失われず、activity が役割の task queue に積まれて待ちます。

session の workflow は何日も動き続けるので、版を上げると、前の版のコードで記録した履歴を新しいコードで読み直します。dispatcher の二つの Pod は順に入れ替わるので、入れ替えの途中は、新しい Pod の dispatcher の知らせを古い Pod の worker が処理することもあります。workflow のコードで command の出し方を変えるときは、変えた道を patched で囲み、印の無い run には前の版の動きを残します。前の版で記録した履歴は packages/orchestration/test/fixtures に置き、replay.test.ts が今のコードで読み直します。patched で囲まずに出荷した版があれば、その版で新しい道を通った run は、次の版で読み直すと食い違います。そうした run は検索で探して ops reset で戻すか、止めて始め直します。

Temporal の本体は Helm の chart で cluster の中に置き、永続化と検索の store は Aurora の別の database に置きます。frontend は ClusterIP の Service だけで外には開けず、NetworkPolicy で formica の namespace の Pod だけを 7233 に通します。KEDA は Aurora の desired_replicas を読むので、Temporal には届きません。formica の namespace のほかの Pod が届いても、ServiceAccount に Temporal の権限が無ければ、ClaimMapper は何も与えません。sandbox の Pod からは届きません。Temporal の namespace、検索の属性、dynamic config は、ほかの manifest と同じく YAML で置きます。

| 層の境目 | 決めたこと |
|---|---|
| 会話と作業の session の間の依頼と返事、知らせ | Aurora の mailbox に残す。役割どうしは GitHub と Slack の合図で渡し、専用の経路を作らない。Temporal の signal は、同じ役割の namespace の中で mailbox から workflow に渡すときだけ使う |
| Temporal の権限 | 役割ごとの namespace と、ServiceAccount の token を TokenReview で確かめる ClaimMapper |
| session の storage | Pi Durable の storage を Aurora に置いたまま使う。Temporal は session の中身を持たない |
| 定期実行 | Agent の schedules を、コントローラが Temporal の Schedule にする。CronJob は使わない |
