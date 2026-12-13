use super::*;
use crate::xdv::tests::Writer;

struct NoFiles;

impl Resolver for NoFiles {
    fn read(&self, _: &str, _: FileKind) -> Option<(PathBuf, Arc<Vec<u8>>)> {
        None
    }
}

fn page_content(pdf: &[u8], page: u32) -> String {
    let doc = Document::load_mem(pdf).unwrap();
    let id = doc.get_pages()[&page];
    String::from_utf8(doc.get_page_content(id)).unwrap()
}

fn sample(rule_height: i64) -> Vec<u8> {
    let mut w = Writer::default();
    w.preamble()
        .bop()
        .special("pdf:pagesize width 200bp height 100bp");
    w.special("color push rgb 1 0 0");
    w.op(132).int(4, rule_height).int(4, 65536 * 10);
    w.special("color pop");
    w.special("pdf:literal direct 0 0 m 10 10 l S");
    w.op(140);
    w.bop().op(140);
    w.0
}

#[test]
fn converts_rules_colors_literals_and_page_size() {
    let mut conv = Converter::new(Box::new(NoFiles));
    let out = conv.convert(&sample(65536), true).unwrap();
    assert_eq!((out.pages, out.fresh_pages), (2, 2));
    let content = page_content(&out.pdf, 1);
    assert!(content.contains("1 0 0 rg 1 0 0 RG"), "{content}");
    assert!(content.contains("0 g 0 G"), "{content}");
    assert!(content.contains("0 0 m 10 10 l S"), "{content}");
    // A 10pt x 1pt rule at the DVI origin, one inch from the top-left corner.
    assert!(content.contains("72 28 9.963 0.996 re f"), "{content}");
    let doc = Document::load_mem(&out.pdf).unwrap();
    let page = doc.get_dictionary(doc.get_pages()[&1]).unwrap();
    let media = page.get(b"MediaBox").unwrap().as_array().unwrap();
    assert_eq!(media[2].as_float().unwrap(), 200.0);
}

#[test]
fn keeps_later_pages_while_typesetting_and_reuses_pages() {
    let mut conv = Converter::new(Box::new(NoFiles));
    conv.convert(&sample(65536), true).unwrap();
    let stream = sample(2 * 65536);
    let first_page_end = xdv::page_ranges(&stream)[0].end;
    let out = conv.convert(&stream[..first_page_end], false).unwrap();
    assert_eq!((out.pages, out.fresh_pages), (2, 1));
    assert!(page_content(&out.pdf, 1).contains("1.993 re f"));
    assert_eq!(conv.pages.len(), 3);
}

#[test]
fn parses_dimensions_and_colors() {
    assert_eq!(dimension("72.27pt"), Some(72.0));
    assert_eq!(dimension("1in"), Some(72.0));
    assert!((dimension("25.4mm").unwrap() - 72.0).abs() < 1e-9);
    assert_eq!(
        color_ops("cmyk 0 1 0 0.5").as_deref(),
        Some("0 1 0 0.5 k 0 1 0 0.5 K")
    );
    assert_eq!(color_ops("gray 0").as_deref(), Some("0 g 0 G"));
    assert_eq!(fmt(1.23456), "1.235");
    assert_eq!(fmt(-0.0004), "0");
}
