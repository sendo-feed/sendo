# 記事の一覧のページからのフィード化

- 状態：調査済み
- 更新日：2026-12-01
- 調査日：2026-12-01（日本時間）
- 関連：[機能一覧](../features.md)（RSS がないサイトのフィード化）、[記事の本文](../decisions/content.md)（記事のページからの全文抽出）、[テックスタック](../decisions/tech-stack.md)（Rust）、sendo-feed/sendo#542（親 Issue）、sendo-feed/sendo#543（この調査の Issue）

RSS も Atom も出していないサイトを購読できるようにする。記事の一覧のページを取り、新しい記事の URL を見つけて記事にする。本文は今の全文抽出で取るので、ここで調べるのは「一覧のページから記事の URL・タイトル・日付を見つけられるか」だけである。

セレクタを書かずに記事の一覧を見つける道具として、html2rss（Ruby）の `auto_source` がある。Ruby なので Sendo には組み込めないが、手順を手本に Rust で書けるかを確かめるため、実在のページで動かした。対象は 7 つのサイトの 9 ページで、うち 3 ページは www.anthropic.com の同じ作りのページである。RSS のないページは 6 つ（darioamodei.com、www.anthropic.com の 3 ページ、research.meta.ai、block.xyz/news）、当たり方を確かめるための RSS のあるページは 3 つ（vercel.com/blog、gigazine.net、simonwillison.net）。

## まとめ

- **全部の手順を動かすと、記事を出したのは、9 ページのうち 8 ページでカードの形から見つける手順（html2rss の `semantic_html`）だけだった。** 残りの block.xyz/news は、どの手順でも 0 件だった。構造化データ（JSON-LD、microdata）は、どのページにも記事の一覧として使える形では入っていなかった。繰り返す要素から見つける最後の手（`html`）だけでも 3 ページは全部、research.meta.ai は 16 件中 15 件を取れたが、ページによって大きく落ちた。
- **RSS のない 6 ページのうち 5 ページでは、同じホストの記事を取りこぼさなかった。** 混ざったのは、カテゴリのページ、製品のページ、研究チームのページなどで、1 ページあたり 0〜6 件（html2rss が既定で別のホストへのリンクを外したあとの数。外した数は、darioamodei.com で 12 件、www.anthropic.com/news で 1 件）。ただし、www.anthropic.com/news ではタイトルの 20 件中 8 件が要約の文になった。research.meta.ai には別のホスト（ai.meta.com、muse.ai）を指すカードが 3 枚あり、html2rss は既定でこれを捨てる。
- **block.xyz/news は、JavaScript を動かさない HTML に記事のカードが 1 枚しかない。** 44 枚のカードのうち 43 枚は、ページに埋め込んだ SvelteKit のデータ（JSON ではなく JavaScript の式）から、JavaScript が描く。データの中には 43 件の `slug` と日付（`sortDate`）があり、42 件が記事（`/inside/<slug>`）、1 件が PDF の文書（`/documents/<slug>`）。サイトマップには、記事の 42 件がすべて載っていた（日付はない）。
- **RSS のない 6 ページのうち、html2rss が日付を取れたのは research.meta.ai（16 件すべて）だけだった。** カードに日付（`<time>`）があるのは research.meta.ai と www.anthropic.com/news で、html2rss は /news の `<time>` は拾わなかった。darioamodei.com、/engineering、/research のカードには日付がない。block.xyz/news の日付は、埋め込みのデータの `sortDate` にだけある。
- **Next.js の App Router のページ（darioamodei.com、www.anthropic.com の 3 ページ、research.meta.ai、vercel.com）は、`__NEXT_DATA__` を持たない。** www.anthropic.com の 3 ページでは、代わりの `self.__next_f`（React Server Components の描画のデータ）に、ページに出ている記事がすべて公開日付き（`publishedOn`）で入っていた。カードに日付のない /engineering と /research でも、日付はここから取れる。ただし、ページに出ていない記事もその 1.5〜4.5 倍入っていて、ページのリンクと突き合わせないと使えない。中身の形はサイトの CMS の形で、決まった読み方はない。
- **クラス名には、ビルドで付いたとみられる文字が入っている**（例：darioamodei.com の `LinkList-module-scss-module__XA9d2G__link`、research.meta.ai の `blog-post-card-module__S9lv-a__date`）。人が書く CSS セレクタは壊れやすいとみられる（変わるところは確かめていない）。
- **URL のパターン（例：`/news/*`）だけでは、記事とカテゴリのページを分けられないページがある。** www.anthropic.com/news では、カテゴリのページ（`/news/product`）と記事（`/news/ipo-close`）が同じ形である。補いに使うなら、外すパターンも要る。
- **サイトマップは、サイトによって使えるものが違う。** darioamodei.com のサイトマップには、トップページにあるいちばん新しい投稿が載っていなかった。research.meta.ai のサイトマップは、`lastmod` がカードの日付と 16 件すべてで同じだった。block.xyz のサイトマップには `lastmod` がないが、block.xyz/news の記事 42 件の URL はすべて `/inside/*` の形で載っていた。ただし `/inside/*` は 266 件あって一覧より多く、新しい記事がすぐ載るかは確かめていないので、HTML に記事のないサイトの補いになりうる、というところまでである。
- **最初の 7 ページを約 2 時間おいて取り直すと、gigazine.net では新しい記事 4 件が増え、古い 4 件が一覧から外れた。** 増えた 4 件はすべて RSS にあった。ほかの 6 ページは変わらず、7 ページとも、残った記事の URL とタイトルは変わらなかった。research.meta.ai と block.xyz/news は、時間をおいて取っていない。
- **見出しのない短い投稿が並ぶページ（simonwillison.net）は、どの手順でも、記事でないものが多く混ざって使えなかった。** html2rss は、ページの 38 件のうち 15 件を取り、記事でないものが 35 件混ざった。
- html2rss は Ruby で約 31,800 行（`lib/` の中の `.rb` を `wc -l` で数えた。空行とコメントを含む。`auto_source` は約 9,700 行）あり、全部を移すのは重い。**カードを見つける手順の核を Rust で書き、記事でないものを外す規則を足す**のがよい。RSS のない 6 ページのうち 5 ページは、LLM なしで同じホストの記事を取りこぼさなかった。LLM は試していないので、取れなかったページ（block.xyz/news、simonwillison.net）を LLM で補えるかは分からない。

## 試した方法

- html2rss 0.36.2（MIT）を Ruby 3.3.6 で動かした。ページは `curl -sSL -A 'Mozilla/5.0 (compatible; SendoResearch/0.1)'` で取ってファイルに置き（ほかのヘッダーは付けない）、`html2rss scrape <URL> --strategy local_file --input <ファイル> --format jsonfeed --explain` に渡した。Sendo と同じく JavaScript は動かしていない。
- Sendo の取得の User-Agent（`Sendo/0.0 (+https://github.com/sendo-feed/sendo)`）でも 9 ページを取り、ページの中のリンクの集まりが同じことを確かめた。
- 手順ごとの効き目は、`--explain` の `scraper_tallies`（どの手順が何件出したか）で見た。html2rss は、前の手順で記事が 1 件でも残れば最後の手（`html`）を動かさないので、全部の手順の結果には `html` の手順は入っていない。
- そこで、`semantic_html` だけを止めた設定（ほかの手順は既定のまま）で `html2rss apply <設定> --strategy local_file --input <ファイル>` を動かし、`html` の手順の結果を取った。設定は次のとおり。この設定でも構造化の手順は動くが、どのページでも 0 件だったので、この列は `html` の手順の結果になる。

  ```yaml
  channel:
    url: https://www.anthropic.com/news
  auto_source:
    scraper:
      semantic_html:
        enabled: false
  ```

- 比べるために、Python で書いた簡単な規則（下の「簡単な規則との比較」）も同じページで動かした。Sendo のコードには入れていない。
- 数え方：
  - 突き合わせは URL のパスでした。スキームとホスト、`#` のあと、末尾の `/` を除いてそろえた。今回の記事の URL に、問い合わせ（`?` のあと）はなかった。
  - 同じ URL は、ページの中で何回出ても 1 件と数えた。
  - タイトルが崩れたものも、URL が合えば「取れた」に数え、タイトルは別の列に書いた。
  - 日付の列は、日付が付いた件数。正しさは、フィード、`self.__next_f`、サイトマップと比べられたものだけを確かめた（下の表のあとに書く）。
- 正解は、一覧のページに見えている記事を手で数えたもの。RSS のあるページでは、フィードの項目と突き合わせた。
  - darioamodei.com：トップページのエッセイと投稿（`/essay/*`、`/post/*`）の 7 件。外のメディアへのリンク（インタビューなど）は含めない
  - www.anthropic.com/news：カードの `/news/<記事>` の 20 件。カテゴリのページ（`/news/announcements`、`/news/product` など 7 つ）と、`/news/` の下にない製品のページ（`/claude-opus-5-5` など）は含めない
  - www.anthropic.com/engineering と /research：カードの `/research/<記事>` の 24 件ずつ（engineering の記事も `/research/` の下にある）
  - research.meta.ai：トップページの記事のカード（`<article>`）19 枚。うち 16 枚は同じホストの `/blog/*`、3 枚は別のホスト（ai.meta.com が 2 枚、muse.ai が 1 枚）を指す。表の数は、同じホストの 16 件で数えた。ページの下の「Models」の欄にも `/blog/*` へのリンクが 4 つあるが、そのうち 2 つは正解の記事と同じ URL で、残りの 2 つはカードにない。カードにない 2 つは、ai.meta.com を指す 2 枚のカードと同じ記事の、同じホストの URL とみられる（`/blog/introducing-muse-spark-msl` と `ai.meta.com/blog/introducing-muse-spark-msl/` は同じ名前）
  - block.xyz/news：ほかのページと違い、描いたページを見て数えられないので、埋め込みのデータから数えた。カードは 44 枚で、HTML に描かれたのは 1 枚（別のホストの記事）だけ。ほかの 43 枚はデータにだけあり、42 枚が記事、1 枚が PDF の文書。表の数は、同じホストの記事の 42 件で数えた。記事の URL は、データの `slug` とサイトマップから `/inside/<slug>` とした（1 件を取って 200 を確かめた）。PDF の文書は、サイトマップでは `/documents/<slug>` にある
  - vercel.com/blog：カードの `/blog/*` と `/customers/*` の 15 件。`/customers/*`（導入事例）も同じ一覧のカードとして並ぶので含めた。`/atom` のフィードには、`/blog/*` の 11 件だけがあり、導入事例の 4 件はない
  - gigazine.net：トップページの `/news/<日付>-<名前>` の 40 件。RSS の 30 件はすべてこの中にある
  - simonwillison.net：トップページの本流（`#primary`）の投稿 38 件（長い記事、リンク、引用、メモなど）。Atom のフィード（`/atom/everything/`）の 30 件はすべてこの中にある

## ページの様子

2026-12-01 に取ったページで調べた（research.meta.ai と block.xyz/news は 15:04、ほかは 12:58。日本時間）。

| ページ | フィード | `<link rel="alternate">` | JSON-LD | microdata | `__NEXT_DATA__` | `self.__next_f` | `<article>` |
|---|---|---|---|---|---|---|---|
| darioamodei.com | なし | なし | なし | なし | なし | あり | 1 |
| www.anthropic.com/news | なし | なし | なし | なし | なし | あり | 7 |
| www.anthropic.com/engineering | なし | なし | なし | なし | なし | あり | 24 |
| www.anthropic.com/research | なし | なし | なし | なし | なし | あり | 24 |
| research.meta.ai | なし | なし | 2（`Organization`） | なし | なし | あり | 19 |
| block.xyz/news | なし | なし | なし | なし | なし | なし（SvelteKit） | 0 |
| vercel.com/blog | `/atom` | なし | なし | なし | なし | あり | 15 |
| gigazine.net | RSS 2.0 | あり | 1（記事の一覧ではない） | なし | なし | なし | 0 |
| simonwillison.net | Atom | あり | なし | なし | なし | なし | 0 |

- RSS のない 6 ページでは、`/feed`、`/rss`、`/feed.xml`、`/rss.xml`、`/atom.xml`、`/index.xml`、`/atom` がすべて 404 だった。確かめたのは、`https://darioamodei.com`、`https://www.anthropic.com`、`https://www.anthropic.com/news`、`https://research.meta.ai`、`https://block.xyz`、`https://block.xyz/news` の下。
- darioamodei.com の `/llms.txt` は 404 だった。
- block.xyz/news を除くページは、JavaScript を動かさなくても記事のカードが HTML に入っていた（サーバーで描いている）。
- robots.txt：darioamodei.com、www.anthropic.com、block.xyz は `User-Agent: *` に `Allow: /`。research.meta.ai は、特定のクローラー（Scrapy、Yandex など）を止め、`User-Agent: *` には `Allow: /`。

### `self.__next_f` の中身

- www.anthropic.com の 3 ページでは、`_type` が `article` の物に、`title`、`slug.current`、`publishedOn`（日付）、`articleType`、`summary` が入っていた。正解の記事は 3 ページとも全部（20 件、24 件、24 件）が日付付きで入っていた。ページに出ていない記事も、それぞれ 90 件、35 件、50 件入っていた（関連記事など）。
- darioamodei.com、research.meta.ai、vercel.com/blog の `self.__next_f` には、記事の物としての形（`_type` が `article` の物、`slug`、`publishedOn`）はなかった。
- html2rss の `json_state` は `__NEXT_DATA__` などは読むが、`self.__next_f` は読まない。
- 使うなら、ページのカードのリンクと突き合わせて、日付を足すのに使う形になる。キーの名前（`slug`、`publishedOn`）はサイトの CMS で決まり、ほかのサイトで同じ名前とは限らない。

### block.xyz/news の埋め込みのデータ

- HTML に描かれたカードは、別のホスト（thenewstack.io）の記事 1 枚だけ。カードの「READ MORE」はリンクではなく、`role="button"` の `span` である。
- ページの終わりの `<script>`（約 900KB）に、SvelteKit のデータが JavaScript の式（キーに引用符のないオブジェクト）で入っている。`slug` と `sortDate`（日付）の組が 43 件あり、カードの数（`components.news.cardV2` が 44 枚。うち 1 枚が上の別のホストの記事）と合う。43 件のうち 1 件は記事ではなく、PDF の文書（`misc.documents`）。
- JSON ではないので、html2rss の `json_state` も読まない。読むなら、JavaScript の式を読む処理が要る。
- 記事のページの URL は `/inside/<slug>` で、1 件を取って 200 を確かめた。PDF の文書の `slug` を `/inside/` の下で取ると 404 だった。

## html2rss の結果

`取れた / 余計` は、正解のうち取れた件数と、正解にないものの件数。日付は、正解の記事のうち日付が付いた件数。

| ページ | 正解 | 全部の手順 | `html` の手順だけ | タイトル | 日付 |
|---|---|---|---|---|---|
| darioamodei.com | 7 | 7 / 0 | 7 / 0 | 正しい | 0（ページにない） |
| www.anthropic.com/news | 20 | 20 / 6 | 2 / 3 | 8 件が要約の文 | 0（カードに `<time>` があるが拾わない） |
| www.anthropic.com/engineering | 24 | 24 / 2 | 24 / 1 | 正しい | 0（ページにない） |
| www.anthropic.com/research | 24 | 24 / 2 | 4 / 1 | 正しい | 0（ページにない） |
| research.meta.ai | 16（ほかに別のホスト 3） | 16 / 0 | 15 / 0 | 正しい | 16 |
| block.xyz/news | 42（ほかに PDF 1、別のホスト 1） | 0 / 0 | 0 / 0 | ー | ー |
| vercel.com/blog | 15 | 15 / 1 | 15 / 0 | 正しい | 15 |
| gigazine.net | 40 | 40 / 0 | 0 / 0 | 正しい | 40 |
| simonwillison.net | 38 | 15 / 35 | 3 / 37 | 崩れる（時刻など） | 0 |

- 全部の手順を動かしたとき、記事を出したのは、block.xyz/news を除く 8 ページとも `semantic_html` だけだった。構造化の手順（schema、microdata、microformats2、json_state、xhr_articles）は、どのページでも 0 件だった。
- www.anthropic.com/news の余計な 6 件は、製品の発表のページ（`/claude-opus-5-5` など）が 4 件、カテゴリのページ（`/news/announcements`）が 1 件、`/science` が 1 件。製品の発表のページは記事のカードとして並んでいるので、記事とみなす考え方もある。カテゴリのページは、どのカードにもカテゴリの印として入っている同じリンク。
- www.anthropic.com/news のタイトルの崩れは、1 枚のカードに同じ URL へのリンクが 2 つ（見出しと要約）あり、要約の文をタイトルに選んだもの。
- www.anthropic.com/engineering と /research の余計な 2 件は、研究チームのページ（`/research/team/*`）の 2 ページ。
- research.meta.ai では、別のホストを指すカード 3 枚を「別のドメイン」として捨てた。`--keep-different-domain` を付けると、その 3 枚も入って 19 件になった。ページの下の「Models」の欄のリンクは記事にしなかった。
- block.xyz/news では、HTML に描かれた 1 枚のカードを別のホストとして捨て、0 件になった（`html` の手順も同じ）。
- 日付の正しさ：gigazine.net の 40 件のうち RSS にある 30 件は、RSS の日時とすべて同じだった。vercel.com/blog の 15 件のうち `/atom` にある 11 件は、9 件が同じ日で、2 件はページの `datetime` が `+11:00` の 0 時で、UTC の日付にすると 1 日前（`/atom` の日付）になる。research.meta.ai の 16 件は、カードの `<time datetime>` の日付で、サイトマップの `lastmod` ともすべて同じ日だった（`lastmod` が公開日時かは確かめていない）。
- 別のホストへのリンクを外した数（html2rss の `admission_drops` の `different_domain`）：darioamodei.com 12 件（インタビューなど外のメディア）、www.anthropic.com/news 1 件、research.meta.ai 3 件、simonwillison.net 22 件、ほかは 0 件。表の数は、これを外したあとのもの。
- `html` の手順だけでは、ページによって大きく落ちた。engineering と research は同じ作りだが、24 件と 4 件に分かれた（理由は調べていない）。gigazine.net は、日本語のタイトルを「語の数が少ない」として捨てていた。
- vercel.com/blog の余計な 1 件は、次のページへのリンク（`/blog/page/2`）。
- simonwillison.net のトップページは、見出しのない短い投稿（リンク、引用、メモ）の流れで、全部の手順では時刻（`5:45 pm`）や本文の中のリンクを記事にした。`html` の手順は横の「最近の記事」の欄を取った。

### サイトマップ

- darioamodei.com の `sitemap.xml` には 9 件の URL があるが、トップページにあるいちばん新しい投稿（`/post/we-must-pace-the-frontier-part-2`）が載っていない。`lastmod` は 2026-10-29 と 2026-11-05 にまとまっていて、書き直した時刻とみられる。
- www.anthropic.com の `sitemap.xml` は 601 件（`/news/` の下は 282 件）で、`lastmod` は 582 件にある。/news のいちばん新しい 3 件は載っていた。`lastmod` は `self.__next_f` の `publishedOn` と違い、更新の時刻とみられる。
- research.meta.ai の `sitemap.xml` は 18 件（トップ、`/blog`、記事 16 件）で、正解の 16 件はすべて載っていた。`lastmod` は 16 件ともカードの日付と同じだった。
- block.xyz の `sitemap.xml` は 451 件（重なりを除くと 447 件）で、`lastmod` はない。記事のページ（`/inside/*`）は 266 件あり、block.xyz/news のデータにある記事の 42 件はすべて載っていた。データにある PDF の文書も `/documents/*` に載っていた。ほかに `/documents/*` が 84 件、カテゴリなどの `/news/*` が 37 件と、記事でない URL も多い。
- どれも 1 回の取得で確かめただけで、darioamodei.com で載っていなかったのが遅れなのか、載せない作りなのかは分からない。載らない記事があるサイト、`lastmod` が公開日時でないサイトがあるので、一覧のページで取れるサイトでは主な手順にしにくい。一方、block.xyz/news のように一覧のページの HTML に記事がないサイトでは、URL のパターンと組み合わせて新しい記事の URL を拾う補いになりうる。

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
| research.meta.ai | 16 | 16 / 0 | 16 / 0 | 16 | 16 |
| block.xyz/news | 42 | 0 / 0 | 0 / 0 | ー | ー |
| vercel.com/blog | 15 | 15 / 1 | 15 / 0 | 15 | 15 |
| gigazine.net | 40 | 40 / 0 | 40 / 0 | 40 | 40 |
| simonwillison.net | 38 | 15 / 35 | 30 / 91 | 0 | 3 |

- URL の形だけでは足りない。darioamodei.com のエッセイは 2 件しかなく、件数の下限で落ちた。www.anthropic.com/news の余計な 13 件は、カテゴリのページ 4 件（`/news/announcements`、`/news/partnerships` など）、特集のページ 4 件（`/features/*`）、製品の発表のページ 4 件、`/press-kit` 1 件。カテゴリのページは記事と同じ形で、形では見分けられない。/engineering と /research の余計な 5 件は、どちらも研究チームのページ（`/research/team/*`）。
- research.meta.ai は、記事がすべて `/blog/*` の形で、ページの下の「Models」の欄（`footer` の中）は見ないので、簡単な規則でも余計なものがなかった。
- 日付は、簡単な規則のほうが取れた。www.anthropic.com/news では、カードの中の `<time>` から 20 件すべてに付き、`self.__next_f` の `publishedOn` とすべて合っていた。gigazine.net、vercel.com/blog、research.meta.ai の日付は、html2rss と同じだった。
- 余計なものの多くは、カードの形で見つければ減るとみられる（html2rss の `semantic_html` は、特集と `/press-kit` を出さなかった）。何枚ものカードから同じ URL に向くリンク（カテゴリの印）を外す規則は、試していない。今回これにあたるのは、www.anthropic.com/news のカテゴリのページだけである。

## 時間をおいて取った結果

最初の 7 ページは、12:58、13:00、13:07、15:04（日本時間）の 4 回取り、html2rss の結果を比べた（13:07 は Sendo の User-Agent で取った）。

- 13:07 までの 3 回では、7 ページとも、記事の URL とタイトルは同じだった。
- 15:04 には、gigazine.net で新しい記事 4 件（13:50〜15:00 の公開）が増え、いちばん古い 4 件が一覧から外れた。増えた 4 件は、すべてそのときの RSS にあった。並びでは、先頭の 3 件（目立つ枠の記事とみられる）のあとの 4〜7 番目に入った。
- ほかの 6 ページは変わらず、どのページでも、残った記事の URL とタイトルは変わらなかった。URL に、取るたびに変わる問い合わせの部分（`?` のあと）はなかった。
- research.meta.ai と block.xyz/news は 1 回（と Sendo の User-Agent での 1 回）しか取っていない。

## Rust で書くなら

`crates/` で使っている `dom_query`（=0.29.0）で、次の順に書く見込み。どれも試作はしていない。

1. **カードを見つける（`semantic_html` にあたる）。** 見出しのリンクを 1 つ持つ、いちばん内側の入れ物（`article`、`li`、`div`）をカードとし、同じ構造の道筋（タグと、ビルドの文字を除いたクラス名）のカードの数でまとめて、多いまとまりを本流とみなす。`header`、`nav`、`footer`、`aside` の中は見ない。
2. **カードの中身を読む。** タイトルは、見出しの文字を要約の段落より先に選ぶ。日付は、カードの中の `<time>`（`datetime` 属性、なければ中の文字）と、日付の形の文字。
3. **記事でないものを外す。** 何枚ものカードから同じ URL に向くリンク（カテゴリ）、一覧のページ自身、次のページへのリンク。ほかのホストへのリンクは、今回の数え方（html2rss の既定）では外している。外さないと darioamodei.com に外のメディアへのリンクが 12 件混ざり、外すと research.meta.ai の 3 枚の記事のカードを落とす。どちらにするかは決める。
4. **補いは、購読するときに指定する URL のパターン。** 取るパターン（例：`/essay/*`、`/post/*`）と外すパターン（例：`/news/product`）の両方が要る。CSS セレクタは先には持たない。

ページごとの見込み（html2rss の結果と、上の簡単な規則の結果からの見込み）：

| ページ | 見込み |
|---|---|
| darioamodei.com | 1 と、3 でほかのホストへのリンクを外せば取れる見込み（html2rss の `semantic_html` で 7 / 0。外のメディアへのリンク 12 件を外したあと） |
| www.anthropic.com/news | 1 で記事は取れる見込み。余計な 6 件のうち、カテゴリのページ 1 件は 3 で外せる見込み。`/science` 1 件と製品の発表のページ 4 件は 3 では外れず、外すなら 4 の外すパターンが要る（製品の発表のページを記事とするかは決める）。タイトルは 2 の見出しを先にする規則が要る。日付は 2 で `<time>` から取れる |
| www.anthropic.com/engineering、/research | 1 で取れる見込み。研究チームのページ（`/research/team/*`）は、ページの中で 2 回ずつ出るが、何枚ものカードに入るカテゴリの印ではないので 3 では外れず、4 が要る見込み。カードに日付がないので、日付は `self.__next_f` を読まなければ取れない |
| research.meta.ai | 1 と 2 で、同じホストの 16 件を日付付きで取れる見込み（html2rss の `semantic_html` で 16 / 0、日付 16）。別のホストを指す 3 枚を取るかは、3 の決め方による |
| block.xyz/news | 1〜4 では取れない（HTML に記事のカードがない）。取るなら、サイトマップと URL のパターン（`/inside/*`）で新しい URL を拾うか、埋め込みのデータ（JavaScript の式）を読む |
| vercel.com/blog | 1 と 3 で取れる見込み |
| gigazine.net | `<article>` はないが、カードのくり返しで取れる見込み（html2rss の `semantic_html` で 40 / 0） |
| simonwillison.net | 取れない見込み。フィードがあるので、今の購読で読める |

書かなくてよい見込みのもの：

- 状態の JSON（`json_state`）：今回の Next.js のページはどれも App Router で、`__NEXT_DATA__` がない。

書くかを決めるもの：

- `self.__next_f` から日付を足すこと：RSS のない 6 ページのうち、/engineering と /research は、ここからしか日付が取れない。読み方はサイトの CMS の形（`slug`、`publishedOn`）によるので、決まった形のない JSON から「記事の URL と日付の組」を探して、ページのカードと突き合わせる形になる。書かなければ、日付は見つけた時刻になる（「決定で決めること」の日付がないときの扱い）。
- サイトマップと URL のパターン：一覧のページの HTML に記事がないサイト（block.xyz/news）で、新しい記事の URL を拾う。日付が取れないサイトがあり（block.xyz には `lastmod` がない）、サイトマップには記事でない URL も多いので、URL のパターンが要る。
- 埋め込みのデータ（SvelteKit などの JavaScript の式）を読むこと：block.xyz/news では、記事の `slug` と日付がここにある。JSON ではないので、読む処理を書く手間が大きく、サイトの作りに強く依る。
- 構造化データ（JSON-LD、microdata）：今回のページにはなかった。安く書けるので、ほかのサイトで要るとわかったときに足す。

## 決定で決めること

調査の対象外とし、決定（sendo-feed/sendo#542 のサブ Issue）で決める。

- [機能一覧](../features.md)の「Web ページの変化の監視」（CSS セレクタを指定し、LLM がセレクタを推定する）の直し方。#542 では、決定と合わせて直すとしている
- フィードの種類（ふつうのフィードと並べるか）、共有のフィードにするか、人ごとにするか
- 購読ごとに URL のパターンを持つか。[記事の本文](../decisions/content.md)の 19 は、本文の抽出について「サイト別の設定は持たない」としている。範囲は違うが、考え方の向きが逆になる
- 別のホストを指すリンクを記事にするか。記事にすれば research.meta.ai の 3 枚と block.xyz/news の 1 枚のカードを取れるが、darioamodei.com の外のメディアへのリンク 12 件や、simonwillison.net の本文の中のリンクも混ざる。記事のページを取りにいく先も、購読したサイトの外になる
- 一覧のページの HTML に記事がないサイト（block.xyz/news）を扱うか。扱うなら、サイトマップと URL のパターンか、埋め込みのデータを読むか。埋め込みのデータには記事でない物（PDF の文書）も入っている
- 記事の見分け方（URL。最初の 7 ページの 4 回の取得では、残った記事の URL は変わらなかった）と、ページの作りが変わって一覧の全部が新しく見えたときの扱い
- 購読した直後に取り込む数（今回のページの正解は 7〜42 件）
- 日付がないときの公開日時（見つけた時刻と、公開時刻が分からない印）
- 一覧のページを取りにいく間隔と robots.txt。記事のページの取得は、記事の本文の 17（同じホストへ 1 本ずつ）と 18（robots.txt）で決まっているが、18 はフィードの取得を対象外にしている。一覧のページはどちらに当たるか。一覧のページと記事のページは同じホストなので、ホストごとの順番待ちとの関わりも決める
- 1〜4 で取れなかったときに、購読の手続きで何を返すか。LLM で補うか
