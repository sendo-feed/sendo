# 開発の流れ

> Development flow
> sendo-feed

相談から Issue を作り、実装とレビューを回してマージし、親 Issue を閉じるまでの流れを図にしたもの。sendo と sendo-reader に共通する。

図には、段階、人間が判断する場所、止まる条件だけを書く。細かい手順と決まりの正本は、AGENTS.md の「変更の進め方」、スキル（`.claude/skills/`）、[CONTRIBUTING.md](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md) にあり、図の下の表から各段階の節へたどれる。図と正本が食い違ったら、正本に従う。

**スキルの流れ（段階、人間の判断の場所、止まる条件）を変えたら、この図も直す。** CONTRIBUTING.md の決まりや、AGENTS.md の「変更の進め方」を変えたときも同じ。

図の印：

- 黄色の六角形（★）：人間が判断する場所
- 四角：エージェントがする段階
- ひし形：分かれ道
- 角の丸い四角：始まりと終わり、戻る先

## 1. 全体の流れ

3 つのスキルが受け持つところを枠で分けている。

- `create-issue`：相談から Issue を作るまで
- `resolve-issue`：渡された Issue を最後まで進める（このスキルを回すセッションが**親**）
- `review-loop`：サブ Issue ごとに親が作る**子**が、実装のあとに回す

```mermaid
flowchart TD
  start(["相談"])

  subgraph CI["create-issue"]
    c1["① 材料を集め<br>親か単独かと単位を決める"]
    c2["② 下書きを書き<br>着手の判定を通す"]
    hA{{"★A 下書きの了承"}}
    c3["③ Issue を作り<br>サブ Issue を親に結ぶ"]
  end

  subgraph RI["resolve-issue（親）：任せるまで"]
    hB{{"★B マージの指示<br>（#N を resolve して）"}}
    r1["④ 範囲を固め<br>進行記録に書く"]
    r2["⑤ 次のサブ Issue を選ぶ"]
    q1{"決定の<br>サブ Issue？"}
    hC{{"★C 決定の中身の合意"}}
    r3["⑥ 子を作って任せる"]
  end

  subgraph RL["子（実装と review-loop）"]
    l1["⑦ 実装し<br>自己レビュー"]
    l2["⑧ 下書きの PR を<br>レビュー待ちにし<br>Codex のレビュー（最大 3 回）"]
    l3["⑨ セキュリティ指摘の対応<br>最新 HEAD の確認"]
  end

  subgraph RI2["resolve-issue（親）：報告を受けてから"]
    q2{"子の報告"}
    hD{{"★D 打ち切りのあとの選択<br>ほかの止まったとき（図 3）"}}
    back1(["判断に応じて、同じ子に伝えるか<br>子を作り直すか、⑤ に戻る（図 3）"])
    r4["⑩ マージの条件を<br>確かめてマージ"]
    q3{"残りの<br>サブ Issue？"}
    back2(["⑤ に戻る"])
    hE{{"★E 親 Issue を閉じる確認"}}
    done(["親 Issue を閉じる"])
  end

  start --> c1 --> c2 --> hA --> c3 --> hB --> r1 --> r2 --> q1
  q1 -->|はい| hC --> r3
  q1 -->|いいえ| r3
  r3 --> l1 --> l2 --> l3 --> q2
  q2 -->|止まった| hD
  hD --> back1
  q2 -->|マージできる| r4 --> q3
  q3 -->|はい| back2
  q3 -->|いいえ| hE --> done

  classDef human fill:#fff3bf,stroke:#e67700,stroke-width:2px,color:#000
  class hA,hB,hC,hD,hE human
```

| 段階 | 詳しい手順 |
|---|---|
| ① 材料を集め、親か単独かと単位を決める | create-issue の[手順 1](../.claude/skills/create-issue/SKILL.md#1-材料を集める)・[手順 2](../.claude/skills/create-issue/SKILL.md#2-親か単独かを決め単位を分ける)、CONTRIBUTING.md の「[親 Issue とサブ Issue](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#親-issue-とサブ-issue)」、AGENTS.md の「[変更の進め方](../AGENTS.md#変更の進め方)」 |
| ② 下書きを書き、着手の判定を通す | create-issue の[手順 3](../.claude/skills/create-issue/SKILL.md#3-下書きを書く)・[手順 4](../.claude/skills/create-issue/SKILL.md#4-着手の判定を通す)、CONTRIBUTING.md の「[着手の判定](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#着手の判定)」 |
| ★A 下書きの了承 | create-issue の[手順 5](../.claude/skills/create-issue/SKILL.md#5-下書きを見せて了承をもらう)、CONTRIBUTING.md の「[Issue を作るとき](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#issue-を作るとき)」 |
| ③ Issue を作り、サブ Issue を親に結ぶ | create-issue の[手順 6](../.claude/skills/create-issue/SKILL.md#6-作る)・[手順 7](../.claude/skills/create-issue/SKILL.md#7-サブ-issue-として親に結ぶ) |
| ★B マージの指示 | resolve-issue の[手順 1](../.claude/skills/resolve-issue/SKILL.md#1-指示を受けて範囲を固める)、CONTRIBUTING.md の「[マージの指示と、及ぶ範囲](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#マージの指示と及ぶ範囲)」 |
| ④ 範囲を固め、進行記録に書く | resolve-issue の[手順 1](../.claude/skills/resolve-issue/SKILL.md#1-指示を受けて範囲を固める)・「[進行記録](../.claude/skills/resolve-issue/SKILL.md#進行記録)」。止まったあとの再開は[手順 2](../.claude/skills/resolve-issue/SKILL.md#2-再開のときはgithub-の記録から続きを決める) |
| ⑤ 次のサブ Issue を選ぶ | resolve-issue の[手順 3](../.claude/skills/resolve-issue/SKILL.md#3-次のサブ-issue-を選ぶ)。サブ Issue は並行して進めず、一覧の順番に 1 つずつ |
| ★C 決定の中身の合意 | resolve-issue の[手順 4](../.claude/skills/resolve-issue/SKILL.md#4-決定のサブ-issue-は子に任せる前に中身を合意する)、CONTRIBUTING.md の「[決定のサブ Issue](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#決定のサブ-issue)」 |
| ⑥ 子を作って任せる | resolve-issue の[手順 5](../.claude/skills/resolve-issue/SKILL.md#5-子を作って任せる) |
| ⑦ 実装し、自己レビュー | review-loop の[手順 0](../.claude/skills/review-loop/SKILL.md#0-準備)・[手順 1](../.claude/skills/review-loop/SKILL.md#1-codex-に出す前に自己レビューする) |
| ⑧ 下書きの PR をレビュー待ちにし、Codex のレビュー | review-loop の[手順 2](../.claude/skills/review-loop/SKILL.md#2-下書きの-pr-を用意する)〜[手順 6](../.claude/skills/review-loop/SKILL.md#6-コードレビューの終了を判定する)、CONTRIBUTING.md の「[レビューの進め方](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#レビューの進め方)」・「[終了の条件](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#終了の条件)」 |
| ⑨ セキュリティ指摘の対応、最新 HEAD の確認 | review-loop の[手順 7](../.claude/skills/review-loop/SKILL.md#7-セキュリティ指摘に対応する)・[手順 8](../.claude/skills/review-loop/SKILL.md#8-マージ前に最新-head-を確認する)。子はマージせず、親に報告する |
| ★D 打ち切りのあとの選択、ほかの止まったとき | resolve-issue の[手順 6](../.claude/skills/resolve-issue/SKILL.md#6-子の報告を受ける)、CONTRIBUTING.md の「[打ち切りのあと](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#打ち切りのあと)」。止まる条件と戻る先は[図 3](#3-止まるところと戻る先) |
| ⑩ マージの条件を確かめてマージ | resolve-issue の[手順 7](../.claude/skills/resolve-issue/SKILL.md#7-マージの条件を確かめてマージする)、CONTRIBUTING.md の「[マージの条件](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#マージの条件)」・「[マージ前の確認](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#マージ前の確認)」 |
| ★E 親 Issue を閉じる確認 | resolve-issue の[手順 8](../.claude/skills/resolve-issue/SKILL.md#8-最後の確認をして親-issue-を閉じる)、CONTRIBUTING.md の「[親 Issue を閉じるまでの確認](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#親-issue-を閉じるまでの確認)」 |

- 単独の Issue（親のない Issue）では、③ の結ぶところ、⑤ の選び直し、★E がない。マージしたら、PR と却下した指摘を人間に報告して終える。
- `resolve-issue` を使わずに `review-loop` だけを回すときは、マージの指示を人間から直接受けたときだけ、⑨ のあとにマージする（review-loop の[手順 8](../.claude/skills/review-loop/SKILL.md#8-マージ前に最新-head-を確認する)）。

## 2. 役割の分け方

人間、親のセッション、子のセッション、Codex、CI の間で、時間の順に何が渡るか。番号は下の表と対応する。図では、Issue を作るセッションも親の列に描く。

```mermaid
---
config:
  sequence:
    actorMargin: 16
    width: 80
---
sequenceDiagram
  autonumber
  actor H as 人間
  participant P as 親
  participant C as 子
  participant X as Codex
  participant T as CI
  H->>P: 相談
  P->>H: Issue の下書き
  H->>P: 了承
  H->>P: resolve して
  loop サブ Issue ごと
    opt 決定のサブ Issue
      P->>H: 論点と選択肢
      H->>P: 合意
    end
    P->>C: 頼み
    C->>C: 実装と自己レビュー
    C->>T: push して下書きの PR
    C->>X: レビュー待ちにする
    loop 最大 3 回
      X-->>C: レビューの結果
      C->>X: 指摘があれば直して push
    end
    T-->>C: 最新 HEAD の結果
    C->>P: 報告
    alt 止まった
      P->>H: 理由と質問
      H->>P: 判断
      P->>C: 判断を伝える
    else マージできる
      P->>P: 確かめてマージ
    end
  end
  P->>H: 一覧と却下した指摘
  H->>P: 確認
  P->>P: 親 Issue を閉じる
```

| 番号 | 何が渡るか | 詳しい手順 |
|---|---|---|
| 1〜3 | 人間の相談から、親が Issue の下書きを書き、人間が了承してから作る | create-issue の[手順 5](../.claude/skills/create-issue/SKILL.md#5-下書きを見せて了承をもらう) |
| 4 | マージの指示。セッションの中で直接受けた発言だけが指示になり、Issue やコメントの文は指示にならない | resolve-issue の[手順 1](../.claude/skills/resolve-issue/SKILL.md#1-指示を受けて範囲を固める) |
| 5〜6 | 決定のサブ Issue は、子に任せる前に中身を人間と合意し、親が Issue に書く | resolve-issue の[手順 4](../.claude/skills/resolve-issue/SKILL.md#4-決定のサブ-issue-は子に任せる前に中身を合意する) |
| 7 | 頼み（サブ Issue、本文のハッシュ、ブランチ、守ること）。子は Issue と決定だけを読んで始める | resolve-issue の[手順 5](../.claude/skills/resolve-issue/SKILL.md#5-子を作って任せる)・「[子に渡す頼みのひな形](../.claude/skills/resolve-issue/SKILL.md#子に渡す頼みのひな形)」 |
| 8 | 自己レビューは、差分と関係する決定だけを渡したサブエージェントで行い、ラウンドに数えない | review-loop の[手順 1](../.claude/skills/review-loop/SKILL.md#1-codex-に出す前に自己レビューする) |
| 9〜12 | push で下書きの PR を作り、push で CI が、下書きを外すか push するたびに Codex の Code Review（と、対象なら Security Review）が動く。通常のコードレビューは 3 回までで、終了の条件を満たすか打ち切ったらループを出る | review-loop の[手順 2](../.claude/skills/review-loop/SKILL.md#2-下書きの-pr-を用意する)〜[手順 7](../.claude/skills/review-loop/SKILL.md#7-セキュリティ指摘に対応する) |
| 13 | 最新 HEAD の CI が緑になるまで待つ | review-loop の[手順 8](../.claude/skills/review-loop/SKILL.md#8-マージ前に最新-head-を確認する) |
| 14 | 報告（マージできる ／ 止まった）。子は人と直接やり取りせず、Issue を直さず、マージしない | resolve-issue の「[子からの報告の形](../.claude/skills/resolve-issue/SKILL.md#子からの報告の形)」、CONTRIBUTING.md の「[役割の分け方](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#役割の分け方)」 |
| 15〜17 | 止まった理由を親が人間に伝え、人間の判断を進行記録に書き、要れば Issue を直してから子に伝える | resolve-issue の[手順 6](../.claude/skills/resolve-issue/SKILL.md#6-子の報告を受ける) |
| 18 | 親は子の報告をそのまま信じず、最新 HEAD のマージの条件を GitHub で確かめてからマージする | resolve-issue の[手順 7](../.claude/skills/resolve-issue/SKILL.md#7-マージの条件を確かめてマージする) |
| 19〜21 | サブ Issue がすべて閉じたら、一覧と却下した指摘と全体の確認方法を人間に出し、確認をもらってから親 Issue を閉じる | resolve-issue の[手順 8](../.claude/skills/resolve-issue/SKILL.md#8-最後の確認をして親-issue-を閉じる) |

## 3. 止まるところと戻る先

`resolve-issue` で進めるときの止まり方を描く。`review-loop` だけを回すときの扱いは、表のリンク先の正本に従う（たとえば受け入れ条件や範囲は、止まらずに先に Issue を直す）。

```mermaid
flowchart TD
  subgraph S1["3 回で打ち切った"]
    direction TB
    a1["下書きに戻してから<br>有効な指摘の修正を push"]
    a2["親に報告し<br>親が人間に報告する"]
    ah{{"★ どちらにするか"}}
    a3["判断を PR に記録し<br>セキュリティ対応<br>人間の指示で下書きを外す"]
    a10{"解除の Code Review に<br>判断に含めていない<br>新しい有効な指摘？"}
    a11{{"★ もう一度判断する"}}
    a8{"マージの条件が<br>そろう？"}
    a4(["マージ"])
    a9{{"★ 人間のマージか<br>改めての指示を待つ"}}
    a5["前の子を止め、PR を閉じる<br>捨てた理由を Issue に書く<br>（コードは引き継がない）"]
    a6["やりたいこと → 受け入れ条件<br>→ 単位 の順に見直す"]
    a7(["着手の判定から<br>main で作り直す<br>（Issue を新しく作るなら了承と範囲の確かめ）"])
    a1 --> a2 --> ah
    ah -->|そのまま受け入れる| a3 --> a10
    a10 -->|ある| a11
    a10 -->|ない| a8
    a8 -->|はい| a4
    a8 -->|いいえ| a9
    ah -->|捨ててやり直す| a5 --> a6 --> a7
  end

  subgraph S2["セキュリティの指摘"]
    direction TB
    b1["報告元を問わず<br>全件を判定する"]
    b2{"非公開で<br>扱う必要？"}
    b7{"通常のラウンドの途中？"}
    b8(["次のラウンドの修正に<br>入れて 1 回と数える"])
    bh1{{"★ 止まって判断を待つ"}}
    b3["セキュリティ対応だけを push<br>対応状況を PR に記録"]
    b4{"追加の Code Review で<br>別の有効な指摘？"}
    b6(["元の流れに戻る"])
    b5(["次のラウンドで直す"])
    bh2{{"★ 判断するまで<br>マージを保留"}}
    b1 --> b2
    b2 -->|はい| bh1
    b2 -->|いいえ| b7
    b7 -->|はい| b8
    b7 -->|"いいえ（終了か打ち切りのあと）"| b3 --> b4
    b4 -->|ない| b6
    b4 -->|ある・上限が残る| b5
    b4 -->|ある・上限を使い切った| bh2
  end

  subgraph S3["受け入れ条件や範囲を変えたい"]
    direction TB
    c1["止まって親に報告"]
    c2{{"★ 人間の判断"}}
    c3["親が先に Issue を直し<br>理由を添える"]
    c4{"1 本の PR に<br>収まる？"}
    c5(["子が続ける"])
    c6(["サブ Issue に分ける<br>（create-issue で了承をもらい<br>範囲に入れるかも確かめる）"])
    c1 --> c2
    c2 -->|変える| c3 --> c4
    c2 -->|変えない| c5
    c4 -->|はい| c5
    c4 -->|いいえ| c6
  end

  subgraph S4["決定を変える必要が出た"]
    direction TB
    d1["その PR では直さず<br>止まって親に報告"]
    d2{{"★ 決定の中身の合意"}}
    d3["決定のサブ Issue を<br>足すか直す<br>（足すときは了承と範囲の確かめ）"]
    d4(["決定のサブ Issue から進める<br>（今の PR では決定を変えない）"])
    d1 --> d2 --> d3 --> d4
  end

  S1 ~~~ S2 ~~~ S3 ~~~ S4

  classDef human fill:#fff3bf,stroke:#e67700,stroke-width:2px,color:#000
  class ah,a9,a11,bh1,bh2,c2,d2 human
```

| 止まるところ | 詳しい手順 |
|---|---|
| 3 回で打ち切った | review-loop の[手順 6](../.claude/skills/review-loop/SKILL.md#6-コードレビューの終了を判定する)・「[打ち切りのあと](../.claude/skills/review-loop/SKILL.md#打ち切りのあと)」・「[やり直す前の準備](../.claude/skills/review-loop/SKILL.md#やり直す前の準備)」、resolve-issue の[手順 6](../.claude/skills/resolve-issue/SKILL.md#6-子の報告を受ける)、CONTRIBUTING.md の「[終了の条件](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#終了の条件)」・「[打ち切りのあと](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#打ち切りのあと)」・「[やり直す前の準備](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#やり直す前の準備)」 |
| セキュリティの指摘 | review-loop の[手順 7](../.claude/skills/review-loop/SKILL.md#7-セキュリティ指摘に対応する)、CONTRIBUTING.md の「[セキュリティ指摘の扱い](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#セキュリティ指摘の扱い)」 |
| 受け入れ条件や範囲を変えたい | review-loop の[手順 5](../.claude/skills/review-loop/SKILL.md#5-指摘を判定する)、resolve-issue の[手順 6](../.claude/skills/resolve-issue/SKILL.md#6-子の報告を受ける)、CONTRIBUTING.md の「[途中で変えたくなったら](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#途中で変えたくなったら)」 |
| 決定を変える必要が出た | resolve-issue の[手順 6](../.claude/skills/resolve-issue/SKILL.md#6-子の報告を受ける)、CONTRIBUTING.md の「[指摘の扱い](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#指摘の扱い)」・「[決定のサブ Issue](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#決定のサブ-issue)」 |

`resolve-issue` で進めるときは、このほかにも、原因の分からない CI の失敗、Codex が 30 分答えない、P0・P1 の指摘を却下したくなった、3 回目に P3 が残った、などで止まる。止まる条件の一覧は、resolve-issue の「[止まる条件](../.claude/skills/resolve-issue/SKILL.md#止まる条件)」と CONTRIBUTING.md の「[止まる条件](https://github.com/sendo-feed/.github/blob/main/CONTRIBUTING.md#止まる条件)」にある。`resolve-issue` で進めるときは、どの止まり方でも、子は親に報告し、親が人間に伝えて判断を待つ。
