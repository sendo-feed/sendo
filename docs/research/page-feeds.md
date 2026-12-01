# 記事の一覧のページからのフィード化

- 状態：調査済み
- 更新日：2026-12-01
- 調査日：2026-12-01（日本時間）
- 関連：[機能一覧](../features.md)（RSS がないサイトのフィード化）、[記事の本文](../decisions/content.md)（記事のページからの全文抽出）、[テックスタック](../decisions/tech-stack.md)（Rust）、sendo-feed/sendo#542、sendo-feed/sendo#543

RSS も Atom も出していないサイトを購読できるようにする。記事の一覧のページを取り、新しい記事の URL を見つけて記事にする。本文は今の全文抽出で取るので、ここで調べるのは「一覧のページから記事の URL・タイトル・日付を見つけられるか」だけである。

セレクタを書かずに記事の一覧を見つけられる道具として、html2rss（Ruby）の `auto_source` がある。Ruby なので Sendo には組み込めないが、手順を手本に Rust で書けるかを確かめるため、実在のサイトで動かした。

## まとめ

- **7 サイトすべてで、記事を取れたのは「カードの形」から見つける手順（html2rss の `semantic_html`）だけだった。** 構造化データ（JSON-LD、microdata）と、フレームワークが埋める状態の JSON は、どのサイトにも記事の一覧として使える形では入っていなかった。
- **RSS のない 4 サイト（darioamodei.com と Anthropic の 3 ページ）では、記事をすべて取れた**（取りこぼし 0）。混ざったのは、カテゴリのページや研究チームのページなど 1 ページあたり 0〜6 件。
- **Next.js の App Router のサイト（RSS のない 4 サイトすべてと vercel.com）は、`__NEXT_DATA__` を持たない。** 代わりの `self.__next_f` は描画の木で、記事の一覧のデータとしては読めない。html2rss の `json_state` もこれを読まない。
- **クラス名はビルドごとの文字が付き（例：`LinkList-module-scss-module__XA9d2G__link`）、人が書く CSS セレクタは壊れやすい。** 補いには、セレクタより URL のパターン（例：`/essay/*`）のほうが向く。
- **サイトマップは主な手順にならない。** darioamodei.com のサイトマップには、いちばん新しい記事が載っていなかった。`lastmod` は更新の時刻で、公開日時ではない。
- **見出しのない短い投稿が並ぶページ（simonwillison.net）は、どの手順でも本流を取れなかった。** こうしたサイトはフィードを出していることが多いので、今の購読で足りる。
- html2rss は Ruby で約 31,800 行（`auto_source` だけで約 9,700 行）あり、全部を移すのは重い。**カードを見つける手順の核だけを Rust で書く**のがよい。今回の 7 サイトでは、LLM は要らなかった。

## 試した方法

- html2rss 0.36.2（MIT）を Ruby 3.3.6 で動かした。ページは `curl` で 1 回取ってファイルに置き、`html2rss scrape <URL> --strategy local_file --input <ファイル> --format jsonfeed --explain` に渡した。Sendo と同じく JavaScript は動かしていない。
- 手順ごとの効き目は、`--explain` の `scraper_tallies`（どの手順が何件出したか）で見た。加えて、`semantic_html` を止めた設定で `html2rss apply` を動かし、最後の手（`html`）だけの結果も取った。
- 比べるために、Python で書いた簡単な規則（下の「簡単な規則との比較」）も同じページで動かした。Sendo のコードには入れていない。
- 正解は次のように決めた。
  - darioamodei.com：トップページのエッセイと投稿（`/essay/*`、`/post/*`）の 7 件。外のメディアへのリンク（インタビューなど）は含めない
  - www.anthropic.com/news：カードの `/news/<記事>` の 20 件。カテゴリのページ（`/news/announcements`、`/news/product` など 7 つ）は含めない
  - www.anthropic.com/engineering と /research：カードの `/research/<記事>` の 24 件ずつ（engineering の記事も `/research/` の下にある）
  - vercel.com/blog：カードの `/blog/*` と `/customers/*` の 15 件
  - gigazine.net：トップページの `/news/<日付>-<名前>` の 40 件（RSS の 30 件はすべてこの中にある）
  - simonwillison.net：Atom のフィード（`/atom/everything/`）の 30 件

## サイトの様子

2026-12-01 の 12:58（日本時間）に取ったページで調べた。

| サイト | フィード | `<link rel="alternate">` | JSON-LD | microdata | `__NEXT_DATA__` | `self.__next_f` | `<article>` |
|---|---|---|---|---|---|---|---|
| darioamodei.com | なし | なし | なし | なし | なし | あり | 1 |
| anthropic.com/news | なし | なし | なし | なし | なし | あり | 7 |
| anthropic.com/engineering | なし | なし | なし | なし | なし | あり | 24 |
| anthropic.com/research | なし | なし | なし | なし | なし | あり | 24 |
| vercel.com/blog | `/atom` | なし | なし | なし | なし | あり | 15 |
| gigazine.net | RSS 2.0 | あり | 1（記事の一覧ではない） | なし | なし | なし | 0 |
| simonwillison.net | Atom | あり | なし | なし | なし | なし | 0 |

- RSS のない 4 サイトでは、`/feed`、`/rss`、`/feed.xml`、`/rss.xml`、`/atom.xml`、`/index.xml`、`/atom` がすべて 404 だった（darioamodei.com と www.anthropic.com はサイトの根と `/news` の下の両方で確かめた）。
- darioamodei.com の `/llms.txt` は 404 だった。
- どのサイトも、JavaScript を動かさなくても記事のカードが HTML に入っていた（サーバーで描いている）。

## html2rss の結果

`取れた / 余計` は、正解のうち取れた件数と、正解にないものの件数。

| サイト | 正解 | 全部の手順 | `html` の手順だけ | タイトル | 日付 |
|---|---|---|---|---|---|
| darioamodei.com | 7 | 7 / 0 | 7 / 0 | 正しい | なし（ページにない） |
| anthropic.com/news | 20 | 20 / 6 | 2 / 3 | 8 件が要約の文 | なし（ページの `<time>` を取れない） |
| anthropic.com/engineering | 24 | 24 / 2 | 24 / 1 | 正しい | なし（ページにない） |
| anthropic.com/research | 24 | 24 / 2 | 4 / 1 | 正しい | なし（ページにない） |
| vercel.com/blog | 15 | 15 / 1 | 15 / 0 | 正しい | 15 件 |
| gigazine.net | 40 | 40 / 0 | 0 / 0 | 正しい | 40 件 |
| simonwillison.net | 30 | 9 / 41 | 3 / 37 | 9 件とも違う（時刻など） | 33 / 50 件 |

- 全部の手順を動かしたとき、記事を出したのは 7 サイトとも `semantic_html` だけだった。構造化の手順（schema、microdata、microformats2、json_state、xhr_articles）は、どのサイトでも 0 件だった。
- anthropic.com/news の余計な 6 件は、カテゴリのページ（`/news/announcements`）が 1 件、`/science` が 1 件、モデルの発表のページ（`/claude-opus-5-5` など）が 4 件。モデルの発表のページはカードとして並んでいるので、記事とみなしてもよい。カテゴリのページは、どのカードにもカテゴリの印として同じリンクが入っているもの。
- anthropic.com/news のタイトルの崩れは、1 枚のカードに同じ URL へのリンクが 2 つ（見出しと要約）あり、要約の文をタイトルに選んだもの。
- anthropic.com/engineering と /research の余計な 2 件は、研究チームのページ（`/research/team/*`）。
- `html` の手順だけでは、サイトによって大きく落ちた（anthropic.com/research は 4 件、gigazine.net は 0 件）。gigazine.net は、日本語のタイトルを「語の数が少ない」として捨てていた。
- simonwillison.net のトップページは、見出しのない短い投稿（リンク、引用、メモ）の流れで、全部の手順では時刻（`5:45 pm`）や本文の中のリンクを記事にした。`html` の手順は横の「最近の記事」の欄を取った。

### サイトマップ

- darioamodei.com の `sitemap.xml` には 9 件の URL があるが、トップページにあるいちばん新しい投稿（`/post/we-must-pace-the-frontier-part-2`）が載っていない。`lastmod` は 2026-10-29 と 2026-11-05 にまとまっていて、書き直した時刻とみられる。
- www.anthropic.com の `sitemap.xml` は 601 件（`/news/` の下は 282 件）で、`lastmod` は 582 件にある。こちらも更新の時刻で、公開日時ではない。
- 新しい記事の見つけ方としては、ページより遅れることがあり、日付にも使えない。

## 簡単な規則との比較

html2rss の約 1 万行の手順が要るのかを見るため、次の簡単な規則（Python で約 70 行）を同じページで動かした。

1. `header`、`nav`、`footer`、`aside` の外の、同じホストへのリンクを集める
2. URL のパスを形（先頭の区切りと深さ）でまとめ、3 件以上ある形を記事とみなす
3. タイトルは、リンクの中の見出し（`h1`〜`h4`）の文字、なければいちばん長いリンクの文字。8 文字未満は捨てる
4. 日付は、同じカードの中の `<time>` か、日付の形の文字

| サイト | 正解 | html2rss | 簡単な規則 |
|---|---|---|---|
| darioamodei.com | 7 | 7 / 0 | 5 / 0 |
| anthropic.com/news | 20 | 20 / 6 | 20 / 13 |
| anthropic.com/engineering | 24 | 24 / 2 | 24 / 5 |
| anthropic.com/research | 24 | 24 / 2 | 24 / 5 |
| vercel.com/blog | 15 | 15 / 1 | 15 / 0 |
| gigazine.net | 40 | 40 / 0 | 40 / 0 |
| simonwillison.net | 30 | 9 / 41 | 22 / 99 |

- URL の形だけでは足りない。darioamodei.com のエッセイは 2 件しかなく、件数の下限で落ちた。anthropic.com/news のカテゴリのページ（`/news/product`）は、記事（`/news/ipo-close`）と同じ形なので見分けられない。
- 一方、日付は簡単な規則のほうが多く取れた（anthropic.com/news で 24 件。html2rss は 0 件）。カードの中の `<time>` を見るだけで取れる。
- カードの形で見つけることと、何枚ものカードから同じ URL に向くリンク（カテゴリの印）を記事から外すことが、精度に効く。

## 2 回取った結果

12:58 と 13:00（日本時間）に同じページを取り、html2rss の結果を比べた。7 サイトとも、記事の URL、タイトル、並び順は同じだった。URL に、取るたびに変わる問い合わせの部分（`?` のあと）はなかった。間が 2 分と短いので、新しい記事が出たときの振る舞い（追加された記事だけが増えるか）は確かめていない。

## Rust で書くなら

`crates/` で使っている `dom_query` で、次の順に書く見込み。

1. **カードを見つける（`semantic_html` にあたる）。** 見出しのリンクを 1 つ持つ、いちばん内側の入れ物（`article`、`li`、`div`）をカードとし、同じ構造の道筋（タグと、ビルドの文字を除いたクラス名）のカードの数でまとめて、多いまとまりを本流とみなす。`header`、`nav`、`footer`、`aside` の中は見ない。今回の 7 サイトのうち 6 サイトは、これで取れる見込み。
2. **カードの中身を読む。** タイトルは見出しの文字を、要約の段落より先に選ぶ。日付はカードの中の `<time>`（`datetime` 属性、なければ中の文字）と、日付の形の文字。
3. **記事でないものを外す。** 何枚ものカードから同じ URL に向くリンク（カテゴリ）、一覧のページ自身、ほかのホストへのリンク。
4. **補いは URL のパターン。** 1〜3 で取れないか、余計なものが混ざるサイトでは、購読するときに URL のパターン（例：`/essay/*`、`/post/*`）を指定できるようにする。CSS セレクタはクラス名が変わると壊れるので、先には持たない。

書かなくてよい見込みのもの：

- 状態の JSON（`json_state`）：今回の Next.js のサイトはどれも App Router で、`__NEXT_DATA__` がない。
- サイトマップ：新しい記事が遅れて載り、公開日時も分からない。
- 構造化データ（JSON-LD、microdata）：今回のサイトにはなかった。安く書けるので、ほかのサイトで要るとわかったときに足す。
- LLM による補い：今回の 7 サイトでは要らなかった。

## 決定で決めること

調査の対象外とし、決定（sendo-feed/sendo#542 のサブ Issue）で決める。

- フィードの種類（ふつうのフィードと並べるか）、共有のフィードにするか、人ごとにするか
- 記事の見分け方（URL。今回の 2 回の取得では変わらなかった）と、カードの見つけ方が変わって一覧の全部が新しく見えたときの扱い
- 購読した直後に取り込む数（今回のページは 7〜40 件）
- 日付がないときの公開日時（見つけた時刻と、公開時刻が分からない印）
- 取りにいく間隔、robots.txt、同じホストへの取得の数
- 1〜4 で取れなかったときに、購読の手続きで何を返すか
