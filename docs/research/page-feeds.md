# 記事の一覧のページからのフィード化

- 状態：調査済み
- 更新日：2026-12-01
- 調査日：2026-12-01（日本時間）
- 関連：[機能一覧](../features.md)（RSS がないサイトのフィード化）、[記事の本文](../decisions/content.md)（記事のページからの全文抽出）、[テックスタック](../decisions/tech-stack.md)（Rust）、sendo-feed/sendo#542、sendo-feed/sendo#543

RSS も Atom も出していないサイトを購読できるようにする。記事の一覧のページを取り、新しい記事の URL を見つけて記事にする。本文は今の全文抽出で取るので、ここで調べるのは「一覧のページから記事の URL・タイトル・日付を見つけられるか」だけである。

セレクタを書かずに記事の一覧を見つける道具として、html2rss（Ruby）の `auto_source` がある。Ruby なので Sendo には組み込めないが、手順を手本に Rust で書けるかを確かめるため、実在のページで動かした。対象は 5 つのサイトの 7 ページで、うち 3 ページは www.anthropic.com の同じ作りのページである。

## まとめ

- **全部の手順を動かすと、7 ページとも、記事を出したのはカードの形から見つける手順（html2rss の `semantic_html`）だけだった。** 構造化データ（JSON-LD、microdata）は、どのページにも記事の一覧として使える形では入っていなかった。繰り返す要素から見つける最後の手（`html`）だけでも 3 ページは取れたが、ページによって大きく落ちた。
- **RSS のない 4 ページ（darioamodei.com と www.anthropic.com の 3 ページ）では、記事をすべて取れた**（取りこぼし 0）。混ざったのは、カテゴリのページ、製品のページ、研究チームのページなどで、1 ページあたり 0〜6 件。ただし、www.anthropic.com/news ではタイトルの 20 件中 8 件が要約の文になり、日付は取れなかった。
- **Next.js の App Router のページ（RSS のない 4 ページと vercel.com）は、`__NEXT_DATA__` を持たない。** www.anthropic.com の 3 ページでは、代わりの `self.__next_f`（React Server Components の描画のデータ）に、ページに出ている記事がすべて公開日付き（`publishedOn`）で入っていた。ただし、ページに出ていない記事もその 1.5〜4.5 倍入っていて、ページのリンクと突き合わせないと使えない。中身の形はサイトの CMS の形で、決まった読み方はない。
- **クラス名には、ビルドで付いたとみられる文字が入っている**（例：`LinkList-module-scss-module__XA9d2G__link`）。人が書く CSS セレクタは壊れやすいとみられる（変わるところは確かめていない）。
- **URL のパターン（例：`/news/*`）だけでは、記事とカテゴリのページを分けられないページがある。** www.anthropic.com/news では、カテゴリのページ（`/news/product`）と記事（`/news/ipo-close`）が同じ形である。補いに使うなら、外すパターンも要る。
- **サイトマップは主な手順にならない。** darioamodei.com のサイトマップには、トップページにあるいちばん新しい投稿が載っていなかった。`lastmod` は更新の時刻で、公開日時ではない。
- **見出しのない短い投稿が並ぶページ（simonwillison.net）は、どの手順でも本流を取れなかった。** html2rss は、ページの 38 件のうち 15 件しか取れず、記事でないものが 35 件混ざった。
- html2rss は Ruby で約 31,800 行（`lib/` の中だけ。`auto_source` は約 9,700 行）あり、全部を移すのは重い。**カードを見つける手順の核を Rust で書き、記事でないものを外す規則を足す**のがよい。RSS のない 4 ページは、LLM なしで記事をすべて取れた。LLM は試していないので、取れなかったページ（simonwillison.net）を LLM で補えるかは分からない。

## 試した方法

- html2rss 0.36.2（MIT）を Ruby 3.3.6 で動かした。ページは `curl -sSL -A 'Mozilla/5.0 (compatible; SendoResearch/0.1)'` で取ってファイルに置き（ほかのヘッダーは付けない）、`html2rss scrape <URL> --strategy local_file --input <ファイル> --format jsonfeed --explain` に渡した。Sendo と同じく JavaScript は動かしていない。
- Sendo の取得の User-Agent（`Sendo/0.0 (+https://github.com/sendo-feed/sendo)`）でも 7 ページを取り、ページの中のリンクの集まりが同じことを確かめた。
- 手順ごとの効き目は、`--explain` の `scraper_tallies`（どの手順が何件出したか）で見た。加えて、`semantic_html` だけを止めた設定（`auto_source.scraper.semantic_html.enabled: false`。ほかの手順は既定のまま）で `html2rss apply` を動かし、最後の手（`html`）の結果を取った。この設定でも構造化の手順は動くが、どのページでも 0 件だったので、この列は `html` の手順の結果になる。
- 比べるために、Python で書いた簡単な規則（下の「簡単な規則との比較」）も同じページで動かした。Sendo のコードには入れていない。
- 正解は、一覧のページに見えている記事を手で数えたもの。RSS のあるページでは、フィードの項目と突き合わせた。
  - darioamodei.com：トップページのエッセイと投稿（`/essay/*`、`/post/*`）の 7 件。外のメディアへのリンク（インタビューなど）は含めない
  - www.anthropic.com/news：カードの `/news/<記事>` の 20 件。カテゴリのページ（`/news/announcements`、`/news/product` など 7 つ）と、`/news/` の下にない製品のページ（`/claude-opus-5-5` など）は含めない
  - www.anthropic.com/engineering と /research：カードの `/research/<記事>` の 24 件ずつ（engineering の記事も `/research/` の下にある）
  - vercel.com/blog：カードの `/blog/*` と `/customers/*` の 15 件。`/customers/*`（導入事例）も同じ一覧のカードとして並ぶので含めた。`/atom` のフィードには、`/blog/*` の 11 件だけがあり、導入事例の 4 件はない
  - gigazine.net：トップページの `/news/<日付>-<名前>` の 40 件。RSS の 30 件はすべてこの中にある
  - simonwillison.net：トップページの本流（`#primary`）の投稿 38 件（長い記事、リンク、引用、メモなど）。Atom のフィード（`/atom/everything/`）の 30 件はすべてこの中にある

## ページの様子

2026-12-01 の 12:58（日本時間）に取ったページで調べた。

| ページ | フィード | `<link rel="alternate">` | JSON-LD | microdata | `__NEXT_DATA__` | `self.__next_f` | `<article>` |
|---|---|---|---|---|---|---|---|
| darioamodei.com | なし | なし | なし | なし | なし | あり | 1 |
| www.anthropic.com/news | なし | なし | なし | なし | なし | あり | 7 |
| www.anthropic.com/engineering | なし | なし | なし | なし | なし | あり | 24 |
| www.anthropic.com/research | なし | なし | なし | なし | なし | あり | 24 |
| vercel.com/blog | `/atom` | なし | なし | なし | なし | あり | 15 |
| gigazine.net | RSS 2.0 | あり | 1（記事の一覧ではない） | なし | なし | なし | 0 |
| simonwillison.net | Atom | あり | なし | なし | なし | なし | 0 |

- RSS のない 4 ページでは、`/feed`、`/rss`、`/feed.xml`、`/rss.xml`、`/atom.xml`、`/index.xml`、`/atom` がすべて 404 だった。確かめたのは、`https://darioamodei.com`、`https://www.anthropic.com`、`https://www.anthropic.com/news` の下。
- darioamodei.com の `/llms.txt` は 404 だった。
- どのページも、JavaScript を動かさなくても記事のカードが HTML に入っていた（サーバーで描いている）。
- darioamodei.com と www.anthropic.com の robots.txt は、どちらも `User-Agent: *` に `Allow: /` だった。

### `self.__next_f` の中身

- www.anthropic.com の 3 ページでは、`_type` が `article` の物に、`title`、`slug.current`、`publishedOn`（日付）、`articleType`、`summary` が入っていた。正解の記事は 3 ページとも全部（20 件、24 件、24 件）が日付付きで入っていた。ページに出ていない記事も、それぞれ 90 件、35 件、50 件入っていた（関連記事など）。
- darioamodei.com と vercel.com/blog の `self.__next_f` は描画の木（要素とクラス名、子の文字）で、記事の物としての形はなかった。
- html2rss の `json_state` は `__NEXT_DATA__` などは読むが、`self.__next_f` は読まない。
- 使うなら、ページのカードのリンクと突き合わせて、日付を足すのに使う形になる。キーの名前（`slug`、`publishedOn`）はサイトの CMS で決まり、ほかのサイトで同じ名前とは限らない。

## html2rss の結果

`取れた / 余計` は、正解のうち取れた件数と、正解にないものの件数。日付は、正解の記事のうち日付が付いた件数。

| ページ | 正解 | 全部の手順 | `html` の手順だけ | タイトル | 日付 |
|---|---|---|---|---|---|
| darioamodei.com | 7 | 7 / 0 | 7 / 0 | 正しい | 0（ページにない） |
| www.anthropic.com/news | 20 | 20 / 6 | 2 / 3 | 8 件が要約の文 | 0（ページの `<time>` を取れない） |
| www.anthropic.com/engineering | 24 | 24 / 2 | 24 / 1 | 正しい | 0（ページにない） |
| www.anthropic.com/research | 24 | 24 / 2 | 4 / 1 | 正しい | 0（ページにない） |
| vercel.com/blog | 15 | 15 / 1 | 15 / 0 | 正しい | 15 |
| gigazine.net | 40 | 40 / 0 | 0 / 0 | 正しい | 40 |
| simonwillison.net | 38 | 15 / 35 | 3 / 37 | 崩れる（時刻など） | 0 |

- 全部の手順を動かしたとき、記事を出したのは 7 ページとも `semantic_html` だけだった。構造化の手順（schema、microdata、microformats2、json_state、xhr_articles）は、どのページでも 0 件だった。
- www.anthropic.com/news の余計な 6 件は、製品の発表のページ（`/claude-opus-5-5` など）が 4 件、カテゴリのページ（`/news/announcements`）が 1 件、`/science` が 1 件。製品の発表のページは記事のカードとして並んでいるので、記事とみなす考え方もある。カテゴリのページは、どのカードにもカテゴリの印として入っている同じリンク。
- www.anthropic.com/news のタイトルの崩れは、1 枚のカードに同じ URL へのリンクが 2 つ（見出しと要約）あり、要約の文をタイトルに選んだもの。
- www.anthropic.com/engineering と /research の余計な 2 件は、研究チームのページ（`/research/team/*`）。
- `html` の手順だけでは、ページによって大きく落ちた。engineering と research は同じ作りだが、24 件と 4 件に分かれた（理由は調べていない）。gigazine.net は、日本語のタイトルを「語の数が少ない」として捨てていた。
- vercel.com/blog の余計な 1 件は、次のページへのリンク（`/blog/page/2`）。
- simonwillison.net のトップページは、見出しのない短い投稿（リンク、引用、メモ）の流れで、全部の手順では時刻（`5:45 pm`）や本文の中のリンクを記事にした。`html` の手順は横の「最近の記事」の欄を取った。

### サイトマップ

- darioamodei.com の `sitemap.xml` には 9 件の URL があるが、トップページにあるいちばん新しい投稿（`/post/we-must-pace-the-frontier-part-2`）が載っていない。`lastmod` は 2026-10-29 と 2026-11-05 にまとまっていて、書き直した時刻とみられる。
- www.anthropic.com の `sitemap.xml` は 601 件（`/news/` の下は 282 件）で、`lastmod` は 582 件にある。/news のいちばん新しい 3 件は載っていた。`lastmod` は `self.__next_f` の `publishedOn` と違い、更新の時刻とみられる。
- darioamodei.com のように新しい記事が遅れて載るサイトがあり、日付にも使えないので、新しい記事の見つけ方の主な手順にはしない。

## 簡単な規則との比較

html2rss の約 1 万行の手順が要るのかを見るため、次の簡単な規則（Python で約 70 行）を同じページで動かした。

1. `header`、`nav`、`footer`、`aside` の外の、同じホストへのリンクを集める
2. URL のパスを形（先頭の区切りと深さ）でまとめ、3 件以上ある形を記事とみなす
3. タイトルは、リンクの中の見出し（`h1`〜`h4`）の文字、なければいちばん長いリンクの文字。8 文字未満は捨てる
4. 日付は、同じカードの中の `<time>` か、日付の形の文字

| ページ | 正解 | html2rss（取れた / 余計） | 簡単な規則（取れた / 余計） | html2rss の日付 | 簡単な規則の日付 |
|---|---|---|---|---|---|
| darioamodei.com | 7 | 7 / 0 | 5 / 0 | 0 | 0 |
| www.anthropic.com/news | 20 | 20 / 6 | 20 / 13 | 0 | 20 |
| www.anthropic.com/engineering | 24 | 24 / 2 | 24 / 5 | 0 | 0 |
| www.anthropic.com/research | 24 | 24 / 2 | 24 / 5 | 0 | 0 |
| vercel.com/blog | 15 | 15 / 1 | 15 / 0 | 15 | 15 |
| gigazine.net | 40 | 40 / 0 | 40 / 0 | 40 | 40 |
| simonwillison.net | 38 | 15 / 35 | 30 / 91 | 0 | 3 |

- URL の形だけでは足りない。darioamodei.com のエッセイは 2 件しかなく、件数の下限で落ちた。www.anthropic.com/news の余計な 13 件は、カテゴリのページ 4 件（`/news/announcements`、`/news/partnerships` など）、特集のページ 4 件（`/features/*`）、製品の発表のページ 4 件、`/press-kit` 1 件。カテゴリのページは記事と同じ形で、形では見分けられない。
- 日付は、簡単な規則のほうが取れた。www.anthropic.com/news では、カードの中の `<time>` から 20 件すべてに付き、`self.__next_f` の `publishedOn` とすべて合っていた。
- カードの形で見つけることと、何枚ものカードから同じ URL に向くリンク（カテゴリの印）を記事から外すことが、精度に効く。

## 時間をおいて取った結果

12:58、13:00、13:07（日本時間）に同じページを取り、html2rss の結果を比べた（13:07 は Sendo の User-Agent で取った）。7 ページとも、記事の URL とタイトルは同じだった。URL に、取るたびに変わる問い合わせの部分（`?` のあと）はなかった。間が短く、その間に新しい記事は出ていないので、新しい記事が出たときの振る舞い（その記事だけが増えるか）は確かめていない。

## Rust で書くなら

`crates/` で使っている `dom_query` で、次の順に書く見込み。どれも試作はしていない。

1. **カードを見つける（`semantic_html` にあたる）。** 見出しのリンクを 1 つ持つ、いちばん内側の入れ物（`article`、`li`、`div`）をカードとし、同じ構造の道筋（タグと、ビルドの文字を除いたクラス名）のカードの数でまとめて、多いまとまりを本流とみなす。`header`、`nav`、`footer`、`aside` の中は見ない。
2. **カードの中身を読む。** タイトルは、見出しの文字を要約の段落より先に選ぶ。日付は、カードの中の `<time>`（`datetime` 属性、なければ中の文字）と、日付の形の文字。
3. **記事でないものを外す。** 何枚ものカードから同じ URL に向くリンク（カテゴリ）、一覧のページ自身、ほかのホストへのリンク、次のページへのリンク。
4. **補いは、購読するときに指定する URL のパターン。** 取るパターン（例：`/essay/*`、`/post/*`）と外すパターン（例：`/news/product`）の両方が要る。CSS セレクタは先には持たない。

ページごとの見込み（html2rss の結果と、上の簡単な規則の結果からの見込み）：

| ページ | 見込み |
|---|---|
| darioamodei.com | 1 で取れる見込み（html2rss の `semantic_html` で 7 / 0） |
| www.anthropic.com/news | 1 で取れ、3 でカテゴリのページを外せる見込み。タイトルは 2 の見出しを先にする規則が要る。製品の発表のページを記事とするかは決める |
| www.anthropic.com/engineering、/research | 1 で取れる見込み。研究チームのページ（`/research/team/*`）は、ページの中で 2 回ずつ出るが、何枚ものカードに入るカテゴリの印ではないので 3 では外れず、4 が要る見込み |
| vercel.com/blog | 1 と 3 で取れる見込み |
| gigazine.net | `<article>` はないが、カードのくり返しで取れる見込み（html2rss の `semantic_html` で 40 / 0） |
| simonwillison.net | 取れない見込み。フィードがあるので、今の購読で読める |

書かなくてよい見込みのもの：

- 状態の JSON（`json_state`）：今回の Next.js のページはどれも App Router で、`__NEXT_DATA__` がない。`self.__next_f` は、www.anthropic.com では日付を足すのに使えるが、ページの `<time>` からも同じ日付が取れた。
- サイトマップ：新しい記事が遅れて載るサイトがあり、公開日時も分からない。
- 構造化データ（JSON-LD、microdata）：今回のページにはなかった。安く書けるので、ほかのサイトで要るとわかったときに足す。

## 決定で決めること

調査の対象外とし、決定（sendo-feed/sendo#542 のサブ Issue）で決める。

- [機能一覧](../features.md)の「Web ページの変化の監視」（CSS セレクタを指定し、LLM がセレクタを推定する）を、この調査の向き（カードを見つける手順と URL のパターン）に直すか
- フィードの種類（ふつうのフィードと並べるか）、共有のフィードにするか、人ごとにするか
- 購読ごとに URL のパターンを持つか。[記事の本文](../decisions/content.md)の 19 は、本文の抽出について「サイト別の設定は持たない」としている。範囲は違うが、考え方の向きが逆になる
- 記事の見分け方（URL。今回の 3 回の取得では変わらなかった）と、ページの作りが変わって一覧の全部が新しく見えたときの扱い
- 購読した直後に取り込む数（今回のページは 7〜40 件）
- 日付がないときの公開日時（見つけた時刻と、公開時刻が分からない印）
- 一覧のページを取りにいく間隔と robots.txt。記事のページの取得は、記事の本文の 17（同じホストへ 1 本ずつ）と 18（robots.txt）で決まっているが、18 はフィードの取得を対象外にしている。一覧のページはどちらに当たるか。一覧のページと記事のページは同じホストなので、ホストごとの順番待ちとの関わりも決める
- 1〜4 で取れなかったときに、購読の手続きで何を返すか。LLM で補うか
