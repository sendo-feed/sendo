//! 記事の一覧のページから、記事のカードを見つける（docs/decisions/page-feed-discovery.md の 3、4、13）。
//! サイトマップの XML も読む（`sitemap`。docs/decisions/page-feed-sitemaps.md の 14）。
//!
//! 外への取得と DB には触らない（docs/decisions/tech-stack.md の 5）。TypeScript の側が取ってきた
//! 一覧のページのバイト列と、相対のリンクを絶対にする基準の URL を受け取り、カードごとの URL・見出し・
//! 日付を返す。URL の正規化と、待ちの行や記事との比べ合わせは TypeScript の側で行う。
#![forbid(unsafe_code)]

mod dates;
pub mod sitemap;

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;

use dom_query::{Document, NodeId, NodeRef};
use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tree_builder::{ElemName, ElementFlags, NodeOrText, QuirksMode, TreeSink};
use html5ever::{Attribute, ParseOpts, QualName, parse_document};

pub use dates::parse_card_date;

/// 1 つのページから読むカードの数（決定の 3）
pub const MAX_CARDS: usize = 200;

/// 見出しの要素
const HEADINGS: [&str; 6] = ["h1", "h2", "h3", "h4", "h5", "h6"];
/// 中を見ない要素（決定の 3。script などは文字が記事でない）
const SKIPPED: [&str; 5] = ["nav", "aside", "script", "style", "template"];
/// ページの見出しの帯と足の帯。区分けの要素（SECTIONING）の中にないときだけ見ない
const PAGE_BANDS: [&str; 2] = ["header", "footer"];
/// 区分けの要素。この中の header と footer は、記事などの見出しと足なので見る
const SECTIONING: [&str; 5] = ["article", "section", "main", "aside", "nav"];
/// 見出しのないカードで、リンクの文字として数える長さ（空白を除いた文字数）
const MIN_LINK_TEXT_CHARS: usize = 10;
/// 見出しのリンクのカードがこれより少なければ、見出しのないリンクで探し直す
const MIN_HEADING_CARDS: usize = 3;
/// 何枚ものカードから同じ URL に向くリンクを、カテゴリの印とみなす枚数
const CATEGORY_CARDS: usize = 3;
/// 見出しと日付を読むときに、たどる節の数
const MAX_TEXT_NODES: usize = 512;

/// 一覧のページで見つけた記事のカード
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    /// 記事の URL（絶対の URL。フラグメントを除く）
    pub url: String,
    /// 見出しの文字。空白をまとめたもの。見つからなければ空
    pub title: String,
    /// カードの日付（UNIX 時刻のミリ秒）。日付だけならその日の 0 時（UTC）
    pub published_at_ms: Option<i64>,
}

/// 一覧のページを読んだ結果
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Cards {
    /// ページの上から順のカード（URL の重なりを除き、MAX_CARDS まで）
    pub cards: Vec<Card>,
    /// MAX_CARDS に届いたか（ちょうど MAX_CARDS 枚のときも true）。届いた回は、一覧を最後まで読めたと
    /// みなさない（決定の 6）
    pub truncated: bool,
    /// 一覧のページの名前：`<title>`（SVG と MathML の中を除く）、なければ `og:site_name`。空白をまとめたもの
    pub page_title: Option<String>,
    /// 要素の入れ子が深すぎて、読まなかったか（MAX_NESTING）
    pub too_deep: bool,
}

/// ページを読めなかった理由
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CardsError {
    /// 基準の URL が HTTP の URL でない
    InvalidInput(String),
}

impl std::fmt::Display for CardsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CardsError::InvalidInput(message) => write!(f, "invalid input: {message}"),
        }
    }
}

impl std::error::Error for CardsError {}

/// 一覧のページのバイト列から、記事のカードを見つける。
///
/// - `content_type`：応答の Content-Type。charset があれば、それで読む
/// - `url`：一覧のページの URL（リダイレクトのあと）。相対のリンクの基準にし、ページ自身へのリンクを外す
pub fn find_cards(
    bytes: &[u8],
    content_type: Option<&str>,
    url: &str,
) -> Result<Cards, CardsError> {
    let base = url::Url::parse(url).map_err(|error| CardsError::InvalidInput(error.to_string()))?;
    if !matches!(base.scheme(), "http" | "https") {
        return Err(CardsError::InvalidInput("expected an HTTP URL".into()));
    }
    let html = sendo_extract::decode(bytes, content_type);
    // HTML の解析は、閉じない要素の深い入れ子で二乗の時間になる。相手が自由に作れるページなので、
    // 解析する前に入れ子の深さを見積もり、深すぎるページは読まない
    if nesting_depth(&html) > MAX_NESTING {
        return Ok(Cards {
            too_deep: true,
            ..Cards::default()
        });
    }
    let doc = Document::from(html.as_str());
    let page = Page::read(&doc, &base);
    // 見出しのリンクのカードを探し、少なければ、見出しのないリンクの一覧として探し直す。探し直したカードは、
    // 下限以上で前より多いときだけ使う（JavaScript で描くページに残った数本のリンクを、カードにしない）
    let mut cards = page.cards(true);
    if cards.cards.len() < MIN_HEADING_CARDS {
        let plain = page.cards(false);
        if plain.cards.len() >= MIN_HEADING_CARDS && plain.cards.len() > cards.cards.len() {
            cards = plain;
        }
    }
    cards.page_title = page_title(&doc);
    Ok(cards)
}

/// 解析する前に見積もる、要素の入れ子の深さの上限。ふつうのページは数十段で、この深さまでなら解析は
/// すぐに終わる
pub const MAX_NESTING: usize = 1_024;

/// 入れ子の深さを測る、木を作らない受け手。HTML の解析（html5ever の木の組み立て）が伝える要素の
/// 親だけを覚え、要素を足すたびに、根までの段の数を数える。解析の結果を変える問い（template の中身、
/// MathML の annotation-xml が HTML を読むか）には、dom_query の受け手と同じに答える
struct DepthSink {
    /// 節ごとの親と、要素の名前（要素でない節は None）
    nodes: RefCell<Vec<(Option<usize>, Option<QualName>)>>,
    /// 節ごとの子（親が変わった子は、使うときに除く）
    children: RefCell<Vec<Vec<usize>>>,
    /// template の中身の節
    templates: RefCell<HashMap<usize, usize>>,
    /// 中身を HTML として読む MathML の annotation-xml（HTML の解析が要素を作るときに伝える）
    integration_points: RefCell<HashSet<usize>>,
    /// これまでにいちばん深かった段の数（MAX_NESTING + 1 で数えるのをやめる）
    deepest: Rc<Cell<usize>>,
}

/// 受け手が返す要素の名前
#[derive(Debug)]
struct OwnedName(QualName);

impl ElemName for OwnedName {
    fn ns(&self) -> &html5ever::Namespace {
        &self.0.ns
    }
    fn local_name(&self) -> &html5ever::LocalName {
        &self.0.local
    }
}

impl DepthSink {
    fn new_node(&self, name: Option<QualName>) -> usize {
        let mut nodes = self.nodes.borrow_mut();
        nodes.push((None, name));
        self.children.borrow_mut().push(Vec::new());
        nodes.len() - 1
    }

    fn set_parent(&self, child: usize, parent: Option<usize>) {
        self.nodes.borrow_mut()[child].0 = parent;
        if let Some(parent) = parent {
            self.children.borrow_mut()[parent].push(child);
            self.measure(child);
        }
    }

    /// 根までの段の数を数える。MAX_NESTING を超えたら、そこでやめる
    fn measure(&self, node: usize) {
        let nodes = self.nodes.borrow();
        let mut depth = 0;
        let mut current = Some(node);
        // 文書の節（0）は数えない
        while let Some(position) = current.filter(|position| *position != 0) {
            depth += 1;
            if depth > MAX_NESTING {
                break;
            }
            current = nodes[position].0;
        }
        self.deepest.set(self.deepest.get().max(depth));
    }

    fn insert(&self, parent: Option<usize>, child: NodeOrText<usize>) {
        if let NodeOrText::AppendNode(child) = child {
            self.set_parent(child, parent);
        }
    }
}

impl TreeSink for DepthSink {
    type Handle = usize;
    type Output = ();
    type ElemName<'a> = OwnedName;

    fn finish(self) {}
    fn parse_error(&self, _message: std::borrow::Cow<'static, str>) {}
    fn get_document(&self) -> usize {
        0
    }
    fn elem_name<'a>(&'a self, target: &'a usize) -> OwnedName {
        let nodes = self.nodes.borrow();
        OwnedName(nodes[*target].1.clone().unwrap_or_else(|| {
            QualName::new(None, html5ever::ns!(html), html5ever::local_name!(""))
        }))
    }
    fn create_element(&self, name: QualName, _attrs: Vec<Attribute>, flags: ElementFlags) -> usize {
        let node = self.new_node(Some(name));
        if flags.template {
            let contents = self.new_node(None);
            self.templates.borrow_mut().insert(node, contents);
        }
        if flags.mathml_annotation_xml_integration_point {
            self.integration_points.borrow_mut().insert(node);
        }
        node
    }
    fn create_comment(&self, _text: StrTendril) -> usize {
        self.new_node(None)
    }
    fn create_pi(&self, _target: StrTendril, _data: StrTendril) -> usize {
        self.new_node(None)
    }
    fn append(&self, parent: &usize, child: NodeOrText<usize>) {
        self.insert(Some(*parent), child);
    }
    fn append_based_on_parent_node(
        &self,
        element: &usize,
        prev_element: &usize,
        child: NodeOrText<usize>,
    ) {
        let parent = self.nodes.borrow()[*element].0;
        self.insert(Some(parent.unwrap_or(*prev_element)), child);
    }
    fn append_doctype_to_document(&self, _: StrTendril, _: StrTendril, _: StrTendril) {}
    fn get_template_contents(&self, target: &usize) -> usize {
        // template でない要素を聞かれることはないが、聞かれても落ちないよう、その要素自身を返す
        self.templates
            .borrow()
            .get(target)
            .copied()
            .unwrap_or(*target)
    }
    fn same_node(&self, x: &usize, y: &usize) -> bool {
        x == y
    }
    fn set_quirks_mode(&self, _mode: QuirksMode) {}
    fn append_before_sibling(&self, sibling: &usize, new_node: NodeOrText<usize>) {
        let parent = self.nodes.borrow()[*sibling].0;
        self.insert(parent, new_node);
    }
    fn add_attrs_if_missing(&self, _target: &usize, _attrs: Vec<Attribute>) {}
    fn remove_from_parent(&self, target: &usize) {
        self.nodes.borrow_mut()[*target].0 = None;
    }
    fn is_mathml_annotation_xml_integration_point(&self, handle: &usize) -> bool {
        self.integration_points.borrow().contains(handle)
    }
    fn reparent_children(&self, node: &usize, new_parent: &usize) {
        let moved = std::mem::take(&mut self.children.borrow_mut()[*node]);
        for child in moved {
            // 親が変わったあとの古い記録は飛ばす
            if self.nodes.borrow()[child].0 == Some(*node) {
                self.set_parent(child, Some(*new_parent));
            }
        }
    }
}

/// HTML の解析（html5ever。dom_query と同じ設定）を、木を作らずに走らせ、入れ子のいちばん深いところを
/// 測る。閉じタグの効く範囲、表、SVG と MathML、属性値の引用符などは、本物の解析そのものなので食い違わ
/// ない。少しずつ流し込み、MAX_NESTING を超えたら、そこで解析をやめる（解析は、開いている要素の数に
/// 比例する手間をタグごとにかけるので、深さを抑えれば全体はページの大きさに比例する）
fn nesting_depth(html: &str) -> usize {
    // 小さく区切るほど、深すぎると分かるまでに解析する量が減る
    const CHUNK_BYTES: usize = 4 * 1024;
    let deepest = Rc::new(Cell::new(0));
    let sink = DepthSink {
        nodes: RefCell::new(vec![(None, None)]),
        children: RefCell::new(vec![Vec::new()]),
        templates: RefCell::new(HashMap::new()),
        integration_points: RefCell::new(HashSet::new()),
        deepest: Rc::clone(&deepest),
    };
    let mut opts = ParseOpts::default();
    opts.tree_builder.scripting_enabled = false;
    let mut parser = parse_document(sink, opts);
    let mut rest = html;
    while !rest.is_empty() {
        let mut cut = rest.len().min(CHUNK_BYTES);
        while !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        let (chunk, tail) = rest.split_at(cut);
        parser.process(StrTendril::from(chunk));
        if deepest.get() > MAX_NESTING {
            return deepest.get();
        }
        rest = tail;
    }
    parser.finish();
    deepest.get()
}

/// 一覧のページの名前（決定の 1）。同じサイトの別の一覧のページを見分けられるよう、`<title>` を先にする
fn page_title(doc: &Document) -> Option<String> {
    let clean = |text: &str| {
        let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
        (!joined.is_empty()).then_some(joined)
    };
    let foreign = |node: &NodeRef| {
        let mut current = node.parent();
        while let Some(parent) = current {
            if parent.node_name().is_some_and(|name| {
                name.eq_ignore_ascii_case("svg") || name.eq_ignore_ascii_case("math")
            }) {
                return true;
            }
            current = parent.parent();
        }
        false
    };
    doc.select("title")
        .nodes()
        .iter()
        .take(16)
        .find(|title| !foreign(title))
        .and_then(|title| clean(&title.text()))
        .or_else(|| {
            doc.select("meta").nodes().iter().find_map(|meta| {
                let property = meta.attr("property")?;
                if !property.trim().eq_ignore_ascii_case("og:site_name") {
                    return None;
                }
                clean(&meta.attr("content")?)
            })
        })
}

/// 要素ごとに、文書の順に 1 回たどって求めた情報
struct Element<'a> {
    node: NodeRef<'a>,
    parent: Option<NodeId>,
    /// nav、aside、ページの header・footer などの中にあるか
    skipped: bool,
    /// 区分けの要素（SECTIONING）の中にあるか（自分を含まない）
    sectioned: bool,
    /// 見出しの中にあるか
    in_heading: bool,
    /// いちばん近い a の祖先（自分を含まない）
    anchor: Option<NodeId>,
    /// 根からの構造の道筋（タグと、ビルドの文字を除いたクラス名）のハッシュ
    path: u64,
}

/// リンク
struct Link<'a> {
    node: NodeRef<'a>,
    url: String,
    /// 見出しの中にあるか、見出しを中に持つか
    heading: bool,
    /// 空白を除いた文字の数（MIN_LINK_TEXT_CHARS まで数える）
    text_chars: usize,
}

struct Page<'a> {
    elements: Vec<Element<'a>>,
    index: HashMap<NodeId, usize>,
    links: Vec<Link<'a>>,
    /// リンクの要素から links の位置
    link_index: HashMap<NodeId, usize>,
}

impl<'a> Page<'a> {
    fn read(doc: &'a Document, base: &url::Url) -> Self {
        let list_page = comparable(base);
        let mut elements: Vec<Element<'a>> = Vec::new();
        let mut index = HashMap::new();
        let mut heading_anchors = HashSet::new();
        for node in doc.select("*").nodes() {
            let name = node
                .node_name()
                .map(|name| name.to_ascii_lowercase())
                .unwrap_or_default();
            let parent = node
                .parent()
                .and_then(|parent| index.get(&parent.id).copied());
            let (skipped, sectioned, in_heading, anchor, parent_path) = match parent {
                Some(position) => {
                    let parent: &Element = &elements[position];
                    let parent_name = parent
                        .node
                        .node_name()
                        .map(|name| name.to_ascii_lowercase())
                        .unwrap_or_default();
                    (
                        parent.skipped,
                        parent.sectioned || SECTIONING.contains(&parent_name.as_str()),
                        parent.in_heading || HEADINGS.contains(&parent_name.as_str()),
                        if parent_name == "a" {
                            Some(parent.node.id)
                        } else {
                            parent.anchor
                        },
                        parent.path,
                    )
                }
                None => (false, false, false, None, 0),
            };
            let skipped = skipped
                || SKIPPED.contains(&name.as_str())
                || (PAGE_BANDS.contains(&name.as_str()) && !sectioned);
            if HEADINGS.contains(&name.as_str())
                && let Some(anchor) = anchor
            {
                heading_anchors.insert(anchor);
            }
            let mut hasher = DefaultHasher::new();
            parent_path.hash(&mut hasher);
            name.hash(&mut hasher);
            stable_classes(node.attr("class").as_deref().unwrap_or("")).hash(&mut hasher);
            index.insert(node.id, elements.len());
            elements.push(Element {
                node: *node,
                parent: parent.map(|position| elements[position].node.id),
                skipped,
                sectioned,
                in_heading,
                anchor,
                path: hasher.finish(),
            });
        }
        let mut links = Vec::new();
        for element in &elements {
            if element.skipped
                || !element
                    .node
                    .node_name()
                    .is_some_and(|name| name.eq_ignore_ascii_case("a"))
            {
                continue;
            }
            let Some(url) = element
                .node
                .attr("href")
                .and_then(|href| base.join(href.trim()).ok())
                .filter(|url| matches!(url.scheme(), "http" | "https"))
                .map(|mut url| {
                    url.set_fragment(None);
                    url
                })
            else {
                continue;
            };
            // 一覧のページ自身と、次のページへのリンクは外す
            if comparable(&url) == list_page || next_page(&element.node, &url, base) {
                continue;
            }
            links.push(Link {
                node: element.node,
                url: url.to_string(),
                heading: element.in_heading || heading_anchors.contains(&element.node.id),
                text_chars: text_chars(&element.node, MIN_LINK_TEXT_CHARS),
            });
        }
        let link_index = links
            .iter()
            .enumerate()
            .map(|(position, link)| (link.node.id, position))
            .collect();
        Page {
            elements,
            index,
            links,
            link_index,
        }
    }

    /// カードを見つける。headings なら見出しのリンクで、そうでなければ文字のあるリンクで探す
    fn cards(&self, headings: bool) -> Cards {
        let titles: Vec<&Link> = self
            .links
            .iter()
            .filter(|link| {
                if headings {
                    link.heading
                } else {
                    link.text_chars >= MIN_LINK_TEXT_CHARS
                }
            })
            .collect();
        if titles.is_empty() {
            return Cards::default();
        }
        // 要素ごとに、中にある見出しのリンクの URL が 1 つか（Some）、2 つ以上か（None）を、子から親へ集める
        let mut urls: HashMap<usize, Option<&str>> = HashMap::new();
        for link in &titles {
            let mut position = self.index.get(&link.node.id).copied();
            while let Some(current) = position {
                match urls.get(&current) {
                    Some(None) => break,
                    Some(Some(url)) if *url == link.url => break,
                    Some(Some(_)) => {
                        urls.insert(current, None);
                    }
                    None => {
                        urls.insert(current, Some(link.url.as_str()));
                    }
                }
                position = self.elements[current]
                    .parent
                    .and_then(|parent| self.index.get(&parent).copied());
            }
        }
        // カードは、見出しのリンクから親へ上がり、親がほかの URL の見出しのリンクも持つ手前の要素。
        // リンクごとに上がり直すと、深い入れ子の底に同じ URL のリンクを並べたページで二乗の時間になるので、
        // 要素ごとのカードの根を文書の順（親が子より先）に 1 回たどって求める
        let mut roots: HashMap<usize, usize> = HashMap::new();
        for position in 0..self.elements.len() {
            let url = match urls.get(&position) {
                Some(Some(url)) => *url,
                // 中にほかの URL の見出しのリンクを持つリンク（入れ子の a）は、リンク自身をカードにする
                Some(None) => {
                    roots.insert(position, position);
                    continue;
                }
                None => continue,
            };
            let parent = self.elements[position]
                .parent
                .and_then(|parent| self.index.get(&parent).copied())
                .filter(|parent| {
                    let name = self.elements[*parent]
                        .node
                        .node_name()
                        .map(|name| name.to_ascii_lowercase())
                        .unwrap_or_default();
                    !matches!(name.as_str(), "body" | "html")
                        && urls.get(parent).copied().flatten() == Some(url)
                });
            let root = parent
                .and_then(|parent| roots.get(&parent).copied())
                .unwrap_or(position);
            roots.insert(position, root);
        }
        let mut units: Vec<(usize, &Link)> = Vec::new();
        let mut seen = HashSet::new();
        for link in &titles {
            let Some(root) = self
                .index
                .get(&link.node.id)
                .and_then(|position| roots.get(position).copied())
            else {
                continue;
            };
            if seen.insert(root) {
                units.push((root, link));
            }
        }
        // 同じ構造の道筋のカードをまとめ、いちばん多いまとまりを本流とする（同じ数なら先に出るほう）
        let mut groups: Vec<(u64, Vec<(usize, &Link)>)> = Vec::new();
        let mut group_of: HashMap<u64, usize> = HashMap::new();
        for unit in units {
            let path = self.elements[unit.0].path;
            match group_of.get(&path) {
                Some(group) => groups[*group].1.push(unit),
                None => {
                    group_of.insert(path, groups.len());
                    groups.push((path, vec![unit]));
                }
            }
        }
        let Some(main) = groups
            .iter()
            .enumerate()
            .max_by_key(|(order, (_, members))| (members.len(), std::cmp::Reverse(*order)))
            .map(|(order, _)| order)
        else {
            return Cards::default();
        };
        // 本流と同じホストで、パスの最初の区切りもすべて同じまとまり（一覧の上の特集など）も記事にする
        let section = dominant_section(groups[main].1.iter().map(|(_, link)| link.url.as_str()));
        let mut chosen: Vec<(usize, &Link)> = groups
            .iter()
            .enumerate()
            .filter(|(order, (_, members))| {
                *order == main
                    || section.as_ref().is_some_and(|section| {
                        // パスの部分が 1 つだけの URL（`/about` など）は数えない
                        !section.1.is_empty()
                            && members
                                .iter()
                                .all(|(_, link)| url_section(&link.url).as_ref() == Some(section))
                    })
            })
            .flat_map(|(_, (_, members))| members.iter().copied())
            .collect();
        chosen.sort_by_key(|(unit, _)| *unit);
        // 何枚ものカードから同じ URL に向くリンク（カテゴリの印）を数える
        let card_of: HashMap<usize, usize> = chosen
            .iter()
            .enumerate()
            .map(|(card, (unit, _))| (*unit, card))
            .collect();
        // 要素ごとに、いちばん近いカードを、文書の順に 1 回たどって求める
        let mut card_by_element: Vec<Option<usize>> = Vec::with_capacity(self.elements.len());
        for (position, element) in self.elements.iter().enumerate() {
            let card = card_of.get(&position).copied().or_else(|| {
                element
                    .parent
                    .and_then(|parent| self.index.get(&parent))
                    .and_then(|parent| card_by_element[*parent])
            });
            card_by_element.push(card);
        }
        let mut cards_by_url: HashMap<&str, HashSet<usize>> = HashMap::new();
        for link in &self.links {
            if let Some(card) = self
                .index
                .get(&link.node.id)
                .and_then(|position| card_by_element[*position])
            {
                cards_by_url.entry(&link.url).or_default().insert(card);
            }
        }
        let mut result = Cards::default();
        let mut urls_seen = HashSet::new();
        for (unit, link) in chosen {
            if cards_by_url
                .get(link.url.as_str())
                .is_some_and(|cards| cards.len() >= CATEGORY_CARDS)
            {
                continue;
            }
            if !urls_seen.insert(link.url.clone()) {
                continue;
            }
            let node = &self.elements[unit].node;
            result.cards.push(Card {
                url: link.url.clone(),
                title: card_title(self, node, link),
                published_at_ms: card_date(node),
            });
            if result.cards.len() == MAX_CARDS {
                // 上限に届いた回は、一覧を最後まで読めたとみなさない（決定の 6）。ちょうど 200 枚も含む
                result.truncated = true;
                break;
            }
        }
        result
    }
}

/// 見出しの文字（要約の段落より見出しを先にする）。リンクを中に持つか、リンクの中にある見出し、
/// 同じ URL へのリンクを持つ見出し、カードの中の最初の見出し（header などの中を除く）の順に使い、
/// 見出しがなければリンクの文字にする
fn card_title(page: &Page, card: &NodeRef, link: &Link) -> String {
    let is_heading = |node: &NodeRef| {
        node.node_name()
            .is_some_and(|name| HEADINGS.contains(&name.to_ascii_lowercase().as_str()))
    };
    let skipped = |node: &NodeRef| {
        page.index
            .get(&node.id)
            .is_none_or(|position| page.elements[*position].skipped)
    };
    let mut ancestor = link.node.parent();
    while let Some(node) = ancestor {
        // カードが見出しそのものなら、その見出しを使う
        if is_heading(&node) {
            return bounded_text(&node);
        }
        if node.id == card.id {
            break;
        }
        ancestor = node.parent();
    }
    let inside = link
        .node
        .descendants_it()
        .take(MAX_TEXT_NODES)
        .find(|node| is_heading(node));
    let headings: Vec<NodeRef> = card
        .descendants_it()
        .take(MAX_TEXT_NODES)
        .filter(|node| is_heading(node) && !skipped(node))
        .collect();
    let same_url = headings.iter().find(|heading| {
        heading.descendants_it().take(MAX_TEXT_NODES).any(|node| {
            page.link_index
                .get(&node.id)
                .is_some_and(|position| page.links[*position].url == link.url)
        })
    });
    inside
        .or(same_url.copied())
        .or(headings.first().copied())
        .map(|heading| bounded_text(&heading))
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| bounded_text(&link.node))
}

/// カードの中の `<time>`（`datetime`、なければ中の文字）か、日付の形の文字
fn card_date(card: &NodeRef) -> Option<i64> {
    let time = card.descendants_it().take(MAX_TEXT_NODES).find(|node| {
        node.node_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("time"))
    });
    if let Some(time) = time {
        let value = time
            .attr("datetime")
            .map(|value| value.to_string())
            .unwrap_or_else(|| bounded_text(&time));
        if let Some(date) = parse_card_date(&value) {
            return Some(date);
        }
    }
    parse_card_date(&bounded_text(card))
}

/// 要素の文字。空白をまとめ、たどる節を MAX_TEXT_NODES までにする
fn bounded_text(node: &NodeRef) -> String {
    let is_block = |node: &NodeRef| {
        node.node_name()
            .is_some_and(|name| BLOCKS.contains(&name.to_ascii_lowercase().as_str()))
    };
    let mut text = String::new();
    for descendant in node.descendants_it().take(MAX_TEXT_NODES) {
        // ブロックの要素の始まりと、ブロックの要素のすぐあとにだけ空白を入れる（インラインの要素で
        // 区切った日付 `<span>2026</span>/<span>11</span>` を、ひと続きの文字のまま読むため）
        if is_block(&descendant)
            || descendant
                .prev_sibling()
                .is_some_and(|sibling| is_block(&sibling))
        {
            text.push(' ');
        }
        if descendant.is_text() {
            text.push_str(&descendant.text());
        }
    }
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 文字を読むときに、境目に空白を入れる要素
const BLOCKS: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "br",
    "dd",
    "div",
    "dl",
    "dt",
    "figcaption",
    "figure",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "img",
    "li",
    "main",
    "nav",
    "ol",
    "p",
    "picture",
    "pre",
    "section",
    "table",
    "td",
    "th",
    "tr",
    "ul",
];

/// 空白を除いた文字の数。limit まで数える
fn text_chars(node: &NodeRef, limit: usize) -> usize {
    let mut count = 0;
    for descendant in node.descendants_it().take(MAX_TEXT_NODES) {
        if descendant.is_text() {
            count += descendant
                .text()
                .chars()
                .filter(|c| !c.is_whitespace())
                .take(limit - count)
                .count();
            if count >= limit {
                break;
            }
        }
    }
    count
}

/// ビルドで付いた文字を除いたクラス名。CSS Modules の `__` のあとの部分を除き、数字を含む名前を捨てて並べる
fn stable_classes(classes: &str) -> String {
    let mut names: Vec<&str> = classes
        .split_whitespace()
        .map(|name| match name.find("__") {
            Some(position) if position > 0 => &name[..position],
            _ => name,
        })
        .filter(|name| !name.chars().any(|c| c.is_ascii_digit()))
        .collect();
    names.sort_unstable();
    names.dedup();
    names.join(" ")
}

/// 次のページへのリンクか：`rel="next"`、パスの `/page/<数>`、一覧のページと同じパスでクエリが `page=<数>` のもの
/// （`p=<数>` は WordPress の記事の URL と同じ形なので見ない）
fn next_page(node: &NodeRef, url: &url::Url, list: &url::Url) -> bool {
    if node.attr("rel").is_some_and(|rel| {
        rel.split_whitespace()
            .any(|value| value.eq_ignore_ascii_case("next"))
    }) {
        return true;
    }
    let segments: Vec<&str> = url
        .path_segments()
        .map(Iterator::collect)
        .unwrap_or_default();
    let paged = segments.windows(2).any(|pair| {
        pair[0].eq_ignore_ascii_case("page")
            && pair[1].chars().all(|c| c.is_ascii_digit())
            && !pair[1].is_empty()
    });
    paged
        || (url.host_str() == list.host_str()
            && url.path().trim_end_matches('/') == list.path().trim_end_matches('/')
            && url.query_pairs().any(|(key, value)| {
                key == "page" && !value.is_empty() && value.chars().all(|c| c.is_ascii_digit())
            }))
}

/// ページ自身へのリンクかを比べる形：フラグメントとパスの末尾の `/` を除く
fn comparable(url: &url::Url) -> String {
    let mut url = url.clone();
    url.set_fragment(None);
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    url.to_string()
}

/// URL のホスト（先頭の `www.` を除く）と、パスの最初の区切り（区切りが 1 つだけなら空）
fn url_section(url: &str) -> Option<(String, String)> {
    let url = url::Url::parse(url).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host).to_owned();
    let segments: Vec<&str> = url
        .path_segments()
        .map(|segments| segments.filter(|segment| !segment.is_empty()).collect())
        .unwrap_or_default();
    let first = if segments.len() > 1 {
        segments[0].to_owned()
    } else {
        String::new()
    };
    Some((host, first))
}

/// いちばん多いホストとパスの先頭の部分の組。同じ数なら、先に出たほう
fn dominant_section<'u>(urls: impl Iterator<Item = &'u str>) -> Option<(String, String)> {
    // 組ごとの数と、最初に出た位置
    let mut counts: HashMap<(String, String), (usize, usize)> = HashMap::new();
    for (order, section) in urls.filter_map(url_section).enumerate() {
        counts.entry(section).or_insert((0, order)).0 += 1;
    }
    counts
        .into_iter()
        .max_by_key(|(_, (count, first))| (*count, std::cmp::Reverse(*first)))
        .map(|(section, _)| section)
}

#[cfg(test)]
mod tests;
