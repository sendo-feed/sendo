-- drizzle-kit はトリガーを扱わないので、このマイグレーションは手で書いている（drizzle-kit generate --custom で作った枠）。
--
-- 記事の URL の PDF の行が物理的に消えたら（記事の行が消えたときの連鎖）、削除と同じ文の中で、その PDF の置き場の
-- 名前を書き留める（docs/decisions/content.md の 4、28）。記事を消す処理は置き場に触らず、1 日 1 回の片付けが、
-- 書き留めを見て PDF を消す。PDF の大きさは名前ごとの管理行（content_sizes）で数えるので、ここでは数えない。
--
-- 時刻は DB の時計。同じ名前の書き留めがすでにあれば（置く途中で落ちた分など）、そのままにする。

CREATE TRIGGER `article_pdfs_content_note` AFTER DELETE ON `article_pdfs` BEGIN
  INSERT INTO `content_notes` (`key`, `created_at`)
  VALUES (OLD.`key`, cast(unixepoch('subsec') * 1000 as integer))
  ON CONFLICT (`key`) DO NOTHING;
END;
