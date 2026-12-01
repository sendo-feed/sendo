# 調査の一覧

採用する方式を決める前の調査メモ。現在の決定は [decisions/](../decisions/README.md) に置く。

| テーマ | 状態 | 内容 |
|---|---|---|
| [関連記事の Web 検索](web-search.md) | 調査中 | RustXNG、Google の検索結果を返す外部 API、Claude Platform の Web Search を比較する |
| [記事の一覧のページからのフィード化](page-feeds.md) | 調査済み | RSS のないページで html2rss の自動判定を試した。カードの形から見つける手順だけが効き、RSS のない 6 ページのうち 5 ページは同じホストの記事を取りこぼさなかった（余計なものが 0〜6 件混ざり、html2rss で日付が取れたのは 1 ページ）。JavaScript で記事を描く block.xyz/news は取れなかった。Rust で書く手順の見込みと、決定で決めることをまとめる |
