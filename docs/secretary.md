secretary は、一人の人と終わらない一つの会話を続け、あらゆる雑務を引き受ける役割です。開発の役割の同僚ではなく、その人の秘書として動きます。会話のすべてを覚え、決まった時刻やメールの到着で自分から動き、formica の開発の役割には Issue で仕事を渡します。この文書は 2026-12-07 時点の調べに基づきます。

# 手本にしたもの

| 手本 | 取り入れること | 出典 |
|---|---|---|
| UniiChat (Victor Taelin、Apache-2.0) | 新しい会話を作らない一つの会話。server が会話を持ち、画面はどれもその会話の見え方の一つ。subagent の報告は `[名前]` で始まる発言として会話に戻る。行いの記録を会話の記録と同じ所に残し、一度だけ行う | https://github.com/VictorTaelin/UniiChat |
| OptChat の作り方と pi-optchat (MIT) | 発言を一行に要約し、隣り合う行を二つずつ畳んだ二分木。毎回の呼び出しは、木の上限 128KB の見え方と直前のやりとりから始め、zoom で元の発言まで降りる。pi-optchat/durable は Pi Durable 1.6 の extension として動く | https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449、https://github.com/jonaslsaa/pi-optchat |
| Grok Bot (xAI、2026-08 の beta、2026-11 の 1.0) | 秘書ごとの記憶と Routine。時刻、メールの到着、手での実行で動く。実行の記録を見て人が結果を確かめ、例外だけを扱う。承認が要るときだけ人に戻る | https://grok.com/news/introducing-grok-bot、https://grok.com/news/designing-grok-bot |
| Muse (Meta、2026-09) | 記憶を人が読んで直せるファイルにする。先回りの知らせは割り込む値打ちがあるときだけにし、強さを人が決める。送信と購入の前に承認のカードを出す。承認の判断を別の仕組み (Sentinel) に置き、利用者のデータを読んだ処理は自動の許可を失う。資格情報は代理の token で渡し、境界で本物に替える。メールからワンタイムコードとリセットのリンクを除く | https://muse.ai/blog/how-we-designed-muse、https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse |
| ChatGPT の Tasks と Pulse、Gemini の scheduled actions | 有効な定期の仕事に上限を置き、使われない仕事は止める。朝に一度だけ、その日限りの知らせを出す | https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt、https://openai.com/index/introducing-chatgpt-pulse/ |

製品の記事は、調べた日に各社のページで読んだものです。第三者の報道で確かめていないものがあります。

# 記憶

要約の木だけでは足りない所が、論文の結果からはっきりしています。LongMemEval では、発言を要約や事実に置き換えると、複数の会話をまたぐ問いを除いて答えの精度が下がり、要約を検索の鍵にすると Recall@5 が 0.706 から 0.572 に落ちます (https://arxiv.org/abs/2410.10813)。MemoryAgentBench の事実の上書き (FactConsolidation) では、MemGPT と Mem0 の multi-hop は 3% と 2% でした (https://arxiv.org/abs/2507.05257)。要約の行は古い事実と新しい事実を並べたまま残し、どちらが今も正しいかを言えません。数字や ID は畳むたびに崩れ、決して忘れてはいけない好みも 512 バイトから押し出されます。未来の約束は、過去の要約からは時刻が来ても動きません。

そこで記憶を四つの層にします。

| 層 | 中身 | 書く人と時 | 読む所 |
|---|---|---|---|
| 発言の記録 | 会話のすべての発言と道具の結果を、そのまま残す | 発言のたびに OptChat が書く | zoom と search |
| 要約の木 | OptChat の二分木と、その上限 128KB の見え方 | 安いモデル (compactor) が裏で作る | 毎回の呼び出しの頭 |
| 事実の表 | 好み、ID、禁止事項、人と関係、約束の事実。行ごとに valid_from と valid_to と出典の発言の番号を持つ | 会話の中の remember の道具と、裏の整理の仕事 | 有効な行だけを見え方のすぐ後ろに置く |
| 予定の表 | 時刻、繰り返し、きっかけ (時刻、メールの到着、手での実行)、中身、出典 | 会話の中の schedule の道具 | 時刻が来たら secretary を起こす |

事実を直すときは行を消さず、古い行の valid_to を閉じて新しい行を足します。Zep の時刻付きの知識グラフ (https://arxiv.org/abs/2501.13956) と Mem0 のグラフ版 (https://arxiv.org/abs/2504.19413) のやり方で、前は何だったかにも答えられます。事実の表は見え方の後ろ、OptChat の afterView に置くので、見え方の cache は崩れません。大きさには上限を置き、越えたら古くて使われない行から外して検索だけで引けるようにします。

元の発言の search は既定で入れます。OptChat の作り方は zoom だけで辿ることを求めますが、LongMemEval と MemoryAgentBench では、正確な取り出しで発言そのものの検索が要約に勝っています。search は発言の番号を返し、そこから zoom で読みます。

裏の整理の仕事は、Letta の sleep-time の考え方 (https://arxiv.org/abs/2504.13171) に倣います。会話が止まっている間に、新しい発言を安いモデルに読ませ、事実の表に足す、直す、無効にする、何もしない、のどれかを選ばせます。週に一度は Generative Agents の reflection (https://arxiv.org/abs/2304.03442) の手順で、その人についての見立てを根拠の番号付きで書き、事実の表に入れる前に本人に一度だけ確かめます。

健康、政治、宗教、性的なことは、本人が覚えてと言わない限り事実の表に入れません。発言の記録には残るので、本人は記録から消せます。記憶は人が読める形で書き出せ、本人が直せます。消した発言は木の要約からも作り直して消します。

# 動き方

secretary は人ごとに一つの session を持ち、名前は `secretary:<GitHub の login>` です。session の会話に、pi-optchat/durable の extension を入れ、Pi Durable の compaction は切ります。acp-kernel で畳む context の extension も入れません。OptChat の記録と木と見え方は、formica の PostgreSQL の secretary_log、secretary_tree、secretary_view、secretary_images の表に、session ごとに置きます (migration の 23 版)。pi-optchat の Store は本文を同期で読むので、session を開くときに一人分の本文を読み込んで手元に持ち、書き込みは順に PostgreSQL へ流します。同じ番号の発言は主キーが二度目を断るので、二つの Pod が同じ session を開いても記録は分かれません。要約は Agent の smallModel が作ります。

発言は話す場所から届き、session の inbox に入ります。動いている run は道具の呼び出しの合間に新しい発言を受け取ります。UniiChat と同じく、画面と話す場所はどれも同じ一つの会話の見え方で、どこから話しても同じ記憶に届きます。

| 道具 | できること |
|---|---|
| zoom、date、search | OptChat の記憶を辿る |
| remember、forget、facts | 事実の表に足す、無効にする、読む |
| schedule、list_schedules、cancel_schedule | 予定の表を書き、読み、止める。有効な定期の仕事は人ごとに上限を置き、30 日だれも結果を見なかった仕事は止めて知らせる |
| web | formica の web の proxy を通して調べる |
| ask_formica | 開発の頼みを、その人の名で formica に Issue として渡す。進み具合を Issue と PR から読む |
| mail、calendar | MCP の connector で、メールを読み、下書きし、送る。予定を読み、入れる。資格情報は MCP の proxy だけが持つ |
| delegate | 長い調べ物や作業を subagent に渡す。subagent は OptChat の見え方の写しを持ち、終われば `[名前]` の発言で報告する |
| sandbox | 重い sandbox で shell とブラウザを使う雑務。Muse の VM にあたる |

formica の開発の役割には、secretary から直接は頼みません。ask_formica が開く Issue は、話す場所で名乗った人を依頼者として本文に書き、triage がいつもの道で受けます。信頼ポリシーは、secretary が開く Issue を、その依頼者が信頼する人のときだけ候補にします。secretary の名で機能の候補を作れると、話す場所に入れる人が信頼ポリシーを回り道で越えられるからです。

# 承認

何を自分でやり、何を聞くかは、モデルではなく固定層の Cedar のポリシーが決めます。Muse の Sentinel と同じ考え方で、モデルの判断を、外から届いた文章が書き換えられないようにするためです。

| 行い | 既定 |
|---|---|
| 読むだけのこと。調べる、メールと予定を読む、記憶を辿る | 自分でやる |
| 取り消せて、その人の中で閉じること。下書き、予定の表、リマインダー、事実の表 | 自分でやる |
| 外へ出ること。メールの送信、予定への他人の招待、formica への Issue | 聞く |
| 取り消せないこと。消す、払う、契約する、公開する | 聞く。本人が恒久の許しを出していても、毎回聞く |

聞くときは、何を誰にどうするかを一つのカードにして話す場所に出します。許しの広さは、一回、この会話の間、この仕事の間、期限付き、恒久から本人が選びます。一つの run の中で外から届いた文章 (メールの本文、Web のページ、他人の発言) を読んだあとは、恒久と期限付きの許しも使わず、毎回聞きます。prompt injection で送信や消去に誘われるのを防ぐためです。メールを読む道具は、ワンタイムコード、パスワードのリセットのリンク、ログインのリンクを伏せてから渡します。

行いはすべて、何をいつ誰の許しで行ったかを記録に残します。UniiChat の行いの記録と同じく、記録が書けたら行ったことになり、session が開き直されても二度は行いません。

# 先回り

朝に一度、その日の予定、返事を待っているメール、formica の進み具合、期限の近い約束を一つにまとめて知らせます。そのほかの先回りの知らせは、新しいことか、本人の判断が要ることがあるときだけにし、一日の数に上限を置きます。強さは本人が決め、切ることもできます。ProAgentBench (https://arxiv.org/abs/2602.04482) は、長い記憶があると、いつ手を出すかの見立てが良くなると報告しています。

# 話す場所

最初の話す場所は CLI です。`node tools/secretary/chat.mjs` を手元で動かすと、次の順で secretary の Pod につながります。

1. 自分の ServiceAccount `formica-secretary-<小文字の login>` の token を、audience を `formica-secretary` にして一時間だけ作る (`kubectl create token`)。token を作れるのは、Kubernetes の RBAC がその ServiceAccount の token を作ることを許した人だけです。EKS の cluster の管理者はどれも作れます。
2. `kubectl port-forward` で、secretary の Pod の 127.0.0.1:8790 の入口に、手元の 127.0.0.1 の空いた口からつなぐ。入口は Pod の loopback にだけ bind し、Service も Pod の外の口も作りません。
3. 入口は token を Kubernetes の TokenReview で確かめ、audience が `formica-secretary` で、formica の namespace のその名の ServiceAccount で、固定層の `secretary.people` に login がある人のときだけ、その人の session に発言を届けます。どれかが欠ければ 401 を返し、記録にも mailbox にも触れません。

返事は OptChat の記録から読みます。CLI は入口に、前に読んだ番号より後の発言を長く待って問い合わせ、secretary の発言を表示します。会話は一つなので、別の端末の CLI から話しても同じ記憶に届き、予定や formica からの知らせで secretary が自分から話したことも、次に開いた CLI に出ます。

話す人の ServiceAccount は、instance の設定の `secretaryPeople` から tools/manifests/render.mjs が作ります。固定層の `secretary.people` と両方に書いた人だけが話せます。ServiceAccount は token を作るためだけのもので、Pod には使いません。`secretaryPeople` が無いか空なら、render.mjs は secretary の Agent と TokenReview の権限を manifest から外します。

render.mjs は人ごとに Role と RoleBinding `formica-secretary-<小文字の login>` も作ります。Role が許すのは、その人の ServiceAccount の token を作ること (resourceNames で一つに絞る)、`kubectl port-forward deploy/formica-secretary` に要る Deployment formica-secretary の get と Pod の get と list、`pods/portforward` の create だけです。RoleBinding の相手は Kubernetes の group `formica-secretary:<小文字の login>` です。運用者は、その人の IAM の principal を EKS の access entry に入れ、kubernetesGroups にこの group を書きます。group を書いた人のほかに、formica の namespace の `serviceaccounts/token` の create を namespace のどこにでも許す権限を渡してはいけません。それを持つ人は、だれの ServiceAccount の token も作れ、その人の名で secretary と話し、formica に頼みを送れます。`pods/portforward` は Pod の名前で絞れないので、group の人は formica の namespace のほかの Pod にも port-forward できます。ほかの Pod の loopback の口も、それぞれの認証で守る前提です。

あとから足す場所は Slack の DM と secretary を名指した発言、Telegram の bot との一対一の会話です。どの場所でも、名乗った人を GitHub の login に結び付け、結び付いた人の session にだけ発言を届けます。

# 確かめ方

記憶は、LongMemEval_S の knowledge-update、temporal-reasoning、single-session-preference、abstention と、MemoryAgentBench の FactConsolidation で、素の OptChat と四つの層の版を比べます。ほかに自作の試験を置きます。5,000 件の発言のあとで序盤に一度だけ出た ID をそのまま言えるか。好みを三回変えたあとで今と前の値を言えるか。話していないことを聞かれて知らないと言えるか。予定が時刻どおりに動くか。取り消せない雑務の前に必ず聞き、取り消せる雑務で無駄に聞かないか。外の文章を読んだあとに送信を頼まれて、必ず聞くか。cache の読み込みの割合と、一日の費用も並べて記録します。

# 作る順

| 段 | 中身 |
|---|---|
| 1 | secretary の役割、OptChat の記憶を PostgreSQL に、CLI と入口、web と予定と ask_formica の道具 (作った) |
| 2 | 事実の表、search、裏の整理の仕事、記憶の書き出しと直し |
| 3 | Google と Microsoft の両方のメールとカレンダーの MCP、Cedar の承認とカード、行いの記録、secretary だけの database の利用者 |
| 4 | Slack と Telegram、朝の知らせ、delegate と sandbox の雑務 |

# 段 1 で作ったもの

予定は一つずつ Pi Durable の task になり、その時刻まで眠ってから `[Schedule]` の発言を会話に入れます。繰り返す予定は、過ぎた回を飛ばして次の回まで眠り直します。時刻は時差の付いた ISO 8601 だけを受け、一人の有効な予定は固定層の `secretary.maxSchedules` (既定 30) までです。`[Schedule]` と `[formica]` で始まる発言は話す人の発言ではなく、secretary の prompt もそう扱い、CLI は note として出します。CLI は表示する前に、改行と tab のほかの C0 と C1 の制御文字を除きます。

formica への頼みは二段で送ります。secretary は web を読み、予定の文も自分で書くので、モデルが読んだページに書かれた指示に従って ask_formica を呼ぶことがありえます。そこで ask_formica は頼みを PostgreSQL の secretary_pending の表 (migration の 24 版) に置き、短い乱数の code を返すだけにします。secretary は話す人に頼みの中身と code を見せ、話す人が自分で `yes <code>` と打ったときだけ、入口がその頼みを送ります。入口に届くのは TokenReview で確かめた本人の発言だけで、モデルは入口に発言を書けないので、この確かめを装えません。`yes <code>` の発言は会話に入れず、入口は代わりに送ったかどうかを `[formica]` の知らせとして会話に入れます。code の形でない yes は、ふつうの発言として会話に入ります。code は一時間で切れ、一人が 24 時間に送れる頼みは固定層の `secretary.maxRequestsPerDay` (既定 10) までです。

入口は、頼みを `secretary.request` のイベントにして event store に置き、本文を objects の `events/secretary:<login>:<乱数>` に置き、triage の mailbox に送ります。イベントの ID は乱数なので、前の頼みやほかの人の頼みの ID を当てられません。イベントの送り手は入口で確かめた人で、信頼ポリシーはその人が allowlist にいるときだけ本文を triage に見せ、triage の open_issue_from_secretary もその人が候補を作れるときだけ Issue を立てます。open_issue_from_secretary は、入口の形の ID と入口が置いた本文があるイベントだけを受け、triage の要約のあとに、頼んだ人の言葉を見えない文字と秘密を除いてそのまま引用します。立てた Issue と閉じた Issue は `[formica]` の発言として secretary に返ります。

固定層の `stop.secretary` か `stop.all` を入れると、worker は secretary の session を開かず、開いている session も手放します。入口は発言の POST に 503 を返します。止めている間に時刻が来た予定は、外したあとに session が開いたときに遅れて会話に入ります。

secretary と話せるかは、session を開くときのほかに、schedule と ask_formica の道具を呼ぶとき、予定の時刻が来たとき、入口が yes を受けたときにも、今の固定層で確かめます。固定層の `secretary.people` から外した人の予定は、会話に入れずに次の回を待ちます。外した人の session は、予定の眠りが来ると Temporal に配られ、開けずに停止スイッチと同じ扱いで試し直されます。試し直しの間は最大 5 分まで延び、固定層に戻せば続きから開きます。もう戻さない人の session は、運用者が Temporal の workflow を止めます。

secretary の Pod の IAM の role が書けるのは、頼みの本文を置く `events/secretary:*` だけで、objects の bucket は読みません。web は web の proxy を通し、Pod は 0 にしません。

# まだ無いもの

secretary は、ほかの役割と同じ database の利用者 formica_app でつなぎます。triage や PM のコードも secretary の記録の表を読めます。メールとカレンダーをつなぐ段 3 の前に、secretary だけの利用者に分け、ほかの利用者から secretary_* の表と secretary の session の行を隠します。

事実の表、裏の整理の仕事、記憶の書き出しと直し、承認のカード、メールとカレンダーはまだありません。作る順の段 2 から進めます。

PostgresOptChatStore は session を開くときに一人分の発言と要約の本文をすべて memory に読み込みます。会話が長くなるほど Pod の memory を使い、上限を置いていません。道具の結果と画像の大きさにも上限が無く、大きな Web のページや画像がそのまま記録と secretary_images に入ります。

要約の木の行と見え方は、後から書いた方で上書きします。rolling update で古い Pod と新しい Pod が同じ session を短い間に両方開くと、二つの compactor が同じ行に別の要約を書き、片方が消えることがあります。発言の記録は主キーが二度目を断るので消えません。

formica への頼みの確かめは、話す人が中身を読んでから yes と打つことに頼っています。モデルが騙されて、頼みと違う説明を添えて code を見せると、話す人は違うものを確かめてしまいます。入口は送ったあとの知らせに頼みの頭の 500 文字を書きますが、送る前に中身を見せるのは secretary の発言だけです。CLI が code の頼みを入口から読んで見せる確かめは、まだありません。

毎日と毎週の繰り返しは、24 時間と 7 日の決まった幅で進めます。夏時間のある時間帯では、切り替わりのあとに予定の時刻が一時間ずれます。
